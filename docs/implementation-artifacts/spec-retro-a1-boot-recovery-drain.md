---
title: 'Retro A1: effects committed during the boot-recovery drain still run'
type: 'bugfix'
created: '2026-12-26'
status: 'done'
route: 'oneshot'
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** Epic 1 retro finding R1 (`docs/implementation-artifacts/epic-1-retro-2026-12-26.md`, action A1). `recover()` drains the effects queue before `bootDaemon` attaches the Coordinator's commit hook, so an effect committed *during* that drain is never run. Examples: a relaunch that fails and commits `start_stage` attempt n+1, `no_release_step` effects, or the usage wait notice from `launchGuard`. Nothing drains on a timer, so the Task waits silently in `implementing` with a `starting` Stage and no process, until some unrelated commit happens.

**Approach:** Attach the commit hook once `recover()` has settled the orphaned launches, then drain again before boot continues. That runs everything committed during recovery's drain, and every later commit notifies as usual. Add a daemon test where a relaunch fails during recovery.

</frozen-after-approval>

## Implementation Notes

- Reproduced first: a bootstrap Task whose launch was held by a full window is restarted with the window open. Recovery fails attempt 1 `restart`. Attempt 2 fails to launch (the Project has no `main` to branch from) and commits attempt 3 inside recovery's drain, where it stayed `pending` (`test/app/daemon.test.ts`, "retro A1").
- The hook stays detached *during* `recover()`. Attaching it earlier would let a `stage_failed` commit start a drain that launches another live Stage's `start_stage` before recovery retires it, which is the reason the existing comment gives.
- No periodic safety drain, although the retro suggests one. Every Coordinator commit with effects already calls the hook (every `#onEffectsCommitted()` call site in `coordinator.ts`), so recovery was the only path that missed it, and this change closes it at the source. A drain on the 1 s daemon tick would also ask `launchGuard` again every second about each held launch. With the drifting estimator `resets_at` (R13, A5), that sends a new wait notice each time. Revisit with A5 or A7 if another path that misses the hook turns up.
- Files: `src/app/daemon.ts` (a second awaited drain right after the hook is attached), `src/core/coordinator/recovery.ts` (docstring: the caller must attach the hook and drain again), `test/app/daemon.test.ts`.

## Review Triage Log

Blind Hunter, one pass:
- The test does not check the final Task state or the Owner notice. **medium**, patched: it now asserts `cancelled(onboarding_blocked)` and a `done` `onboarding_blocked` notify.
- `vi.waitFor` hides whether boot itself drained. **medium**, patched: it now asserts there are no pending effects right after `bootDaemon` resolves.
- `recover()` doesn't say its caller must drain again. **medium**, patched in the docstring. Moving the drain into core would need the hook-attach in core too. Not done: the daemon owns that wiring.
- No test for a wait notice committed inside recovery's drain. **low**, rejected: it is the same mechanism (any effect committed while the hook is detached), and the generic drain covers it. A held bootstrap Task with no `task_no` sends no notice, so a test needs a numbered feature Task setup.
- The boot log has no count for the second drain. **low**, rejected: the effect rows already show it, and this would add log fields for little gain.
- The second drain asks `launchGuard` again once per boot. **low**, rejected: `#lastPollMono` is set during recovery's drain, so the reading and the `resets_at` key match, and `notifyOnce` dedupes the notice. It is once per boot, not once per second.
- The spec named only 5 hook call sites. **low**, patched: it now refers to the call sites by name.
- Tracking lags, and the dropped periodic drain is recorded only here. **low**, patched: the spec is `done`, and the sprint-status A1 item is closed with a note.
- The test relies on an incidental launch failure. **false**: a Project with no `main` fails `prepare_branch` deterministically ("p has no main to branch from"), and the new final-state asserts would catch a change in that failure.
