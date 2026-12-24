---
title: '→ Not drafted: the /parked message gets its buttons back'
type: 'feature'
created: '2026-12-24'
status: 'done'
route: 'oneshot'
review_loop_iteration: 0
context:
  - '{project-root}/docs/planning-artifacts/sprint-change-proposal-2026-12-24.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** When a promoted finding's draft is retired without a number, the tapped `/parked` message reads `→ Not drafted` with no buttons, though the finding is `open` again. The Owner must send `/parked` again to act on it (Sprint Change Proposal 2026-12-24, decision 2).

**Approach:** When the finding is `open`, the `/parked` state edit keeps `→ Not drafted` and puts back the `→ Task` · `Dismiss` keyboard of a fresh `/parked` message. The Review card already matches decision 1 (plain line, button back) and does not change.

</frozen-after-approval>

## Implementation Notes

- `src/adapters/telegram/cards/parked.ts`: `findingStateEdit(finding, messageId, env: CardEnv)` puts back `findingKeyboard` (shared with `parkedMessages`) when `finding.status === 'open'`; other statuses keep `NO_KEYBOARD`. `renderParkedFinding` passes its `env`; the stale-tap redraw in `src/app/parked.ts` renders through `#reply`'s `env` and never reaches the open branch (`#stale` returns early for an open finding).
- The Review card needed no change: `promotionSuffix` is already empty for an open finding and the card rebuild restores its button (`review.test.ts`, card promote revert case).
- Doc comments on `PARKED_FINDING` and `#promotionHooks` (`coordinator.ts`) and `epic-1-context.md` updated.
- Tests: `review.test.ts` state loop checks the restored keyboard and its bindings; `parked.test.ts` re-taps `→ Task` after `→ Not drafted` (a new draft) and taps `Dismiss` after a retries-exhausted revert.
- `pnpm verify`: 2 of 3 runs failed `test/app/loop.test.ts` "round 2 prior …" (unrelated Evidence path); the third exited 0, and 4 plain `pnpm test` runs passed. Deferred as a load-dependent flake.

## Review Triage Log

| # | Finding | Verdict | Evidence | Route |
|---|---------|---------|----------|-------|
| 1 | no test taps the restored `Dismiss` | low | success criterion names both buttons | patch |
| 2 | restored buttons' bindings unchecked | low | a wrong `finding_id` would pass the text check | patch |
| 3 | `findingStateEdit` labels any open finding `→ Not drafted` | false | `findingStateLine` did so before; `parked_finding` for an open finding is queued only by the revert, and `#stale` returns early for open | reject |
| 4 | each render inserts callback rows | low | same as every card keyboard (`parkedMessages`, Review card); orphaned rows are harmless | reject |
| 5 | `coordinator.ts` doc comments stale | low | `PARKED_FINDING`, `#promotionHooks` | patch |
| 6 | spec 1-17 matrix and triage #10 still say no buttons | low | the reversal is recorded in Sprint Change Proposal 2026-12-24 and this spec; editing a done spec is out of scope | reject |
| 7 | this spec lacks ACs, matrix, verification | false | oneshot route keeps only Intent and Implementation Notes | reject |
| 8 | signature note vague | low | notes rewritten as built | patch |
| 9 | epic context drops "open again" | low | wording aligned with EXPERIENCE | patch |
