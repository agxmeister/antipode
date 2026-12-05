---
title: 'Owner controls: pause, resume, cancel and Task targeting'
type: 'feature'
created: '2026-12-05'
status: 'done'
baseline_commit: 'be1454411f78d5bf906d4bd3a66803d81c6db730'
route: 'dispatch'
review_loop_iteration: 1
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
- New `src/adapters/telegram/cards/controls.ts` -- reply, candidate and cancel-confirm templates. They are queued directly by a messenger helper (like the Registration reply), not as Coordinator `notify` notices; their outbox kinds must not end in `_card`.
- `src/core/domain/events.ts:110-111` -- `pause` and `resume` gain an optional `by: 'project'` (strictObject), written only by `pauseProject`/`resumeProject`; stored in `stage_events.payload`.
- `src/core/coordinator/coordinator.ts:279-290` -- add `pauseTask`, `resumeTask` beside `cancelTask`; add `pauseProject`/`resumeProject` writing `projects.paused_at` (store setter is new; column exists, `migrations/0002`).
- `src/core/coordinator/transitions.ts:282-287` -- on `pause` from `in_review` emit `reviewCard(task.id, 'paused', round)`; on `cancel` from `in_review`, or from `paused` with `resume_state = in_review`, emit `reviewCard(task.id, 'cancelled', round)`. `src/adapters/telegram/cards/review.ts:172-185` add modes `paused` (`⏸ Paused by you`, no keyboard) and `cancelled` (`Cancelled · branch kept`, no keyboard; EXPERIENCE State Patterns). Extend the table test.
- `src/core/coordinator/scheduler.ts:68,282` -- reads `paused_at` already; the Project-pause gate skips a queued Task the Owner resumed individually (Design Notes).
- Store: `getTelegramMessage` (store.ts:398), `taskByNo`, `tasksInStates`.
- Tests: `test/helpers/daemon.ts` `bootFakeDaemon`, `test/helpers/telegram.ts` `textUpdate` (`replyTo`), `tapUpdate`; model `test/app/stuck.test.ts`.

## Tasks & Acceptance

**Execution:**
- [x] `events.ts`, `store.ts`, `ports/store.ts`, `coordinator.ts`, `scheduler.ts` -- `by: 'project'` on `pause`/`resume`, Project pause setter, `pauseTask`/`resumeTask`/`pauseProject`/`resumeProject`, explicit-resume gate -- AD-3, AD-11
- [x] `transitions.ts`, `cards/review.ts` + table test -- Review card `paused` and `cancelled` modes
- [x] `src/app/controls.ts`, `cards/controls.ts`, `messenger.ts`, `daemon.ts` -- resolver, handlers, candidate and cancel-confirm callbacks (`Keep` bound to the `/cancel` states too)
- [x] `test/app/controls.test.ts` -- one test per matrix row over the fake Telegram, plus: `/pause foo` (unknown, `paused_at` stays null); 9 cancellable Tasks show 8 candidates newest first; pausing a `stuck` Task closes the Stuck card; a Task paused individually after a Project pause stays paused on Project `/resume`; cancelling a Task in review (and one paused from review) edits its Review card to `Cancelled · branch kept`
- [x] `test/app/daemon.test.ts` (or a sibling) -- `/pause` and `/cancel 1` → `Cancel Task` through `bootFakeDaemon`, proving the daemon wiring
- [x] `test/core/coordinator/scheduler.test.ts` -- a queued Task whose last individual `resume` predates `paused_at` is held; one resumed individually after it starts

**Acceptance Criteria:**
- Given `pnpm build && pnpm typecheck && pnpm lint && pnpm test`, when run, then every command exits 0.

## Design Notes

- "Tasks that Project pause paused": those in `paused` whose latest applied `pause` stage_event payload has `by: 'project'`. `pauseProject` writes `{type: 'pause', by: 'project'}`; `/pause 12` writes a plain `pause`. A Task paused one by one, before or after the Project pause, therefore stays paused on Project `/resume`. No timestamp comparison, no new column.
- A Task resumed by `/resume 12` while its Project is paused runs again: the explicit command wins over the Project hold for that Task. The scheduler's Project-pause gate skips a queued Task whose latest applied `resume` is individual (no `by`) and at or after `projects.paused_at`.

## Verification

**Commands:**
- `pnpm build && pnpm typecheck && pnpm lint && pnpm test` -- expected: all exit 0

## Implementation Notes


## Spec Change Log

