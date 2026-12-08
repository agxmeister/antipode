---
title: 'No cancel after Integration starts; Task numbers from the first draft'
type: 'feature'
created: '2026-12-07'
status: 'done'
route: 'dispatch'
review_loop_iteration: 1
baseline_commit: 'd6084822013d92cd18ea5ad4f1d2330b443422db'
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
- `src/adapters/telegram/cards/controls.ts:28` -- `unknown` copy; reuse the Draft card's discard-pending line (export it once from `draft-card.ts`, do not repeat the string) and the reply/edit renderers with an `Undo` button (`UNDO` from `draft-card.ts`, `expires_at: task.undo_expires_at`).
- Closing the `/cancel` reply (Owner decision 2026-12-08, review loop 1) -- the reply (and the `Which Task?` message edited into it) gets its own outbox kind. When the Task leaves `discard_pending`, the same transaction that queues the Draft card's edit also queues an edit of every sent reply of that kind for the Task: `undone` → `Restored`, `undo_expired` → `Discarded`, both with no keyboard. Find the rows with a store query by kind and `task_id` (new port method if none fits) and target them by `target_outbox_id`. Never edit a reply from inside `applyEvent` (AD-3): queue it where the Draft card's close/redraw is queued today.
- Reuse: `TOAST`, and the `DISCARD`/`UNDO` callbacks in `src/app/intake.ts:466-484`.
- Tests: `test/app/controls.test.ts` (harness; rows :242, :303), `test/app/intake.test.ts:189`, `test/adapters/telegram/poller.test.ts:510-512`, the transitions table tests, draft-card tests, the migration tests next to the other `migrations` tests.

## Tasks & Acceptance

**Execution:**
- [x] `transitions.ts`, `drafts.ts`, `stages.ts` -- number at first `draft_ready`, cancel refusal, narrowed card strip, slug rule, Intake env -- AD-3, AD-5, ID rule
- [x] `migrations/0014-draft-numbers.ts`, `index.ts` -- number existing drafts -- AD-23
- [x] `draft-card.ts`, `poller.ts` -- `#n` title, single `stateToast` form
- [x] `controls.ts`, `cards/controls.ts` -- draft discard via `/cancel`, accepted states, unknown copy
- [x] Close the `/cancel` reply when the Task leaves `discard_pending` (`Restored` / `Discarded`, no keyboard)
- [x] Tests -- one per matrix row, plus: transition table rows for `cancel` from each of the three states (ignored); a `cancel` from `accept_pending` still strips the card; migration test (two Projects, gaps, null for contract-less `draft`); fix the existing expectations that assume unnumbered drafts; the review-loop-1 tests listed in the Spec Change Log

**Acceptance Criteria:**
- Given `pnpm build && pnpm typecheck && pnpm lint && pnpm test`, when run, then every command exits 0.

## Implementation Notes

## Spec Change Log

- **Review loop 1 (2026-12-08).** Trigger: the `/cancel`-on-draft reply stayed `Discarded · undo within 1 min` with a live-looking `Undo` after Undo or expiry (Blind Hunter, Edge Case Hunter). Owner chose to close it. Amended: Code Map (new reply-closing bullet, discard copy defined once) and Execution (new task). Known-bad state avoided: a stale reply that still offers Undo. KEEP (the first derivation got these right; reproduce them):
  - `draft_ready` numbering with `task.task_no ?? ctx.nextTaskNo()`; `UNCANCELLABLE_STATES` exported from `transitions.ts`; `CARDED_REVIEW_STATES` = `in_review`, `accept_pending`; slug rule keyed on draft states; Intake Stage uses `null` for the number in dirs and env; migration 0014 as `UPDATE … FROM` with `ROW_NUMBER()` offset by `MAX(task_no)`; Draft card heading; `stateToast` fallback `This Task is …`; `/cancel` discard by reply, number, single candidate and candidate tap; `applyEvent` in the coordinator `Pick`.
  - The `scheduler.ts` usage-window notice check becomes `task.state !== 'draft' && task.task_no !== null` (Intake on a numbered draft sends no wait notice).
  - One cancel-refusal predicate, exported from `transitions.ts` and used by both `generic` `cancel` and `controls.ts` `accepts()`: refused in `UNCANCELLABLE_STATES` or `paused` with `resume_state` in them.
  - `#discard` treats a missing re-read as a refusal (never builds an `Undo` from the pre-event Task). Comments: the `/cancel` exclusion list is not called "draft states"; the `nextTaskNo` doc names the `approved` fallback as a guard for Tasks numbered by neither `draft_ready` nor migration 0014.
  - Tests to add beyond the first derivation: a held numbered `draft` sends no `usage_window_wait` notice (`scheduler.test.ts`); a `PICK_CANCEL` tap on a Task paused from `integrating` gets the state toast and no confirmation; `applyEvent` refusing `discarded` gives the state-toast reply with no `Undo` on `/cancel 12` and a stale toast on a candidate tap; a confirm `Cancel` tap after the Task moved to `integrating` gets a state toast and no `Cancelled` edit; draft-card unit tests for the `#n · title · draft` heading in open, `discard_pending` and discarded, and `#n · title` once approved; migration 0014 leaves a contract-less `awaiting_approval` null and an already-numbered draft unchanged; the reply closes to `Restored` on Undo and to `Discarded` on expiry, using Intake's real `UNDO` callback rather than a test copy where the harness allows.

