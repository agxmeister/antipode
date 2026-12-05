---
title: 'Owner controls: pause, resume, cancel and Task targeting'
type: 'feature'
created: '2026-12-05'
status: 'ready-for-dev'
route: 'dispatch'
review_loop_iteration: 0
context:
  - '{project-root}/docs/planning-artifacts/architecture/architecture-antipod-2026-11-05/ARCHITECTURE-SPINE.md'
  - '{project-root}/docs/planning-artifacts/ux-designs/ux-antipod-2026-11-05/EXPERIENCE.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** `/pause`, `/resume` and `/cancel` are in the command menu but have no handler, so the Owner cannot pause, resume or cancel a Task or a Project from Telegram (CAP-14). Nothing resolves which Task a command means (CAP-28 targeting).

**Approach:** Add the three command handlers over one Task resolver: reply target, then `#id`/`12` argument, then the single matching Task, then one candidate button per Task. `/pause` and `/resume` with no Task and no reply act on the Project. Pausing edits the Task's live card to `⏸ Paused by you`; `/cancel` confirms in place. Messages about existing Tasks through Intake (amendment, cancel, Interpretation card) are a follow-up spec under this story.

## Boundaries & Constraints

**Always:**
- Resolution order (EXPERIENCE Task targeting): a reply to any bot message whose `telegram_messages.task_id` is a Task of this Project; else the first argument as a Task number (`12` or `#12`); else (only `/cancel`, since `/pause` and `/resume` then act on the Project) the Tasks matching the command — exactly one is used, several get `Which Task?` with one button each (`#12 Rest timer`, one per row, at most 8, newest first), none gets the empty reply.
  - Accepted states: `/pause` — `ACTIVE` minus `paused`; `/resume` — `paused`; `/cancel` — non-terminal numbered Tasks. Drafts (no number) never match; Discard handles them.
  - A candidate tap is a Coordinator command bound to that Task and the states the command accepts; a stale tap gets the existing `#${id} is ${state} now.` toast.
- `/pause` and `/resume` with no reply and no argument act on the Project instead of resolving a Task.
  - Project `/pause` sets `projects.paused_at` and applies `pause` to every Task of the Project in `ACTIVE` minus `paused`.
  - Project `/resume` clears `paused_at` and applies `resume` to the Tasks that Project pause paused, not to Tasks the Owner paused one by one before it.
- Task commands apply the existing generic events `pause`, `resume`, `cancel` (AD-3); a refused event replies `#${id} is ${state} now.`
- Pausing a Task in `in_review` edits the Review card to `⏸ Paused by you` without buttons; `resume` restores it (existing `restore`). Pausing a `stuck` Task keeps today's Stuck-card close.
- `/cancel` on a resolved Task replies `Cancel #${id}? The Branch is kept.` with `Cancel Task` · `Keep`; `Cancel Task` applies `cancel` and edits the message to `Cancelled`; `Keep` edits it to `Kept`, no buttons.
- Every reply is silent and answers the command message.

**Never:**
- No Intake run for a command or a candidate tap (AD-9).
- No new Task states or transitions; no change to the Stuck card's own buttons.
- No amendment, Interpretation card or Intake `cancel` handling (follow-up spec).

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Pause by reply | `/pause` replying to #12's Review card, `in_review` | #12 `paused`; card `⏸ Paused by you`; reply `⏸ #12 paused` | — |
| Pause by id | `/pause 12`, #12 `implementing` | Stage cancelled, `paused`; reply `⏸ #12 paused` | — |
| Resume single | `/resume 12`, #12 paused from `stuck` | new Stuck card; reply `▶️ #12 resumed` | — |
| Cancel | `/cancel 12` → `Cancel Task` | #12 `cancelled`, Branch kept, message `Cancelled` | — |
| Cancel single | `/cancel`, only #12 non-terminal | confirm message for #12 | — |
| Cancel candidates | `/cancel`, #12 and #14 non-terminal | `Which Task?` with `#14 …` / `#12 …`; tap → confirm message | — |
| Unknown id | `/pause 99` | reply `No #99 in ${Name}.` | — |
| Wrong state | `/resume 12`, #12 running | reply `#12 is being implemented now.` | — |
| Nothing matches | `/cancel`, no non-terminal Task | reply `Nothing to cancel.` | — |
| Project pause | `/pause` with no reply or argument; #12 implementing, #14 queued | `paused_at` set; #12 and #14 `paused`; reply `⏸ ${Name} paused` | already paused: same reply |
| Project resume | `/resume` with no reply or argument; #12, #14 paused by it, #9 paused before it | `paused_at` cleared; #12, #14 resumed, #9 stays paused; reply `▶️ ${Name} resumed` | — |