- **Iteration 1 (review loopback, 2026-12-05).**
  - Triggering findings: (1) Project `/resume` resumed a Task the Owner paused one by one after the Project pause, because the Design Note identified "paused by Project pause" by `latest pause ≥ paused_at`, contradicting the Owner decision "Project resume resumes only the Tasks it paused"; (2) `/cancel` on a Task in review left its Review card with live buttons (or `⏸ Paused by you`), against EXPERIENCE State Patterns `Cancelled · branch kept`, buttons removed.
  - Amended: Design Notes (marker `by: 'project'` on `pause`/`resume` events instead of timestamp comparison; explicit-resume gate keyed on an individual `resume`), Code Map (`events.ts`; Review card `cancelled` mode; replies queued directly, not notices), Tasks (extra tests: daemon wiring, `/pause foo`, 8-candidate limit, stuck pause, scheduler timestamp, Keep states).
  - Known-bad state avoided: timestamp-only attribution of pauses (wrong Task resumed; same-millisecond ties); a cancelled Task's Review card still offering `Accept`; tests that never exercise the daemon wiring.
  - KEEP (worked well in iteration 0; preserve):
    - `src/app/controls.ts` shape: `resolveTarget(store, project, replyTo, args)` returning `task | unknown | none`; `ACCEPTED_STATES` per command; `accepts()` requires `task_no !== null`; a non-numeric argument replies `No #foo in ${Name}.`; refused events re-read the Task for `stateToast`.
    - `src/adapters/telegram/cards/controls.ts` with `CONTROL_COPY`, kinds `control_reply`, `task_candidates`, `cancel_confirm`; callbacks `pick_cancel`, `control_cancel`, `control_keep`; candidate label `#12 Rest timer` clipped; one place owns "newest first, at most 8".
    - `TelegramMessenger.replyControl(chatId, render)` enqueueing outbox rows with their `callbacks` rows in one transaction, then waking the sender.
    - A candidate tap edits the `Which Task?` message in place into the cancel confirmation; `Cancel Task` toasts `Cancelled.` and edits to `Cancelled`; stale taps get `stateToast` and lose their buttons.
    - `pauseProject`/`resumeProject` inside one `#enqueue` + `store.transaction` using `#applyNow`, `#onEffectsCommitted` once; an already paused Project keeps its first `paused_at`; `setProjectPaused(projectId, at | null)` on the Store port.
    - Review card `paused` mode with `PAUSED_LINE = '⏸ Paused by you'`; `resume` uses existing `restore`.
    - `test/app/controls.test.ts` harness (real store, Coordinator, EffectExecutor, TelegramMessenger over fake Telegram, stubbed stage effects) and its one-test-per-matrix-row layout.

## Review Triage Log

Iteration 0 (reviewers: blind-hunter, edge-case-hunter, verification-gap).

| # | Finding | Verdict | Route | Evidence |
|---|---------|---------|-------|----------|
| 1 | Project `/resume` resumes a Task paused one by one after the Project pause (`coordinator.ts` resumeProject `pause ≥ paused_at`) | medium | bad_spec | A Task queued after the Project pause and `/pause 15`'d has a pause newer than `paused_at`; resumeProject resumes it, contradicting the frozen Owner decision. Root cause: Design Note rule. |
| 2 | Same-millisecond tie between an individual pause and Project pause | low | bad_spec (folded into 1) | Same root cause (timestamp attribution); fixed by the `by: 'project'` marker. |
| 3 | Cancelling a Task in review leaves the Review card live / at `⏸ Paused by you` | medium | bad_spec | `enter('cancelled')` only closes the draft card; EXPERIENCE State Patterns requires `Cancelled · branch kept`, buttons removed; `/cancel` now reaches `in_review`. |
| 4 | No test exercises the daemon wiring of the controls | medium | bad_spec (folded into Tasks) | `controls.test.ts` registers Controls itself; deleting `daemon.ts:236-238` keeps the suite green. |
| 5 | `/pause foo` → unknown is untested | low | bad_spec (folded into Tasks) | Resolver test has no non-numeric case; a regression would pause the Project. |
| 6 | 8-candidate limit untested | low | bad_spec (folded into Tasks) | No test with more than 2 candidates. |
| 7 | Scheduler explicit-resume timestamp comparison untested | low | bad_spec (folded into Tasks) | `held` is paused, `fresh` has no resume; the gate's comparison is never reached. |
| 8 | `Keep` has no state binding; tapped after cancel it reads `Kept` | low | bad_spec (folded into Code Map/Tasks) | `CONTROL_KEEP` lacks `states`; trivial to bind. |
| 9 | A reply to a non-Task bot message falls through to the Project form | low | reject | Rare (reply to Registration or a Project reply); acting on the Project there is a plausible reading; cross-Project replies are unreachable since messages are per chat. |
| 10 | `/resume` on an unpaused Project still replies `▶️ ${Name} resumed` | low | reject | Mirrors the frozen "already paused: same reply" for `/pause`. |
| 11 | Pausing an `integrating` Task leaves `[Undo]` on the Accepted card | low | reject | Frozen Always limits the paused edit to `in_review`; a stale Undo tap gets the state toast. |
| 12 | `/resume 15` cannot release a queued Task held by Project pause | false | reject | `/resume` accepts only `paused` per the frozen Always rule. |
| 13 | Project resume re-sends a Stuck card per stuck Task | false | reject | Spine AD-3: `resume` back into `stuck` sends a new card. |
| 14 | Handler replay after crash may duplicate or change the reply | low | reject | Same as the Registration reply; replay needs a crash mid-handler. |
| 15 | Stale (offline) commands applied without notice | low | reject | Other commands behave the same; no spec rule for stale commands. |
| 16 | Bare `#` argument replies `No # in Training.` | low | reject | Cosmetic, rare. |
| 17 | Empty-string title gives `#12 ` label | low | reject | Titles are null or non-empty in practice. |
| 18 | Tap on an inaccessible message does nothing | low | reject | Telegram sends `message` for bot messages in the bound chat. |
| 19 | Leftover sibling candidate callbacks stay valid after a pick | low | reject | Needs an old client render; the in-place edit removes them. |
| 20 | Candidates sorted and sliced twice | low | reject | Cosmetic; KEEP asks one place to own it. |
| 21 | No-Intake assertion is weak | low | reject | No Intake path is reachable from the handlers (AD-9); the test checks stage events. |
| 22 | Spec `in-review` vs sprint `in-progress` | false | reject | Workflow sets the sprint status at present time. |
| 23 | `cancel_confirm` rows carry `task_id`, so replies to them target the Task | low | reject | Targeting that Task is the expected reading. |

