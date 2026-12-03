---
title: 'Integration and Release'
type: 'feature'
created: '2026-12-03'
status: 'done'
baseline_commit: '77be191c01e32b686da0d0cfad6fcf70daf16c92'
route: 'dispatch'
review_loop_iteration: 0
context:
  - '{project-root}/docs/planning-artifacts/architecture/architecture-antipod-2026-11-05/ARCHITECTURE-SPINE.md'
  - '{project-root}/docs/planning-artifacts/ux-designs/ux-antipod-2026-11-05/EXPERIENCE.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** After Accept and the 10 s Undo, a feature Task enters `integrating` and stops there. No handler exists for `integrate` or `run_release`, git cannot rebase, fast-forward or push `main`, and the Owner never sees `Released`, `Merged` or `Release failed` (CAP-29, CAP-30; AD-13).

**Approach:** `integrating` becomes a Stage state with role `validator`. Its effect does the whole integration: rebase the worktree on `origin/main`, run the Recipe `test` step, and run the Validator in Code mode. A pass fast-forwards `main` through the bare clone and pushes it (`merged`). Entering `merged` runs the Recipe `release` step and reports the outcome on the Review card and in a silent reply. A failure sends a loud notice with `Retry release` · `Leave it`.

## Boundaries & Constraints

**Always:**
- Integration (effect `integrate {stage_id, task_id, attempt}`, like `run_test_step`):
  - Fetch first. When `origin/main` is already an ancestor of the Branch, skip the rebase.
  - A rebase conflict runs `git rebase --abort`, which leaves the Branch as it was. Then it applies `rebase_or_revalidation_failed {stage_id, reason: 'conflict', detail: <conflicted paths>}`.
  - A clean rebase force-pushes the Branch, then runs `test`. A test failure is `rebase_or_revalidation_failed {reason: 'test', detail: <log tail>}`.
  - The Validator runs in Code mode. `blocking` is `rebase_or_revalidation_failed {reason: 'validator', detail: <findings>}`. `pass` and `nonblocking` fast-forward and push `main`, then apply `merged`.
  - A fast-forward refused because `main` moved is `stage_failed(main_moved)`. A retry repeats the whole integration and costs no budget unit.
  - Crashes, timeouts and `capability_busy` follow the normal Stage retry and `stuck` policy.
- `rebase_or_revalidation_failed` costs one budget unit (already in `COUNTING_CAUSES`). The next Implementer brief carries `Integration after Accept failed (<reason>): <detail>`. For a conflict, the brief also tells the Implementer to run `git rebase origin/main`, resolve each stop, and finish with `git rebase --continue`.
- The next Review card of that Task gets the line `Re-review: rebase needed changes after your Accept.` under the title. This happens when a `rebase_or_revalidation_failed` was applied since the previous Review.
- Release (effect `run_release`):
  - With no `release` step, apply `no_release_step`.
  - Otherwise run it through `Steps.run({taskId, step: 'release'})`. This is the only path that hands `PROD_` secrets to a step. Exit 0 is `release_done {label?}`. Anything else is `release_failed {reason}`, where `reason` is one line of at most 200 characters (`exit <code>: <last log line>`, `timeout` or `capability_busy`).
  - Recovery never runs the release twice. A pending `run_release` whose task already has a release `step_runs` row since entering `merged` re-applies that row's outcome. A row marked `failed(restart)` becomes `release_failed {reason: 'interrupted by restart'}`.
- Owner copy (EXPERIENCE.md):
  - On `released`, the Review card's state line becomes `📦 Released <label>` (`📦 Released` with no label). A silent reply to the card reads `📦 Released as <label>.` (`📦 Released.`).
  - On `no_release_step`, both read `✅ Merged · no release step`.
  - On `release_failed`, the loud `release_failed` notice reads `❌ #n merged · release failed: <reason>. Main not rolled back.` with `Retry release` · `Leave it`. These callbacks are bound to state `release_failed`.
- `released` removes the Task worktree. The Branch is kept.
- History stays linear: `main` never gets a merge commit from Antipode.
- The Implementer's shipped permissions allow exactly `git rebase origin/main`, `--continue`, `--abort` and `--skip`. Interactive and `--onto` rebases are not allowed.
- Every Stage runs with `GIT_EDITOR=true`.
- A stale tap follows the existing `#n is ${state} now.` rule.

