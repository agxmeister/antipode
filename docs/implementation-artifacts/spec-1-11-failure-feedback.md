---
title: '👎 failure reaction and Stage failure detail on the Stuck card'
type: 'feature'
created: '2026-12-01'
status: 'ready-for-dev'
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
- [ ] `src/adapters/telegram/messenger.ts` and the doc comments listed above -- set `FAIL_REACTION = '👎'` and name `👎` in the comments -- AD-10 as amended.
- [ ] `src/core/domain/stage.ts`, `src/core/domain/events.ts` -- add the `detail` field and `oneLineDetail` -- AD-4 as amended.
- [ ] `src/adapters/sqlite/migrations/0012-stage-detail.ts`, `index.ts`, `src/adapters/sqlite/store.ts` -- add the column, register the migration and map the column -- AD-23.
- [ ] `src/core/coordinator/transitions.ts`, `src/core/coordinator/coordinator.ts` -- store the detail and quote it in the exhausted reason.
- [ ] `src/adapters/claude-cli/runner.ts`, `src/app/stages.ts` -- produce the one-line detail and pass it in `stage_failed`.
- [ ] Tests -- update the four `❌` reaction assertions. Add tests for:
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

## Spec Change Log

## Review Triage Log