Iteration 1 (reviewers: blind-hunter, edge-case-hunter, verification-gap).

| # | Finding | Verdict | Route | Evidence |
|---|---------|---------|-------|----------|
| 1 | Cancel from `accept_pending`, `integrating`, `release_failed` (or paused from them) leaves the Review card with `[Undo]` or release buttons | medium | patch | `enter('cancelled')` edits the card only from `in_review`; EXPERIENCE State Patterns: cancelled card loses its buttons. Extend the condition. |
| 2 | Project pause/resume wake-up (`#onEffectsCommitted`) and its effects untested | medium | patch | Controls harness drains by hand; no test has a running Stage or a carded Task under Project pause. |
| 3 | Refused-event branches (`#refused`, `Cancel Task` refused) untested | low | patch | Real Coordinator never refuses after the pre-check in tests; add a stub-coordinator case. |
| 4 | Project pause/resume scoping to one Project untested | low | patch | Dropping the `project_id` filter keeps the suite green. |
| 5 | Project pause/resume on `in_review` and `stuck` Tasks untested | low | patch | Matrix tests use only `implementing` and `queued`. |
| 6 | `amended` out of a paused Review leaves `⏸ Paused by you` | low | defer | `amended` is applied only by the Intake follow-up spec; handle there. |
| 7 | `/cancel` accepts `merged`, `integrating`, `release_failed` with "The Branch is kept." copy | low | reject | Frozen Always: `/cancel` takes non-terminal numbered Tasks; spine AD-3 `cancel` from every non-terminal state. Surfaced to the Owner. |
| 8 | Unknown-Task copy `No #99 in ${Name}.` vs EXPERIENCE `No Task #${id} in Training.` | low | reject | Code follows the frozen matrix; doc conflict surfaced to the Owner (correct-course). |
| 9 | Reply to a non-Task bot message falls through to the Project form | low | reject | carried — iteration 0 row 9. |
| 10 | `/resume` on an unpaused Project still replies resumed | low | reject | carried — iteration 0 row 10. |
| 11 | `/resume 12` cannot release a queued Task held by Project pause | false | reject | carried — iteration 0 row 12. |
| 12 | Tap with no chatId/messageId gives no feedback | low | reject | carried — iteration 0 row 18. |
| 13 | `##12` or bare `#` label | low | reject | carried — iteration 0 row 16. |
| 14 | Keep then Cancel Task: sibling callback stays valid after Keep | low | reject | Needs a tap from a render older than the in-place edit; rare. |
| 15 | Reply plus a different number acts on the reply target | false | reject | EXPERIENCE Task targeting order: reply first. |
| 16 | Second Project `/pause` re-pauses individually resumed Tasks | false | reject | Frozen Always: Project pause applies `pause` to every Task in `ACTIVE` minus `paused`. |
| 17 | Project resume enters `resume_state` directly, bypassing concurrency | false | reject | Spine AD-3: `resume → resume_state`; same as individual resume. |
| 18 | Scheduler gate parses stage_events per queued Task; same-ms tie | low | reject | Single-Owner scale; handlers are serialized, so an individual resume cannot share the Project pause's millisecond. |
| 19 | `pauseProject`/`resumeProject` duplication, unused counts | low | reject | Cosmetic. |
| 20 | Daemon wiring test uses `bootDaemon`, not `bootFakeDaemon` | low | reject | It boots the real wiring with the fake Telegram; that is what the Task asked to prove. |

