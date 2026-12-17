---
title: 'A Stage launches only on a Branch that exists and, for the Implementer, holds the contract'
type: 'bugfix'
created: '2026-12-17'
status: 'done'
route: 'oneshot'
review_loop_iteration: 0
context:
  - '{project-root}/docs/implementation-artifacts/spec-1-8-intake-drafts-from-text-and-the-inbox.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** A failed `prepare_branch` or `commit_contract` effect is only marked `failed` (`EffectExecutor.#runOne`), and the queued `start_stage` still runs. The Implementer then works without the `.antipod/tasks/<n>.yaml` projection. If the worktree is missing, every retry fails with `the working directory … does not exist`, because nothing recreates it. The Owner sees `⏳ Queued` and nothing after it (spec 1-8 review #8, deferred).

**Approach:**
- Before every non-Intake agent Stage launch, the Stage runner makes sure the Task's Branch and worktree exist. This uses the same idempotent `prepare_branch` work, which reattaches an existing Branch.
- Before an Implementer launch on a `feature` Task, the runner also commits the latest contract version. This uses the idempotent `commit_contract` work, which commits nothing when the Branch already holds that version.
- A throw from either is a launch failure: `stage_failed` with reason `launch` and the error as its one-line `detail`. AD-4 retries then run the git work again. When the retries run out, the Task goes `stuck`, and the Stuck card shows the detail (spec 1-11 failure feedback), so the Owner sees why.
- The `commit_contract` and `prepare_branch` effects stay as they are (AD-21, spec 1-8). The launch check is a gate in front of the Stage, not a replacement for them.
- The detail names the failed step: `Branch setup failed: <error>` or `contract commit failed: <error>`.
- The deferred-work entry is marked resolved.

</frozen-after-approval>

## Implementation Notes

- **Stages.** A new optional `StagesOptions.prepareWorkspace(task, stage, cwd)` hook runs in `#prepare` for every role except Intake, before the working-directory check. A throw takes the existing `#fail(…, LAUNCH, error)` path, so the Stage gets no new failure code and the detail comes from `oneLineDetail`.
- **Intake.** `Intake.prepareWorkspace` holds the choice. For the Implementer of a `feature` Task it runs `commitContract`, which prepares the Branch itself. For any other Stage it runs `prepareBranch`, but only when `cwd` is missing. It wraps errors as `contract commit failed: …` / `Branch setup failed: …`. `daemon.ts` wires the hook to it. I moved the choice there from the daemon so it can be tested directly.
- **Why skip on an existing `cwd`.** Launches already trusted an existing directory, so the skip keeps that behaviour and saves a git call per launch. The daemon tests also stand a plain directory in for a worktree. A stray directory that is not a git worktree is not repaired here (review, rejected).
- **Every Implementer launch re-checks the contract**, retries included. `commitInWorktree` commits only paths that changed, so a Branch that holds the version gets no new commit (tested).
- **Tests.** In `intake.test.ts`:
  - The gate end to end: a failed commit names its step and the next call commits. The retry is idempotent. A missing worktree comes back on its Branch. A broken clone reads `Branch setup failed: git …`.
  - A commit that keeps failing fails three launches with the detail, never runs `claude`, and the Stuck notice carries the detail.

  In `stages.test.ts`: a throwing hook fails the launch with its message as detail, gets the Task, Stage and `cwd`, and never runs `claude`.

## Review Triage Log

Pass 1 (blind-hunter).

- medium, patched: the first e2e test passed without the gate, because the `commit_contract` effect already recreates the worktree. It was replaced by direct gate tests.
- medium, patched: the recovery path (a failed commit, then a later launch that commits) had no test.
- medium, patched: there was no `stages.test.ts` test of a throwing hook (failure `launch`, the detail, no `claude` run, the hook's arguments).
- medium, patched: the `Branch setup failed` path and the missing-worktree rebuild were untested.
- low, patched: the error text now uses `intake.ts`'s `errorText`. The doc comment now says every Implementer launch re-checks the contract.
- low, patched: the Implementation Notes now describe the built hook (`cwd` argument, the choice made in `Intake.prepareWorkspace`).
- false: "a feature Task with no contract row launches silently". `approved` requires the contract rows (spec 1-8), so a numbered feature Task always has a contract. A null `task_no` fails `#cwd`.
- low, rejected: the existing-`cwd` skip trusts a stray non-worktree directory. This is the same as before the change, and fixing it would change every daemon test's stand-in worktree.
- low, rejected: the bare `'implementer'` literal. `stages.ts`, `loop.ts` and the cards use the same literal, and there is no role constant to reuse.
- low, rejected: `contract_committed` with `commit: null` on every Implementer launch, and no log line for a rebuilt worktree. Log noise only.
- low, rejected: the git command line inside the detail. Clipped to 200 characters it still keeps the first stderr line for normal paths.
- low, rejected: the test helper hardcodes `worktrees/training/<n>`, as the existing AC 2 test does.
- done at finalize: the deferred-work entry is marked resolved.