## Owner decisions (2026-12-05)

- **Scope.** Story 1-14 is split; this spec is the controls half, messages about existing Tasks follow (deferred-work).
- **Project pause** pauses every active Task too; Project resume resumes only the Tasks it paused.
- **Reply `resume` is dropped.** Only `/resume`, also as a reply to the Task's card (EXPERIENCE updated by correct-course).
- **Copy** as in the matrix and Always rules; the candidate prompt is `Which Task?`.

</frozen-after-approval>

## Code Map

- `src/adapters/telegram/poller.ts:270-300` -- command dispatch (`commands` map, `CommandInput` :45 with `replyTo` row, `args`); `stateToast` :18 for `#n is ${state} now.`
- `src/adapters/telegram/messenger.ts:25-36,182` -- `COMMAND_MENU` already lists the commands; `registerCommand`, `registerCallback`, `enqueue`; add a reply helper like `replyRegistration`.
- `src/app/daemon.ts:205-235` -- register handlers and callbacks next to `/register` and `stuckCallbacks`.
- New `src/app/controls.ts` -- resolver + three handlers + candidate/confirm callbacks (model: `src/app/stuck.ts:36-90`, `src/app/review.ts`).
- New `src/adapters/telegram/cards/controls.ts` -- reply, candidate and cancel-confirm templates; register as notices (`cards/index.ts:29`).
- `src/core/coordinator/coordinator.ts:279-290` -- add `pauseTask`, `resumeTask` beside `cancelTask`; add `pauseProject`/`resumeProject` writing `projects.paused_at` (store setter is new; column exists, `migrations/0002`).
- `src/core/coordinator/transitions.ts:282-287` -- on `pause` from `in_review` emit `reviewCard(task.id, 'paused', round)`; `src/adapters/telegram/cards/review.ts:172-185` add mode `paused` (`⏸ Paused by you`, no keyboard). Extend the table test.
- `src/core/coordinator/scheduler.ts:68,282` -- reads `paused_at` already.
- Store: `getTelegramMessage` (store.ts:398), `taskByNo`, `tasksInStates`.
- Tests: `test/helpers/daemon.ts` `bootFakeDaemon`, `test/helpers/telegram.ts` `textUpdate` (`replyTo`), `tapUpdate`; model `test/app/stuck.test.ts`.

## Tasks & Acceptance

**Execution:**
- [ ] `store.ts`, `ports/store.ts`, `coordinator.ts` -- Project pause setter, `pauseTask`/`resumeTask`/`pauseProject`/`resumeProject` -- AD-3, AD-11
- [ ] `transitions.ts`, `cards/review.ts` + table test -- Review card `paused` mode
- [ ] `src/app/controls.ts`, `cards/controls.ts`, `messenger.ts`, `daemon.ts` -- resolver, handlers, candidate and cancel-confirm callbacks
- [ ] `test/app/controls.test.ts` -- one test per matrix row over the fake Telegram

**Acceptance Criteria:**
- Given `pnpm build && pnpm typecheck && pnpm lint && pnpm test`, when run, then every command exits 0.

## Design Notes

- "Tasks that Project pause paused": those in `paused` whose latest `pause` stage_event is at or after `projects.paused_at`; no new column needed.
- A Task resumed by `/resume 12` while its Project is paused runs again: the explicit command wins over the Project hold for that Task.

## Verification

**Commands:**
- `pnpm build && pnpm typecheck && pnpm lint && pnpm test` -- expected: all exit 0

## Implementation Notes

## Spec Change Log

## Review Triage Log
