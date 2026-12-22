---
title: 'Parking Lot promotion: → Task and Dismiss from the Review card and /parked'
type: 'feature'
created: '2026-12-22'
status: 'ready-for-dev'
route: 'dispatch'
review_loop_iteration: 0
baseline_commit: 'e83654b3adf9ca67cd75d86aa0c1a3a52f22b27f'
context:
  - '{project-root}/docs/planning-artifacts/sprint-change-proposal-2026-12-22.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** Parked findings show on the Review card, but the Owner cannot act on them. `/parked` has no handler, and the same finding is parked again on every lap (CAP-33, deferred item 1-9 #13/#14).

**Approach:** Coordinator commands `promoteFinding` and `dismissFinding`. Promote starts Intake on a scratch draft linked to the finding (`tasks.source_finding_id`). Finding buttons on the Review card and a `/parked` list run them. The draft's numbering or retirement edits the tapped message. Re-parking is deduplicated, and `criterion_id` is normalized.

## Boundaries & Constraints

**Always:**
- Migration `0017-promotion.ts`: `tasks.source_finding_id TEXT REFERENCES parking_lot(id)`.
- `parking_lot.status` changes only in Coordinator transactions:
  - promote: `open → promoted`;
  - dismiss: `open → dismissed`;
  - revert: `promoted → open`, when a draft with `source_finding_id` and `task_no IS NULL` enters `cancelled`, in that same transaction.
- A finding not in the expected status refuses the change.
- Promotion, in one transaction:
  - set the finding `promoted`;
  - create the draft as `createTask` does (`intake: true`). Its `new_draft` source carries `{finding: id, tap: {chat_id, message_id}}`, and the Task gets `source_finding_id`.
- The first `task_no` of a draft with `source_finding_id` queues a `parked_finding` edit to `→ Drafted #n`. The revert queues `→ Not drafted`. While the source Task is `in_review`, the Review card is also redrawn.
- Copy, exactly per EXPERIENCE/DESIGN:
  - list message: `🅿️ P${n} ${note} (from #${id})`;
  - its buttons: `→ Task` · `Dismiss`;
  - state lines: `→ Drafting`, `→ Drafted #${id}`, `→ Not drafted`, `Dismissed`;
  - stale toasts: `P${n} is promoted now.` / `P${n} is dismissed now.`;
  - empty list: `Parking Lot is empty.`;
  - Draft card line under the title: `From #${id} · P${n}`.
- Review card:
  - It lists findings of the Task that are not dismissed. A promoted finding's line gets the suffix ` → Drafting` or ` → Drafted #n`.
  - Row 2 holds a `🅿️ P${n} → Task` button for each of 1–2 open findings, or a single `🅿️ Parked (${n}) →` when 3 or more are open. That button sends the Parked list for that Task only.
  - Row 2 is bound to `in_review` and the round, and is dropped wherever row 1 is (`accepted`, `changes`, `settled`, …). It is rebuilt on `restore`.
- `/parked`:
  - One silent message for each open finding of every Task in the chat's Project, cancelled Tasks included, ordered by `task_no` and then `p_no`.
  - The list's buttons are bound to the source Task with no `states`. The handler checks the finding's status: anything other than open gets the stale toast and a redraw of the tapped message from rows.
- A promoted draft's Intake brief gets a `### Promoted finding` section: source `#n` title, the criterion text when `criterion_id` is a live `AC<n>`, and the note. It must return exactly one `new_draft`. Any other output retires the draft (own-stage `cancel`), which reverts the finding.
- Dedupe: Triage parking skips a finding whose `criterion_id` and note (trimmed, whitespace collapsed, case-folded) match any existing row of the Task, whatever its status. The Validator brief lists the open findings as already parked: do not report them again.
- `criterion_id` normalization at parking: `ac 2`, `AC2:`, `ac-2` → `AC2` when that criterion is live; otherwise keep the trimmed label.

**Never:**
- No auto-drafting.
- No Dismiss on the Review card.
- No change to the source Task's state.
- Taps never go through Intake.
- Never edit migrations 0001–0016.
- No question reply and no `INTAKE_FAILED` reply for a promoted draft: it has no Owner message, and `→ Not drafted` says it.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Promote from /parked | P1 open, tap `→ Task` | message `… → Drafting`, then the Draft card `#15 · … · draft` / `From #12 · P1`, then the message `→ Drafted #15` | — |
| Not drafted | Intake `not_actionable`, or retries exhausted | P1 `open`, message `→ Not drafted`, listed by the next `/parked` | — |
| Card promote | #12 in Review, P1 tapped | card line ` → Drafting`, the P1 button gone, row 1 kept | — |
| Card revert | the same, Intake fails, #12 still in Review | line suffix removed, P1 button back | — |
| Dismiss | P2 open | `Dismissed`, buttons removed, row kept | — |
| Stale | P1 already promoted, old `/parked` message tapped | toast `P1 is promoted now.`, message redrawn to `→ Drafted #15` | — |
| 3 open | #12 in Review | one `🅿️ Parked (3) →`, which sends 3 messages | — |
| After Accept | #12 accepted | the card has no row 2; P1 stays in `/parked` | — |
| Empty | no open findings | `Parking Lot is empty.` | — |
| Repeat park | lap 2 re-reports P1's note | no new row | — |

