---
title: 'Usage window and cost: real window reading, estimator, cost samples, Review cost line and /cost'
type: 'feature'
created: '2026-12-15'
status: 'done'
route: 'dispatch'
review_loop_iteration: 0
baseline_commit: 'b66c9ea9a6d3b7f1bb41bf027f3d400e527fdba1'
context:
  - '{project-root}/docs/specs/spec-antipod/config-defaults.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** The usage gate (1-3) runs on a reader that never has a reading, Stage tokens and time are parsed but thrown away, the Review card has no cost line and `/cost` is in the menu with no handler (CAP-17, CAP-31, AD-12).

**Approach:** An `anthropic-usage` WindowReader adapter, and a core `UsageMeter` in `core/coordinator/usage.ts` that wraps it, stores readings, falls back to an estimator, and records one cost sample per Stage result as an effect. The Review card and `/cost` read those rows.

## Boundaries & Constraints

**Always:**
- `usage.ts` is the only writer of `cost_samples` and `usage_samples` (AD-12). Migration `0016-usage.ts`, `STRICT`, forward-only: `cost_samples` (at most one per Stage: task, project, stage, role, tokens columns, `cost_usd`, `duration_ms`, `share`, `weekly_share`, `created_at`) and `usage_samples` (`five_hour`/`weekly` utilization and `resets_at`, `source` `reading`|`estimate`, `taken_at`).
- Adapter: every call reads the Keychain item `Claude Code-credentials` (`security find-generic-password -s … -w`), takes `claudeAiOauth.accessToken`, `GET https://api.anthropic.com/api/oauth/usage` with `Authorization: Bearer` and `anthropic-beta: oauth-2025-04-20`, maps `five_hour` and `seven_day` → `weekly`. A missing item, a 401, any other non-200, a timeout or a schema mismatch → `null`. The token is never logged.
- The Scheduler takes the meter as its WindowReader; the gate, hold and resume notices stay as they are.
- A Stage result event carrying `usage` gets a `record_cost_sample` effect in the same transaction (generic in `#applyNow`, `transitions.ts` untouched). Its handler writes the sample, then takes a fresh reading (bypassing the poll rate limit). Share = five-hour utilization after − the latest `reading` sample at or before the Stage start. It is null when either side is missing, either is an estimate, or `resets_at` differs. `duration_ms` falls back to the Stage's start-to-end time.
- Cost line, last block of the Review card: `~${tokens} tok · ~${minutes} min · ${share}% window`, Task totals over all its samples. Tokens `850`, `38k`, `1.2M`; minutes rounded, `<1 min` under one; share the sum of known shares, one decimal under 1, `— window` when none is known. No samples: the line is omitted.
- `/cost`, silent reply to the command, in the Project chat: **This window** `${share}% used · resets ~HH:MM` (five-hour, latest sample; `—` with no sample), **By Task** top 5 numbered Tasks of the Project by tokens as `#n title · cost line`, **This Project** one total cost line. `/cost <n>` / reply: `<b>#n · title</b> · cost`, one `${Role} · cost line` per Stage sample, oldest first. No samples: `No usage recorded yet.`. Targeting and unknown numbers as the other read commands. Text clipped to 4096.

**Never:**
- No Task state change from cost or `/cost`; no Stage killed for the window; no change to hold/resume copy or dedup.
- Never edit an existing migration; never call the endpoint from tests (fake `fetch` and fake Keychain command in adapter tests).
- Not `/parked` (1-17); no cost optimisation; no spend limit.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Reading | endpoint 200, five_hour 42, seven_day 10 | `{five_hour:42, weekly:10}`, `reading` row | — |
| Token gone | Keychain item missing / 401 | reader `null`, estimator used | logged `usage_window_unreadable`, no notice |
| Stage cost | implementer result, 12k tokens, 6 min, 40% → 43% | sample, share 3 | — |
| Reset between | before resets 14:00, after resets 19:00 | share null | — |
| Review line | 3 samples: 38k tok, 14 min, shares 3+1 | `~38k tok · ~14 min · 4% window` | — |
| No share | estimator only | `~38k tok · ~14 min · — window` | — |
| /cost | 2 Tasks with samples | three blocks | — |
| /cost 12 | #12 has 3 Stage samples | title + 3 role lines | — |
| /cost empty | no samples in Project | `No usage recorded yet.` | — |
| Hold via estimate | reader null, estimate ≥85% | gate holds, `⏸` notice with estimated `resets_at` | — |
| No calibration | reader null, no sample with a known share | no estimate, gate open | — |

## Owner decisions (2026-12-15)

