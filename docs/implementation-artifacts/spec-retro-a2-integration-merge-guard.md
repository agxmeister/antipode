---
title: 'Retro A2: the integration Validator never pushes main for a stale Stage, and a Branch already on main is merged'
type: 'bugfix'
created: '2026-12-26'
status: 'done'
route: 'oneshot'
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** Epic 1 retro finding R2 (`docs/implementation-artifacts/epic-1-retro-2026-12-26.md`, action A2). The integration `validatorHook` checks only `task.state`. So after a pause cancelled its Stage, or after a push timeout the remote accepted, it can push `main`, and the `merged` event is then ignored as stale. The Task waits in `paused` (or retries) with its code on `main`. After `/resume`, a re-validation can send it back to `implementing` or let it be cancelled, which AD-3 forbids.

**Approach:** The hook pushes only for its Task's current, live Stage. A push that errors while the remote `main` already holds the Branch head counts as done. An `integrate` whose Branch head is already in `origin/main` (after a pause, a crash or a push timeout) applies `merged` at once, with no rebase, test or Validator.

</frozen-after-approval>

## Implementation Notes

- "Branch head already in `origin/main`" can only mean the Branch was merged. Every Task Branch carries its own `antipod: contract v<n>` commit (`Intake.commitContract`), and that commit reaches `main` only through this fast-forward. Bootstrap Tasks never integrate.
- `merged` from a `starting` Stage is valid: `isLiveStage` covers `starting`, and `integrating.merged` is `stageDone('merged')`.
- Files:
  - `src/app/integration.ts`: the hook re-reads the Task and Stage and logs `integration_validator_stale` when it declines, and `#integrate` checks for an already-merged Branch after the fetch.
  - `src/adapters/git/repo.ts`: `fastForwardMain` returns `ok`, and logs `push_failed_but_landed`, when after the re-fetch the Branch is an ancestor of `origin/main`.
  - Tests: `test/adapters/git/repo.test.ts`, `test/app/loop.test.ts`, `test/app/integration.test.ts`.
- Left out: a pause that lands *while* the push is in flight still leaves the Task `paused` with its code on `main` until `/resume`, which then merges it. In that window a `/cancel` of the paused Task is accepted. Closing it needs the Coordinator to know about `main`, which it cannot (AD-1). Recorded in `deferred-work.md`.

## Review Triage Log

Blind Hunter, one pass:
- The deferred-work entry the spec promised was missing. **medium**, patched: entry added.
- A stale-Stage decline is logged as `stage_output_unhandled` and applies `stage_failed(unhandled_output)`. **low**, patched in part: the hook now logs `integration_validator_stale` with the state, the current Stage and the Stage status. The `stage_failed` that follows is ignored as stale by the Coordinator, since it names a Stage that is not current or not live, and changing Stages' unhandled path is out of scope.
- A push that failed but landed leaves no trace. **low**, patched: `fastForwardMain` logs `push_failed_but_landed` at warn level with the error.
- No test of a timed-out push that landed. **low**, rejected: it is the same `catch` branch as the tested hook refusal, and the check after the re-fetch ignores the error's kind. Faking a timeout that landed needs a slow remote.
- The loop test doesn't prove that no test step ran. **false**: `h.specs` records the test-step launches, and the test asserts it stays at 2. A rebase is skipped because the Branch-on-main check returns before it.
- No crash-path test. **low**, rejected: a restart's retry reaches the same `#integrate` check that the pause→resume test covers.
- The hook guard is tested only with fakes. **low**, rejected: a loop-level race needs the output delivered after a pause commit and before the abort, which the fakes can't time deterministically. The unit test pins the decision.
- The unit test misses the gone-Task case and the `starting` case. **low**, patched the gone-Task case. `starting` is accepted by `isLiveStage`, which has its own tests.
- The hook comment named the wrong window. **low**, patched: it now names the real window (Stage already ended before the abort) and the open one (a pause during the push).
- The bookkeeping was unfinished. **low**, patched: the spec is `done`, and the sprint-status A2 item is closed.