**Never:**
- Never roll back or force-push `main`. Write `main` only by fast-forward here (AD-5).
- No bootstrap changes: `undo_expired [bootstrap] → released` stays as built (1-13).
- No worktree removal on `cancelled`, no cost line (1-16).
- Never edit committed migrations or other stories' frozen blocks.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Clean merge | Accept, 10 s, rebase clean, test and Validator pass | `merged`, then `released`; remote `main` = Branch head; card `📦 Released …` plus silent reply | — |
| No release step | Recipe without `release` | `released`; card and reply `✅ Merged · no release step` | — |
| Conflict | `main` changed the same lines | `implementing`, `budget_used + 1`, brief has the conflict line; the next card has the `Re-review:` line | — |
| Revalidation fails | test exit 1 after rebase | as Conflict, reason `test` | — |
| Main moved | another Task merged after this rebase | `stage_failed(main_moved)`, integration retried, no budget unit | — |
| Release fails | release exit 2 | `release_failed`, loud notice with buttons; `main` unchanged | — |
| Retry release | tap `Retry release` | `merged`, release runs again | — |
| Leave it | tap `Leave it` | `released` | — |
| Restart mid-release | daemon killed during release | `release_failed: interrupted by restart`; release not rerun | — |
| Dependent | #13 depends on #12 | #13 starts once #12 is `merged` (existing gate) | — |

## Owner decisions (2026-12-03)

- **Release label.** `<label>` is the first non-empty line of `$ANTIPOD_OUT/release.txt` when the `release` step writes it, trimmed and clipped to 100 characters. When the file is absent or empty there is no label.
- **Release failure copy.**
  - On `release_failed`, the Review card's state line is `❌ Merged · release failed`.
  - `Retry release` edits the notice to `⏳ Retrying release` and removes its buttons. The outcome then follows as on a first run.
  - `Leave it` edits the notice to `Left unreleased` and the Review card to `✅ Merged · not released`. No silent reply is sent.
- **Scope.** One spec. The Owner kept it whole over the 1600-token target.

</frozen-after-approval>

## Code Map

- `src/core/coordinator/transitions.ts:109` `STAGE_ROLES` -- add `integrating: 'validator'`. `enter` (:191) emits `integrate` with the Stage id, as for `testing`. Remove the `integrating` branch at :239. `rebase_or_revalidation_failed` becomes a Stage-result arrow (stale check). Entering `released` from `merged`/`release_failed` emits `review_card` edits plus `notify released`/`release_failed`, and a `remove_worktree` effect. Update the table test (`test/core/coordinator/transitions.test.ts:538,593`).
- `src/core/domain/events.ts:74-84` -- payloads: `rebase_or_revalidation_failed {stage_id, reason, detail, usage?}`, `release_done {label?}`, `release_failed {reason}`. `src/core/domain/effects.ts:17` -- `integrate` gains `stage_id` and `attempt`. Add `remove_worktree {task_id}`.
- `src/core/ports/repo.ts`, `src/adapters/git/repo.ts` -- add `isAncestor`, `rebaseWorktree(name, taskNo) → {ok} | {conflicts: string[]}` (on conflict: collect the paths, then `rebase --abort`), and `fastForwardMain(name, branch) → 'ok' | 'moved'` (pushes `main` from the bare clone, no force). `removeTaskWorktree` (:287) already exists.
- `roles/implementer/permissions.json` -- allow `Bash(git rebase origin/main)`, `Bash(git rebase --continue)`, `Bash(git rebase --abort)` and `Bash(git rebase --skip)`. `src/adapters/claude-cli/runner.ts:184` or the env built in `src/app/stages.ts` -- set `GIT_EDITOR=true`. Update the permission-file tests if any pin the list.
- `src/app/integration.ts` (new) -- the `integrate` handler, modelled on `src/app/test-step.ts` (`TestStep`, :68; reuse `logTail` :36 and `Steps.run`). Launches the Validator through `Stages` (add a public launch for an existing `starting` row). Also the `run_release` and `remove_worktree` handlers. Register them in `src/app/daemon.ts:166-181`.
- `src/app/stages.ts:107` `eventForOutput` -- in `integrating`: `blocking` maps to `rebase_or_revalidation_failed`, and `pass`/`nonblocking` go to an integration hook (fast-forward, then `merged`). The brief for `integrating` uses Code mode (:810). `renderLoopBrief` (:703) and `src/core/domain/loop.ts:111` `lastLapOf` carry the integration failure line.
- `src/adapters/telegram/cards/review.ts:70` `reviewCardText` -- the `Re-review:` line. `renderReviewCard` (:145) gains the modes `released`, `merged`, `release_failed`, `left`.
- `src/adapters/telegram/cards/release.ts` (new) -- `released` (silent reply to the latest card, via `latestCardOutbox`) and `release_failed` (loud, with buttons). Register both in `messenger.ts:142`.
- `src/app/release.ts` (new) -- `Retry release` and `Leave it` callbacks, following `src/app/stuck.ts`. Add `retryRelease`/`leaveIt` to `coordinator.ts:268-297`. Wire them in `daemon.ts:225`.
- `src/core/coordinator/recovery.ts:35-69` -- the release replay rule (or put it in the `run_release` handler by checking `step_runs`).
- `test/helpers/git.ts:31` `createTempRemote` -- make `main` pushable (`receive.denyCurrentBranch updateInstead`, or a bare remote).

