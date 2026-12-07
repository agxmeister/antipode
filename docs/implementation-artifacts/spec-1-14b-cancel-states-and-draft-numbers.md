---
title: 'No cancel after Integration starts; Task numbers from the first draft'
type: 'feature'
created: '2026-12-07'
status: 'ready-for-dev'
route: 'dispatch'
review_loop_iteration: 0
context:
  - '{project-root}/docs/planning-artifacts/sprint-change-proposal-2026-12-06.md'
  - '{project-root}/docs/planning-artifacts/architecture/architecture-antipod-2026-11-05/ARCHITECTURE-SPINE.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** `cancel` still runs from `integrating`, `merged` and `release_failed`, where the code may already be on `main`. A draft has no Task number until approval, so `/cancel 13` cannot name it, the Draft card has no `#`, and drafts need their own stale toast (correct-course 2026-12-06).

**Approach:** The Coordinator assigns `task_no` on the first `draft_ready` and refuses `cancel` from the three Integration states. A migration numbers existing drafts. `/cancel` matches drafts and discards them. The draft-only copy goes, and the unknown-number reply becomes `No Task #${id} in ${Name}.`

## Boundaries & Constraints

**Always:**
- `task_no` is set when `draft_ready` is first applied to a Task: by Intake's first draft or by a contract file. An Intake first run that fails, is not actionable, or turns out to be a Correction never applies `draft_ready`, so it gets no number. Numbers are never reused, so they can skip. `approved` keeps `task_no ?? next` as a fallback. Bootstrap numbering is unchanged.
- The Branch and worktree are still created at approval (`prepare_branch`). The slug follows the title while the Task is a draft (`draft`, `awaiting_approval`, `discard_pending`) and is fixed from approval on.
- An Intake Stage on a numbered draft keeps the draft environment: Intake cwd `_main`, the `_draft` Evidence and prior dirs, no `ANTIPOD_TASK` and no `ANTIPOD_PRIOR`. Its brief says `Task #n`.
- Generic `cancel` is `ignored(invalid)` from `integrating`, `merged` and `release_failed`, and from `paused` with `resume_state = integrating`. Every other non-terminal state keeps today's behaviour.
- `cancel` strips the Review card only from `in_review` and `accept_pending`, and from `paused` when its `resume_state` is one of those two.
- Migration `0014`: every Task with `task_no IS NULL` in `draft`, `awaiting_approval` or `discard_pending` that has a contract row gets the next numbers of its Project, ordered by `created_at, id`.
- Draft card title: `<b>#n · title</b> · draft` while open, discard-pending or discarded; `<b>#n · title</b>` once approved (DESIGN `draft-card.titlePattern`).
- `stateToast` always reads `#n is ${state} now.`. Its `This draft is …` branch is removed.
- `/cancel` accepts a numbered `awaiting_approval` draft, by reply, by number, as the only candidate or as a candidate tap. It applies `discarded` with no confirmation. The Draft card edits to `Discarded · undo within 1 min` with `Undo` (existing effect). The command gets a silent reply `Discarded · undo within 1 min` with its own `Undo` button: the card's `UNDO` callback, bound to `discard_pending` and expiring with `undo_expires_at`.
- `ACCEPTED_STATES.cancel` = `awaiting_approval` plus the non-terminal, non-draft states, minus `integrating`, `merged` and `release_failed`. A Task paused from `integrating` is refused too. A refused `/cancel` replies `#n is ${state} now.`
- The unknown-number copy is `No Task #${label} in ${Name}.` (`/pause 99`, `/pause foo`).

**Never:**
- No new Task states or transitions. No change to the Stuck card, the Review card copy, or the Branch timing.
- No edits to committed migrations. No Intake `cancel` or amendment handling (that is the Intake messages follow-up spec).

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| First draft numbered | Intake writes the first draft in a Project whose highest number is 11 | `task_no` 12; Draft card `#12 · Rest timer · draft` | — |
| Failed first run | Intake first run exhausts its retries | cancelled, `task_no` null; the next draft takes 12 | — |
| Revision keeps number | Owner reply re-drafts #12 | still #12; slug follows the new title | — |
| Approve | `Approve` on #12 | #12 unchanged; Branch `antipod/12-<slug>` | — |
| Cancel draft | `/cancel 12`, #12 `awaiting_approval` | `discard_pending`; card shows Undo; reply sent | — |
| Draft candidate | `/cancel`, #12 draft and #14 implementing | `Which Task?` lists both; tapping #12 discards it | — |
| Cancel refused | `/cancel 9`, #9 `integrating` / `merged` / `release_failed` / paused from `integrating` | reply `#9 is ${state} now.`; no event applied | — |
| Coordinator refusal | `cancelTask` on a Task in `merged` | `ignored(invalid)`; release proceeds | — |
| Unknown | `/pause 99` | reply `No Task #99 in Training.` | — |
| Stale draft tap | `Approve` on #12 after it is discarded | toast `#12 is discarded · undo open now.` | — |
| Migration | Unnumbered `awaiting_approval` draft, Project max 5 | becomes #6; a first-run `draft` with no contract stays null | — |