- **Tokens** = input + output + cache creation; cache reads are stored but not counted.
- **Estimator: calibrated.** Each cost sample also stores `weekly_share` (same delta rule on the weekly window, not shown). Ratio per window = Σ known shares ÷ Σ tokens of those samples. Estimate = tokens of samples in the trailing 5 h / 7 d × ratio; `resets_at` = oldest such sample + 5 h / 7 d (now + window when none). No sample with a known share for a window → no estimate (`null`, gate open). Estimates are stored with `source: 'estimate'`. No new config.
- **Window:** five-hour only, on the cost line and in **This window**. **By Task** ranks the Project's Tasks over all time.
- Scope kept whole (~2,300 tokens).

</frozen-after-approval>

## Code Map

- `src/core/ports/window-reader.ts` -- `WindowReader`, `usageReadingSchema`; meter implements it.
- `src/core/coordinator/scheduler.ts:93,216-247` -- `usageHold`, `#poll` (rate limit, timeout, null → gate open). Keep; only its reader changes. `reading()` stays the last reading.
- `src/core/domain/stage.ts:69` `stageUsageSchema`; `src/core/domain/events.ts:27` `usage` on result events (all `fromAgent` events, `stage_failed`, `draft_ready`, …). Runner already parses it (`src/adapters/claude-cli/runner.ts:61`).
- `src/core/coordinator/coordinator.ts:640` `#applyNow` -- add the effect next to `#insertEffect` when `event.usage` is set and `event.stage_id` is current.
- `src/core/domain/effects.ts:9` -- add `record_cost_sample {stage_id}`; `src/core/coordinator/effects.ts` executor; handlers registered in `src/app/daemon.ts:~262`.
- `src/core/ports/store.ts:15`, `src/adapters/sqlite/store.ts:211` -- add `insertCostSample`, `insertUsageSample`, `costSamplesOfTask`, `costSamplesOfProject`, `latestUsageSample(before?)`.
- `src/adapters/sqlite/migrations/index.ts:28` -- append `0016-usage.ts`.
- `src/adapters/telegram/cards/review.ts:83` `reviewCardText` -- reads via `env.store`; append the cost block (outside the prose budget). Cost-line formatter in a new `cards/cost.ts`, shared with `/cost`.
- `src/app/read-commands.ts:115,132`, `cards/read-replies.ts`, `cards/controls.ts` `candidatesMessage(…, command)` -- add `cost`/`pick_cost` the same way; `COMMAND_MENU` already lists `cost`.
- `src/app/daemon.ts:94,110,278` -- `noWindowReader` default → real adapter when no `windowReader` option; wrap in the meter.
- Subprocess pattern: `src/adapters/git/repo.ts` `execFile`. `src/app/config.ts:52` usage block.
- Tests: `test/fixtures/fake-claude/claude` (emits usage, `total_cost_usd`, `duration_ms`), `test/helpers/daemon.ts` `bootDaemon({windowReader})`, `test/app/daemon.test.ts:145-207`, `test/app/read-commands.test.ts`.

## Tasks & Acceptance

**Execution:**
- [x] `src/adapters/sqlite/migrations/0016-usage.ts`, `index.ts`, `src/core/ports/store.ts`, `src/adapters/sqlite/store.ts` -- tables and queries
- [x] `src/adapters/anthropic-usage/reader.ts` -- new adapter (injectable `fetch`, Keychain command, timeout)
- [x] `src/core/coordinator/usage.ts` -- `UsageMeter` (read + store + estimator, `recordStage`)
- [x] `src/core/domain/effects.ts`, `src/core/coordinator/coordinator.ts` -- `record_cost_sample`
- [x] `src/adapters/telegram/cards/cost.ts`, `review.ts`, `read-replies.ts` -- cost line, cost reply
- [x] `src/app/read-commands.ts`, `src/app/daemon.ts` -- `/cost`, wiring
- [x] `test/adapters/anthropic-usage/reader.test.ts`, `test/core/coordinator/usage.test.ts`, `test/app/read-commands.test.ts`, `test/adapters/telegram/cards.test.ts`, `test/app/daemon.test.ts` -- one test per matrix row, plus: a Stage result writes exactly one sample and a repeat effect run writes no second; the token never appears in logs; `/cost` writes no `stage_events`/`effects` rows

**Acceptance Criteria:**
- Given a booted daemon with a fake reader and the fake `claude`, when a Task reaches review, then its Review card ends with a cost line built from its samples.
- Given `pnpm build && pnpm typecheck && pnpm lint && pnpm test`, when run, then every command exits 0.

## Implementation Notes