## Owner decisions (2026-12-22)

See Sprint Change Proposal 2026-12-22, decisions 1–6 and 4.8. Scope is kept whole.

</frozen-after-approval>

## Code Map

- `src/core/coordinator/coordinator.ts:145,156` `createTask`/`#createNow`: reuse them for the draft. `:640` `#applyNow`: generic hooks for the first `task_no` and the revert (as `record_cost_sample` is done); `:486` `refreshCard`.
- `src/core/coordinator/transitions.ts:420` (`draft_ready` assigns `task_no`), `:525` (own-stage `cancel`), `:553-573` (retries in `draft`), `enter()` `:310-340` (Review card modes). Do not add finding logic to the transition table.
- `src/core/domain/loop.ts:19-31` `ParkedFinding`; `src/core/domain/effects.ts:9` (a `notify` with `notice_kind: 'parked_finding'`).
- `src/core/ports/store.ts:99-104`, `src/adapters/sqlite/store.ts:709-731`: add `parkedFinding(id)`, `openParkedOfProject(projectId)`, `setParkedStatus(id, from, to)`, and dedupe in `insertParkedFindings`; `migrations/index.ts`.
- `src/app/intake.ts:79-88` source keys (add `FINDING_SOURCE`), `:109` `messageSource`, `:288-455` outputHook (non-`new_draft` → `cancel` for promoted drafts; skip `#ask` replies), `:637` callback pattern.
- `src/app/stages.ts:328-337` parking (normalize and dedupe), `:436`/`:622` `#intakeBrief`/`renderIntakeBrief`, `:508` brief `parked`, `:903-907` Implementer and Validator sections.
- `src/adapters/telegram/cards/review.ts:60` `reviewKeyboard` (row 2), `:115-120` lines, `:177-208` `renderReviewCard` modes.
- `src/adapters/telegram/cards/draft-card.ts:166-172` title block. New `cards/parked.ts` (list message, state edit by `target_message_id`); register it in `cards/index.ts:31`.
- `src/adapters/telegram/poller.ts:72` `CallbackInput` (`chatId`, `messageId`), `:89` `CallbackCommand`; `card.ts:100` `keyboard`.
- `src/app/read-commands.ts:129-170` (add `parked`, widen the store `Pick`); new `src/app/parked.ts` callbacks; `src/app/daemon.ts:262-283` registration.
- Tests: `test/core/coordinator/*`, `test/adapters/telegram/review.test.ts`, `test/app/read-commands.test.ts`, `test/app/stages.test.ts`, `test/app/daemon.test.ts`, the fake `claude`.

## Tasks & Acceptance

**Execution:**
- [ ] `src/adapters/sqlite/migrations/0017-promotion.ts`, `index.ts`, `core/ports/store.ts`, `adapters/sqlite/store.ts` -- column, queries, dedupe
- [ ] `src/core/coordinator/coordinator.ts`, `core/domain/*` -- `promoteFinding`, `dismissFinding`, numbering and revert hooks
- [ ] `src/app/intake.ts`, `src/app/stages.ts` -- promoted source, brief sections, outputs other than `new_draft`, `criterion_id` normalization
- [ ] `src/adapters/telegram/cards/parked.ts`, `review.ts`, `draft-card.ts`, `index.ts` -- list, edits, row 2, suffixes, `From` line
- [ ] `src/app/parked.ts`, `read-commands.ts`, `daemon.ts` -- `/parked`, callbacks, wiring
- [ ] tests -- one per matrix row, plus: status guards refuse wrong transitions; promotion and revert are atomic; `/parked` writes no Task state

**Acceptance Criteria:**
- Given a booted daemon with the fake `claude`, when the Owner taps `🅿️ P1 → Task` on a Review card, then a numbered Draft card with `From #n · P1` arrives and the source Task's state is unchanged.
- Given `pnpm verify`, when it is run, then it exits 0.

## Implementation Notes

## Spec Change Log

## Review Triage Log

## Verification

**Commands:**
- `pnpm verify` -- expected: build, typecheck, lint, tests and the `dist/` smoke run all pass