## Review Triage Log

| Finding | Verdict | Route | Evidence |
|---|---|---|---|
| `/cancel` reply never closed after Undo or expiry (BH1, ECH3) | medium | bad_spec | No effect edits the reply; Owner chose to close it (2026-12-08). |
| Discard copy written twice (BH2) | low | patch → KEEP | Same string in `cards/controls.ts:36` and `draft-card.ts:126`. |
| Cancel refusal defined twice (BH3, ECH5) | low | patch → KEEP | Agree today only because `merged`/`release_failed` are not in `ACTIVE_STATES`. |
| `NOT_CANCELLABLE` comment says "draft states" (BH4) | low | patch → KEEP | List spreads `UNCANCELLABLE_STATES`. |
| Open Draft cards not redrawn after 0014 (BH5) | low | reject | One-time upgrade; the next card edit shows the number; fix needs a new startup path. |
| Scheduler numbered-draft rule untested (BH6, VG1) | medium | patch → KEEP | Reverting the guard passes every test. |
| Controls harness copies the Undo handler (BH7) | low | patch → KEEP | Callbacks are a global registry by command (`daemon.ts:231,238`), so production reaches Intake's; test gap only. |
| Confirm `Cancel` tap after Integration untested (BH8) | low | patch → KEEP | No test drives that path. |
| No draft-card unit tests for the heading (BH9) | low | patch → KEEP | Covered only via Intake integration. |
| `getTask ?? task` can build `Undo` with null expiry (BH10) | low | patch → KEEP | Direct correction: treat missing re-read as refusal. |
| `nextTaskNo` comment vague (BH11) | low | patch → KEEP | Direct comment correction. |
| Migration test edges (BH12) | low | patch → KEEP | Contract-less `awaiting_approval` and pre-numbered draft not covered. |
| `PICK_CANCEL` `accepts` guard unreached (VG2) | medium | patch → KEEP | Deleting the guard passes every test. |
| Refused discard path untested (VG3) | medium | patch → KEEP | No harness refuses `discarded`. |
| Dependency on a numbered draft accepted at approval (ECH1) | false | reject | SPEC CAP-15: a Task waits until its dependency merges; a cancelled dependency goes Stuck on dependencies, so it never waits forever. |
| Old `depends_on` now resolves to migrated drafts (ECH2) | low | reject | Same semantics as ECH1; needs a draft written with a number that did not exist yet. |
| `PICK_CANCEL` with no chat/message id gives no feedback (ECH4) | low | reject | Callback taps on bot messages always carry the message; the Draft card still edits. |
| Direct `cancelTask` on `awaiting_approval` skips Undo (ECH6) | false | reject | No caller reaches it: `/cancel` routes drafts to `discarded`; unchanged pre-existing Coordinator behaviour, kept by the spec. |
| R2: failed close edit counts as closed; comment disagrees with filter (BH, ECH) | low | patch | `closed` set ignores row status; direct filter fix. |
| R2: close of a reply edited into `Which Task?` depends on the edit row's `sent_message_id` (BH) | low | patch | An edit answered "not modified" records no message id; target the root's `target_message_id` instead. |
| R2: generic `cancel` from `discard_pending` leaves the reply open (BH) | false | reject | carried ECH6: no caller sends `cancel` to a draft; `/cancel` excludes `discard_pending`. |
| R2: reply copy (`Restored`, `Discarded`, the reply itself) has no UX-doc source (BH) | medium | defer | Owner chose the copy on 2026-12-08; the UX docs must get it through `bmad-correct-course`, which is the Owner's call. |
| R2: close query runs on every open-card render (BH) | low | reject | One indexed query per render; keying on cause needs new payload plumbing. |
| R2: `/pause 12` / `/cancel 12` on a numbered draft untested (BH) | low | patch | Behaviour changed (state toast instead of unknown); add tests. |
| R2: weak `toBeDefined` assertion; approved case unchecked (BH) | low | patch | `toBeDefined` passes for null. |
| R2: Intake `EVIDENCE_DIR` on a numbered draft unasserted (BH) | low | patch | Reverting only `EVIDENCE_DIR` passes every test. |
| R2: Correction first run gets no number untested (BH) | low | patch | Only failed and not-actionable cases tested. |
| R2: draft-state list in three places; stale `task_no !== null` in `approved` (BH) | low | reject | The migration literal must stay a literal (AD-23); no caller diverges today. |
| R2: applied discard then immediate Undo reported as "refused" (BH) | low | reject | The reply states the Task's true current state (`#n is waiting for your approval now.`). |
| R2: renderCard re-parses payload; scheduler keeps a redundant `task_no` check (BH) | low | reject | Cosmetic. |
| R2: dependency on a numbered draft (ECH) | false | reject | carried ECH1. |
| R2: candidate tap without chat/message id (ECH) | low | reject | carried ECH4. |
| R2: migration numbers a `draft` with a contract that never applied `draft_ready` (ECH) | false | reject | The frozen migration rule numbers every unnumbered draft-state Task with a contract; a revising draft (`draft`, contract, pre-1-14b unnumbered) must be numbered. |

## Verification

**Commands:**
- `pnpm build && pnpm typecheck && pnpm lint && pnpm test` -- expected: all exit 0