## Tasks & Acceptance

**Execution:**
- [x] `events.ts`, `effects.ts`, `transitions.ts`, `coordinator.ts` + table test -- Stage-state `integrating`, payloads, release arrows, card and notice effects -- AD-3, AD-13
- [x] `ports/repo.ts`, `adapters/git/repo.ts` + git adapter tests -- ancestor, rebase/conflict, fast-forward, `main_moved` -- AD-5
- [x] `roles/implementer/permissions.json`, Stage env -- narrow rebase permissions, `GIT_EDITOR=true` -- AD-15
- [x] `src/app/integration.ts`, `stages.ts`, `loop.ts`, `daemon.ts` -- integrate, release and worktree handlers, the Validator hook, the brief line -- AD-13, AD-7
- [x] `cards/review.ts`, `cards/release.ts`, `messenger.ts`, `src/app/release.ts` -- copy, buttons, the `Re-review:` line -- AD-10
- [x] `test/**` -- one test per matrix row. Extend `test/app/loop.test.ts:672` past `integrating`.

**Acceptance Criteria:**
- Given the 1-11 scripted loop with a pushable temp remote, when the Owner Accepts and 10 s pass, then remote `main` equals the Branch head, the Task is `released`, the worktree is gone, and the transformer records the card edit and one silent reply.
- Given `pnpm build && pnpm typecheck && pnpm lint && pnpm test`, when run, then every command exits 0.

## Design Notes

- Decided: `integrating` runs a real Stage row (role `validator`). The test step and the rebase run inside its effect, so restart, retries, `stuck` and pause/resume work as they do elsewhere, and no new state or diagram arrow is needed. The Stuck reason reads `validator Stage failed n times; last failure: main_moved` and similar.
- Decided (Owner, 2026-12-03): conflicts are resolved by rebase, so history stays linear. After `--abort` the Implementer rebases the Branch itself under narrow permissions. On the next Integration `origin/main` is an ancestor, so the rebase is skipped and the fast-forward keeps `main` linear. Antipode's Branch push is already a force push, so the rewritten Branch goes up unchanged.

## Verification

**Commands:**
- `pnpm build && pnpm typecheck && pnpm lint && pnpm test` -- expected: all exit 0

## Implementation Notes

- `merged` is now a Stage-result event (`stage_id`, `usage`), like `rebase_or_revalidation_failed`; both end the `integrating` Stage row `succeeded`.
- The `integrating` row stays `starting` through fetch, rebase, push and `test`; `Integration` then launches the Validator through the existing public `Stages.startStage` on that row. The launch guard (usage window) also gates `integrate`, and boot recovery retires a dead attempt's pending `integrate` like `start_stage`/`run_test_step`.
- The `main_moved` check runs in the Validator output hook (`validatorHook`, role `validator`, only reached in `integrating`): `fastForwardMain` fetches, refuses when `origin/main` is not an ancestor of the Branch, then pushes `<branch>:main` without `+`. A push error other than a moved `main` is `stage_failed(merge)`.
- `run_release` runs the step in the background (as `run_test_step` does), so its effect is `done` before the step ends. The replay rule therefore lives in the handler: a `release` step run with an id newer than the latest applied entry into `merged` (ULIDs are minted in order) is replayed by its outcome; `failed(restart)` and `failed(aborted)` become `interrupted by restart`. At boot, after the executor hook is attached, `Integration.resumeReleases()` calls the handler for every `merged` Task without a pending `run_release`.
- `Steps.run` refuses `release` when a Stage asks for it (`the release step runs only after merge`), so only the Coordinator's path hands it `PROD_` secrets.
- Toasts for the notice buttons, not fixed by EXPERIENCE: `Retrying release.` and `Left unreleased.`.
- New `Store.stepRunsOfTask(taskId, step)`; no migration.
- Dependent row of the matrix: covered by the existing scheduler gate tests (`MERGED_STATES`), no new test.