## Owner decisions (2026-12-07)

- A Task paused from `integrating` refuses `cancel`, like the three Integration states.
- The `/cancel`-on-draft reply carries its own `Undo` button.
- The spec stays whole (about 1,900 tokens).

</frozen-after-approval>

## Code Map

- `src/core/coordinator/transitions.ts:384-386` -- `draft.draft_ready` patches `task_no: task.task_no ?? ctx.nextTaskNo()`; `approved` keeps its fallback; `nextTaskNo` doc :17. `generic` `cancel` :474 refuses the three states. `CARDED_REVIEW_STATES` :81 is used only by the `cancelled` case :288; narrow it to `in_review`, `accept_pending`.
- `src/core/coordinator/drafts.ts:73-74` -- slug rule keyed on draft states, not `task_no === null`.
- `src/app/stages.ts:365-374,536-538` -- for `stage.role === INTAKE_ROLE` use `null` in place of `task.task_no` for the prior and Evidence dirs and the env. `renderBrief` :918 needs no change.
- `src/adapters/sqlite/migrations/0014-draft-numbers.ts` (new) + `index.ts` -- `UPDATE … FROM (… ROW_NUMBER() OVER (PARTITION BY project_id ORDER BY created_at, id))` offset by the Project's `MAX(task_no)`.
- `src/adapters/telegram/cards/draft-card.ts:106-109` -- title with `#n`; update the header doc comment.
- `src/adapters/telegram/poller.ts:18-21` -- `stateToast` without the draft branch. A null number (unreachable: such Tasks have no card or control) renders `This Task is ${state} now.`
- `src/app/controls.ts` -- `ACCEPTED_STATES.cancel`; in `accepts()` keep `task_no !== null`; an `awaiting_approval` target, single candidate or `PICK_CANCEL` tap applies `applyEvent(id, {type: 'discarded'})` and replies. Add `applyEvent` to the coordinator `Pick`. A `PICK_CANCEL` tap on a draft edits the `Which Task?` message into that reply. Candidates come from `tasksInStates(ACCEPTED_STATES.cancel)`.
- `src/adapters/telegram/cards/controls.ts:28` -- `unknown` copy; add `discarded: 'Discarded · undo within 1 min'` and the reply/edit renderers with an `Undo` button (`UNDO` from `draft-card.ts`, `expires_at: task.undo_expires_at`).
- Reuse: `TOAST`, and the `DISCARD`/`UNDO` callbacks in `src/app/intake.ts:466-484`.
- Tests: `test/app/controls.test.ts` (harness; rows :242, :303), `test/app/intake.test.ts:189`, `test/adapters/telegram/poller.test.ts:510-512`, the transitions table tests, draft-card tests, the migration tests next to the other `migrations` tests.

## Tasks & Acceptance

**Execution:**
- [ ] `transitions.ts`, `drafts.ts`, `stages.ts` -- number at first `draft_ready`, cancel refusal, narrowed card strip, slug rule, Intake env -- AD-3, AD-5, ID rule
- [ ] `migrations/0014-draft-numbers.ts`, `index.ts` -- number existing drafts -- AD-23
- [ ] `draft-card.ts`, `poller.ts` -- `#n` title, single `stateToast` form
- [ ] `controls.ts`, `cards/controls.ts` -- draft discard via `/cancel`, accepted states, unknown copy
- [ ] Tests -- one per matrix row, plus: transition table rows for `cancel` from each of the three states (ignored); a `cancel` from `accept_pending` still strips the card; migration test (two Projects, gaps, null for contract-less `draft`); fix the existing expectations that assume unnumbered drafts

**Acceptance Criteria:**
- Given `pnpm build && pnpm typecheck && pnpm lint && pnpm test`, when run, then every command exits 0.

## Implementation Notes

## Spec Change Log

## Review Triage Log

## Verification

**Commands:**
- `pnpm build && pnpm typecheck && pnpm lint && pnpm test` -- expected: all exit 0