- Share "before" side: the newest `usage_samples` row with `source = 'reading'` taken at or before the Stage's `started_at` (`created_at` if it never started), via `Store.latestReading`. `resets_at` must be exactly equal (normalized ISO) on both sides, else the share is null.
- The sample is inserted with null shares and `created_at` = the Stage's `ended_at` (now if unset), then the fresh reading is taken and `setCostSampleShares` fills them. A repeat run is a no-op when a share is set; when both shares are null (e.g. a crash between insert and update) it takes the reading again and sets them, never writing a second sample. The `record_cost_sample` effect is inserted before the transition's own effects, so the reading follows the Stage promptly.
- `usage_window_unreadable` is logged (warn) by the meter once per stretch of unreadable reads, not on every poll. The adapter logs `usage_read_failed` at debug with a failure kind and its own message only.
- Estimator: a window whose known-share samples total zero tokens counts as uncalibrated; the estimate is clamped at 0; an estimate needs both windows calibrated.
- Test guard (AD-24): `test/setup.ts` puts `test/fixtures/fake-security/security` (no Keychain item, exit 44) first on `PATH` and refuses `fetch` to `api.anthropic.com`, so a daemon booted without a fake `windowReader` (including the child-process test) never reads the Owner's Keychain or calls the endpoint.
- `pick_cost` is registered as the spec's Code Map asks, but `/cost` without a target answers with the Project view, so no `Which Task?` for it is sent today.

## Spec Change Log

## Review Triage Log

| # | Source | Finding | Verdict | Route | Evidence |
|---|---|---|---|---|---|
| 1 | verification-gap | before-reading cutoff (`taken_at <= start`) untested | medium | patch | pre-verified gap; test added (40/42/43 → share 3) and store `latestReading` test |
| 2 | verification-gap | `resets_at` tolerance untested | medium | patch | tolerance removed (see 6); exact-equality test added |
| 3 | verification-gap | `usage_window_unreadable` re-arm untested | low | patch | pre-verified gap; null → reading → null logs twice |
| 4 | edge-case, blind | before side used newest sample of any source, nulling on an estimate | medium | patch | frozen text says "latest `reading` sample"; now `latestReading(atOrBefore)` |
| 5 | edge-case, blind | crash/throw between insert and share update left shares null forever | medium | patch | repeat run returned on any existing sample; now refills when both shares null |
| 6 | blind (self) | `SAME_RESET_MS` loosened frozen "resets_at differs" | medium | patch | conformed to exact equality; drift question deferred |
| 7 | blind | `created_at` was effect run time, skewing estimator windows after backlog | low | patch | now `stage.ended_at` ?? now |
| 8 | edge-case | `formatPercent` printed `1.0` for 0.95–1 | low | patch | `(0.96).toFixed(1)` = `1.0`; now rounds first |
| 9 | edge-case, blind | endpoint may send `resets_at: null` for an idle window | maybe-false | defer | spike notes do not show the idle shape |
| 10 | blind | post-Stage reading does not refresh the Scheduler's gate reading | medium | defer | `Scheduler.#reading` only changes in `#poll`; whether it should is unsettled |
| 11 | edge-case, blind | `usage_samples` unbounded; estimator full scan | low | defer | ~1,440 rows/day; harmless at MVP scale |
| 12 | edge-case | Review card notify drains before the last share is set | false | reject | executor drains `pendingEffects()` sequentially in insertion order; `record_cost_sample` is inserted first |
| 13 | edge-case, blind | negative share within one window | low | reject | utilization within one `resets_at` does not fall in practice; guard adds a branch |
| 14 | edge-case, blind | one uncalibrated window disables the whole estimate | low | reject | weekly is calibrated whenever five-hour is, except across a weekly reset; rare |
| 15 | edge-case, blind | `/cost` window block can show a passed `resets_at` | low | reject | needs a long reader outage; spec says "latest sample" |
| 16 | edge-case | over-limit Review card clip drops the cost line | low | reject | the prose budget keeps cards far under 4096 |
| 17 | edge-case | `PICK_COST` registered but never sent | false | reject | Code Map asks for it; a stale button routes correctly |
| 18 | edge-case | `read-replies.ts` listed but unchanged | false | reject | cost texts live in `cards/cost.ts`, which reuses `roleName`; no defect |
| 19 | blind | concurrent Stages and interactive use counted in every overlapping share | false | reject | AD-12 keeps the delta method `[ASSUMPTION]`, unproven while Stages run concurrently |
| 20 | edge-case | `record_cost_sample` reading delays later effects up to 10 s | low | reject | by design (Implementation Notes); typical read is sub-second |
| 21 | blind | Stages ending without a result event record no sample | false | reject | the spec scopes samples to result events carrying `usage` |
| 22 | blind | `/cost` loads every Task of every Project | low | reject | MVP scale; no user-visible effect |
| 23 | blind | Keychain access prompt not surfaced as a notice | false | reject | frozen matrix: `usage_window_unreadable` logged, no notice |
| 24 | blind | untested: Keychain timeout, `env` reaching `execFile`, `/cost` reply to an unnumbered draft | low | reject | thin wrappers over `execFile`; draft fallback is commented behaviour |

## Verification

**Commands:**
- `pnpm build && pnpm typecheck && pnpm lint && pnpm test` -- expected: all exit 0