## Spec Change Log

## Review Triage Log

| # | Source | Finding | Verdict | Evidence | Route |
|---|--------|---------|---------|----------|-------|
| 1 | edge, blind | A dirty worktree cannot rebase: `rebaseWorktree` throws, the Stage fails `launch` until `stuck` | medium | With no rebase in progress the error is rethrown and `#integrate` maps it to `stage_failed(launch)`; the Implementer may leave tracked edits uncommitted | patch (`--autostash`) |
| 2 | edge, blind | A failing fetch after a successful push to `main` reports `stage_failed(merge)`; the catch-path fetch hides the push error | low | `repo.ts` `fastForwardMain`: the trailing `fetch` is unguarded; the catch re-fetch can throw first; a direct correction | patch |
| 3 | edge, blind, verification-gap | A thrown release or rejected outcome is only logged; the Task stays `merged` with no notice | medium | `Integration.release` `.catch` logs `release_result_failed` only; AGENTS.md requires an outbox notice | patch |
| 4 | blind | An empty log tail gives a blank `(test): ` brief line | low | `logTail` returns `''` on a read error; a one-line fallback | patch |
| 5 | verification-gap | `releaseLabel` clipping is untested | medium | No test references `releaseLabel`/`RELEASE_LABEL_MAX`; an overlong label would fail the event schema | patch |
| 6 | verification-gap, blind | Replay of a finished (exit 0) release after a crash is untested | medium | The only restart test uses a `failed(restart)` run | patch |
| 7 | verification-gap | Release `timeout`/`capability_busy` mappings are untested | low | Deleting either branch fails no test; the reason shown to the Owner would change | patch |
| 8 | verification-gap, blind | Pause/cancel during `integrating` (`Integration.cancel`) is untested | medium | No loop test pauses a Task in `integrating` | patch |
| 9 | verification-gap | The usage gate on `integrate` is untested | medium | `scheduler.test.ts` guards `start_stage` only | patch |
| 10 | verification-gap | The fast-forward push-error branches (`merge`, moved after the check) are untested | low | Needs a pre-receive hook on the temp remote; only the failure reason differs | defer |
| 11 | verification-gap | A Task already in `integrating` from before this change has no Stage and no pending effect | maybe-false | The old `integrate {task_id}` had no handler; settle by checking for a Task in `integrating` on the Owner's instance | defer |
| 12 | blind | Nothing detects "already merged" before re-running a failed integration | low | Needs a crash or #2 between push and `merged`; the re-run skips the rebase and its fast-forward is a no-op; the fix adds a branch | reject |
| 13 | blind | The tested commit may differ from the merged one | false | The Validator Role has no worktree `Edit` or `git commit` permission; nothing else writes the Branch between test and push | reject |
| 14 | edge | A cancel between the push to `main` and `merged` leaves code on `main` for a cancelled Task | low | A millisecond window after the Validator returns; `main` is never rolled back by design | reject |
| 15 | blind | A graceful stop aborts a running release, reported `interrupted by restart` | low | The Owner gets the loud notice with `Retry release`; the spec names this outcome; waiting would block shutdown up to the step timeout | reject |
| 16 | blind | `#releaseSinceMerged` compares ULIDs across tables | low | Misorders only if the wall clock steps back across a restart; the fix needs a new link column | reject |
| 17 | blind | `rebase_or_revalidation_failed.detail` has no max | low | `logTail` is already bounded; conflict paths and findings are short in practice | reject |
| 18 | blind | The `⏳ Retrying release` notice is not edited after the retry ends | false | Matches the Owner's 2026-12-03 decision: the outcome follows as on a first run | reject |
| 19 | blind | `stages.stop()` runs before `integration.stop()` | false | A stopped `Stages.startStage` skips and leaves the row `starting`; boot recovery relaunches it | reject |
| 20 | edge, blind | `releases_resumed` overcounts; a `running` previous run returns silently | low | Log metric only; boot `recoverSteps` fails running runs before `resumeReleases`, and an in-process run is in `#releases` | reject |
| 21 | blind | `renderReleaseFailed` scans the chat's whole outbox | low | One query per Release-failed edit; the same scan exists elsewhere | reject |
| 22 | blind | No store test for `stepRunsOfTask` | low | Exercised by the restart loop tests; a one-line query | reject |
