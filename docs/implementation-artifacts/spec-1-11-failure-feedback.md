---
title: '👎 failure reaction and Stage failure detail on the Stuck card'
type: 'feature'
created: '2026-12-01'
status: 'done'
baseline_commit: '227909b534f4ff5cc40c7f73824e4ae7eb73523b'
route: 'dispatch'
review_loop_iteration: 0
context:
  - '{project-root}/docs/planning-artifacts/sprint-change-proposal-2026-12-01.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** When Intake gives up, the adapter reacts `❌`, which Telegram refuses, so the `👀` stays on the message. When a Stage uses up its retries, the Stuck card says only `last failure: launch`, and the actual cause is in the log alone (deferred from spec-1-4 and spec-1-7).

**Approach:** Apply the approved Sprint Change Proposal of 2026-12-01:
- The failure reaction becomes `👎`, and the reply is unchanged.
- `stage_failed` carries an optional one-line `detail` of at most 200 characters. It is stored on the Stage row and quoted in `stuck_reason` as `… last failure: ${reason} (${detail})`.
- The two matching `deferred-work.md` entries are already marked resolved.

## Boundaries & Constraints

**Always:**
- The detail is one line: newlines and runs of whitespace collapse to one space, and text past 200 characters is clipped to 199 characters plus `…`. It is empty → absent.
- The full detail stays in the log.
- The detail is the launch error message, `exit <code>: <last non-empty stderr line>` (or `signal <name>: …`), or the first failing output path with its validation message (AD-4).
- The `stages.detail` column comes from a new forward-only migration `0012`.

**Never:**
- Put environment values in the detail.
- Change the `❌` text glyph in message copy.
- Change the fixed `reason` vocabulary.
- Edit committed migrations, or the 1-4 and 1-7 frozen blocks.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Intake gives up | `intake.retries` used up on an Owner message | `setMessageReaction` with `👎`, then the unchanged reply; no reaction call names `❌` | N/A |
| Launch throws | Role `reviewer` missing, retries used up | Stuck reason `reviewer Stage failed 3 times; last failure: launch (no Role reviewer: …)` | N/A |
| `claude` exits | exit 1, stderr `a\nboom\n\n` | detail `exit 1: boom`; the full stderr tail is logged | N/A |
| Long detail | 500-character message | the stored detail and the Stuck line are clipped to 200 characters ending `…` | N/A |
| No detail | `unhandled_output`, `restart`, or a test-step failure | the Stuck reason renders exactly as today, with no parenthesis | N/A |

</frozen-after-approval>

## Code Map

- `src/adapters/telegram/messenger.ts:37-40` -- `FAIL_REACTION = '❌'` and its comment; also the `failAck` doc at :231.
- `src/core/ports/messenger.ts:15`, `src/adapters/telegram/poller.ts:115`, `src/core/coordinator/transitions.ts:40,400`, `src/core/domain/contract.ts:74` -- doc comments that name `❌` as the reaction. `poller.ts:26` `HANDLER_FAILED` is reply text: keep it.
- `src/core/domain/events.ts:53` -- the `stage_failed` schema; add `detail: z.string().min(1).max(200).optional()`.
- `src/core/domain/stage.ts` -- `stageSchema`, `StagePatch`; add `detail: z.string().nullish()` and a pure `oneLineDetail(text): string | undefined` (collapse, clip to 200, empty → undefined).
- `src/core/coordinator/transitions.ts:77,418-427` -- `StageUpdate` gains `detail?: string | null`. `stage_failed` stores it, and the exhausted reason appends ` (${detail})`.
- `src/core/coordinator/coordinator.ts:481-487` -- pass `detail` into `updateStage`.
- `src/adapters/sqlite/store.ts:61-63` -- add `detail` to `STAGE_PATCHABLE` and `STAGE_COLUMNS`. Insert passes `detail: null`, as `retries` does at :573.
- `src/adapters/sqlite/migrations/0012-stage-detail.ts` (new) and `index.ts` -- `ALTER TABLE stages ADD COLUMN detail TEXT`. Model it on `0007-stage-retries.ts`.
- `src/adapters/claude-cli/runner.ts:111-113` -- the no-result detail becomes `exit <code>: <last non-empty stderr line>`, or `signal <name>: …`, with no `: …` when stderr is empty. The runner logs the stderr tail (`STDERR_TAIL`) at warn.
- `src/app/stages.ts:236-237,318-321` -- the runner failure passes `oneLineDetail(result.detail)`. `#fail` (launch) passes `oneLineDetail(errorText(error))`. `UNHANDLED_OUTPUT` gets no detail. Logging is unchanged.
- `src/adapters/telegram/cards/stuck-card.ts` -- no change: it renders `stuck_reason` through `line(…, REASON_MAX=300)`.
- `test/adapters/telegram/messenger.test.ts:113`, `test/adapters/telegram/poller.test.ts:381`, `test/app/intake.test.ts:304,358` -- expect `👎`.

## Tasks & Acceptance

