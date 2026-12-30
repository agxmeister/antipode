---
title: 'Retro A6: double and stale taps answer truthfully, one Stage at a time per worktree'
type: 'bugfix'
created: '2026-12-30'
status: 'done'
route: 'oneshot'
review_loop_iteration: 0
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** Two taps in a row on `Request changes` send two Correction prompts (R7). A dead button on the current Review card answers "replaced by a newer one" and points at itself (R11). A stale tap on one `/cancel` candidate removes the others (R12). A Stage that was paused or cancelled may still be exiting, or still rebasing, when its replacement starts in the same worktree (R9, R10), and boot doesn't kill one that outlived the daemon.

**Approach:**
- `Request changes` asks once per showing of the buttons; a second tap is answered without text.
- On the current Review card a dead button gets the answer EXPERIENCE gives every other card: `#n is ${state} now.`, and the card is shown again as it should read. "Replaced" stays for a card that really was.
- A stale candidate tap redraws `Which Task?` with the Tasks that can still be cancelled.
- A Stage's work in a worktree starts only after every stopped Stage of that Task has exited; the effect queue does not wait. Boot kills every recorded Stage process group, whatever the row's status.

</frozen-after-approval>

## Implementation Notes
- `WorktreeGate` is an executor guard, asked before the usage-window gate, like it leaving the effect `pending`. A first version deferred the work inside the handler, which marked effects `done` before they ran and skipped the usage gate; the review found it.
- `commit_contract` is held too, and nothing of a Task overtakes what is already held.
- `Coordinator.requestChanges` replaces `refreshCard` for `Request changes`: the round's newest card edit, `parked` redraws aside, says whether the prompt is already out. If the prompt itself could not be delivered, a text reply to the card still starts the Correction.
- The current Review card is sent its newest render again rather than stripped, because that render may hold a working `Undo`.
- `Which Task?` is redrawn from the rows, so a Task that became cancellable since is listed too. A message that already shows another candidate's confirmation is left alone.
- Boot reads every `data/stages/*/pid`, and a pid file is removed once its group is killed, gone or not ours.
- Known limit: a `git` started by Integration has no recorded pid, so one that outlives a crashed daemon is not killed (deferred-work.md).

## Review Triage Log

| Layer | Finding | Verdict | Route | Evidence |
|---|---|---|---|---|
| blind | A deferred `commit_contract` is lost on a crash | low | patch | every Implementer launch commits a missing contract, so nothing was lost; the row now stays pending anyway |
| blind | Deferred launches bypass the usage gate | medium | patch | the gate is now a guard in front of it; tested |
| blind | `asked` leaves a dead button when delivery failed | low | reject | needs exhausted retries on both messages, which already gives a loud notice; a text reply works |
| blind | R9 has no end-to-end test | medium | patch | added in `loop.test.ts` |
| blind | Deferred-failure path untested, row contradicts the log | medium | patch | the path is gone |
| blind | Stage pid files stay after a boot kill | low | patch | removed in `killRecorded` |
| blind | Git work that outlived the daemon | medium | defer | real; no pid is recorded for git |
| blind | `redrawMessage` is outside the try/catch | medium | patch | one try around both |
| blind | `redrawMessage` contract misworded | low | patch | reworded |
| blind | Waiting is invisible, no upper bound | low | reject | bounded by SIGKILL at 40 s plus the 5 s stream close; the log has `worktree_busy` |
| blind | Notes, status and comments unfinished | low | patch | set at Finalize |

## Verification

- typecheck, lint, build, all tests and the `dist/` smoke run: exit 0.