**Execution:**
- [x] `src/adapters/telegram/messenger.ts` and the doc comments listed above -- set `FAIL_REACTION = '👎'` and name `👎` in the comments -- AD-10 as amended.
- [x] `src/core/domain/stage.ts`, `src/core/domain/events.ts` -- add the `detail` field and `oneLineDetail` -- AD-4 as amended.
- [x] `src/adapters/sqlite/migrations/0012-stage-detail.ts`, `index.ts`, `src/adapters/sqlite/store.ts` -- add the column, register the migration and map the column -- AD-23.
- [x] `src/core/coordinator/transitions.ts`, `src/core/coordinator/coordinator.ts` -- store the detail and quote it in the exhausted reason.
- [x] `src/adapters/claude-cli/runner.ts`, `src/app/stages.ts` -- produce the one-line detail and pass it in `stage_failed`.
- [x] Tests -- update the four `❌` reaction assertions. Add tests for:
  - `oneLineDetail`: collapse, clip, empty;
  - the runner `exit` detail: last non-empty stderr line, and empty stderr;
  - the transition: detail on the Stage update and in the exhausted reason, and no detail;
  - migration and store round-trip of `detail`;
  - a stages test: a missing Role exhausts its retries, and `stuck_reason` contains `last failure: launch (no Role reviewer`.

**Acceptance Criteria:**
- Given a database at migration 0011, when the daemon migrates, then `stages` has a nullable `detail` column, and existing rows read `detail` null.
- Given a `stage_failed` that a retry follows, when it is applied, then the failed Stage row keeps its `detail` and the Stuck card is not sent.

## Design Notes

The Stage runner already gets `StageRun.detail`, logs it and drops it. Two choices keep the port shape unchanged:
- The runner's `exit` detail is reshaped to the AD-4 one-line form, so the port carries the detail as AD-4 defines it.
- The full stderr goes to the runner's own log.

A launch error keeps its full message (for example `no Role reviewer: no layer has roles/reviewer/`) and is clipped, not abbreviated.

## Verification

**Commands:**
- `pnpm build && pnpm typecheck && pnpm lint && pnpm test` -- expected: all exit 0.

## Implementation Notes

- `timeout` and `max_turns` pass no detail: their runner text only repeats the reason, and the Always list names only the launch error, the `exit`/`signal` line and the failing output path (review triage #2). Other runner failures keep their runner text as the detail.
- The runner logs the full stderr tail at warn as `stage_stderr` on any failed attempt with stderr.
- `oneLineDetail` counts UTF-16 units like the event schema's `max(200)` and never splits a surrogate pair.
- The stages missing-Role test inserts attempts 1 and 2 as failed rows: a retry in `implementing` relaunches as `implementer`, so three real `reviewer` launches cannot be driven.

## Spec Change Log

## Review Triage Log

| # | Source | Finding | Verdict | Evidence | Route |
|---|--------|---------|---------|----------|-------|
| 1 | verification-gap, blind | No test shows a runner-failure detail reaching the Stage row, the `stage_failed` payload and `stuck_reason`, or being clipped to 200 characters end to end | medium | The crash test matches `last failure: exit` by regex; removing the `detail` spread in `stages.ts` or the `oneLineDetail` call breaks no test, and nothing parses events at runtime | patch |
| 2 | blind | `timeout` and `max_turns` carry their canned runner text as detail (`timeout (the Stage ran past its timeout)`) | low | The Always list names only the launch error, `exit`/`signal` form or failing output path; the parenthesis repeats the reason on every timeout Stuck card | patch |
| 3 | blind | Other `exit`/`invalid_output` paths (`claude reported <subtype>`, `the result carries no structured_output`) are not in the `exit <code>: …` form | low | These come with a `result` message, so there is no exit code or stderr line to quote; the text names the actual cause and stays within 200 characters | reject |
| 4 | blind | Nothing enforces "never includes environment values" in the detail | maybe-false | Stages get no secrets (AD-14) and the detail is the launch error or claude's last stderr line; settling it needs an audit of what `claude` prints to stderr on failure | defer |
| 5 | blind, edge | ANSI escapes and control characters pass through into the detail | low | Real only if `claude` colours stderr when it is a pipe, which it does not do in everyday use; the fix adds a stripping guard | reject |
| 6 | edge | A last stderr line that is only an escape sequence gives a garbage detail | low | Same cause as #5; not seen in everyday use and needs a new guard | reject |
| 7 | blind | The event schema does not enforce one line (no newline refinement) | low | Events are not parsed at runtime; both current producers go through `oneLineDetail`; a future producer is hypothetical | reject |
| 8 | blind | No test shows the Stuck card keeps a full 200-character detail | false | `role` + ` Stage failed N times; last failure: ` + reason + ` ()` + 200 stays under `REASON_MAX = 300` (about 265 at most) | reject |
| 9 | blind | The stages missing-Role test inserts attempts 1 and 2 instead of three real launches | low | A retry in `implementing` relaunches as `implementer`, so three real `reviewer` launches cannot be driven; the Coordinator test covers the real retry path with details | reject |
| 10 | blind | No negative test that a successful run with stderr logs no `stage_stderr` | low | The guard is `outcome === 'failed'`, a single condition; missing the test harms no user | reject |
| 11 | blind | `0012` comment says detail is null "for every other attempt" | false | Attempts with no launch error, `exit` form or output path are those "other attempts"; the comment is accurate | reject |
| 12 | edge | `log.warn` throwing inside `settle` would leave `run()` unresolved | false | The `Log` port's implementations do not throw; the same pattern is used for every other log call in the runner | reject |
| 13 | edge | An output-hook error gives `unhandled_output` with no detail | false | The spec and I/O matrix require no detail for `unhandled_output` | reject |
| 14 | edge | Test-step failures put raw, possibly multi-line error text in `reason` instead of `detail` | low | Pre-existing in `src/app/test-step.ts:103,129`, not changed by this story; the Stuck card clips the line at 300 | defer |
| 15 | edge | A stderr line longer than `STDERR_TAIL` is quoted from mid-line without a marker | low | Needs a single stderr line over 4000 characters, and the detail is clipped to 200 with `…` anyway | reject |
