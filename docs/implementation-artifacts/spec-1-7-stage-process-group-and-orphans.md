---
title: 'Stage runner ends its whole process group; boot recovery kills an orphaned claude'
type: 'bugfix'
created: '2026-12-21'
status: 'done'
baseline_commit: 'b8e8c437e76b4e8299c237ceef3692159034a739'
route: 'dispatch'
review_loop_iteration: 0
context:
  - '{project-root}/docs/planning-artifacts/architecture/architecture-antipod-2026-11-05/ARCHITECTURE-SPINE.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** `ClaudeCliRunner` stops a Stage with SIGINT then SIGTERM and settles only on the child's `close`, so a group member that ignores SIGTERM or holds stdout keeps `run()`, and with it daemon shutdown, pending forever. And a Stage's pid is never recorded, so after a daemon crash AD-18 relaunches the Stage in the same worktree while the old `claude` may still be running there (two deferred items of spec 1-7).

**Approach:** Escalate to SIGKILL of the process group after a second grace, and settle on the leader's `exit`: SIGKILL whatever of the group outlived the leader, then wait a bounded time for stdio to close. Record `<pid> <start>` for every Stage at `data/stages/<stage_id>/pid` (the host-step format) and, at boot before `recover()`, SIGKILL the recorded group of every `starting`/`running` Stage with the same reused-pid guard host steps use.

## Boundaries & Constraints

**Always:** AD-4's order stays: SIGINT, SIGTERM after `killGraceMs` (30 s), then SIGKILL after a second grace (10 s default, an option tests shorten). The outcome of a stopped Stage stays as today (`timeout` / aborted `exit`, usage null when no result). A Stage is over when its leader exits, so any surviving group member is SIGKILLed then, on every exit, stopped or not. `run()` always settles: after the leader exits, stdio gets a bounded wait (a constant, an option for tests); then the streams are destroyed and the outcome decided from what was read. The pid file is written right after spawn and removed when `run()` settles. Boot kills only a group whose recorded start time still matches (`stepGroupMismatch`); a file without a start time is never killed. Stage kill runs after `recoverSteps` and before `recover()`.

**Never:** No import from `adapters/host` into `adapters/claude-cli` (AD-1): the runner gets the pid recording as an injected option that `app/` wires to the host adapter's functions. No `ps` or pid-identity code in `claude-cli`. No schema migration, no change to `AgentRunner`'s port in `src/core/ports/`, no change to `/log` (it lists `data/stages/<id>.jsonl`, not the directory). No change to SPEC or spine.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Normal end | claude prints a result and exits 0 | outcome as today; pid file gone; no live group member left | N/A |
| Ignores SIGTERM | timeout; claude ignores SIGINT and SIGTERM | SIGKILL after the second grace; `failed(timeout)`, usage null | N/A |
| Child holds stdout | claude exits, a background child keeps stdout open and ignores SIGTERM | child SIGKILLed on leader exit; `run()` settles with the leader's outcome | stdio still open after the bounded wait: streams destroyed, settle anyway |
| Daemon crash mid-Stage | `stages` row `running`, its pid file names a live group with matching start | group SIGKILLed before `recover()` relaunches; logged | N/A |
| Pid reused / gone | recorded group gone, or pid now another process | nothing killed; reused case logged, gone silent | `ps` failure: skip and log, never throw |

</frozen-after-approval>

## Code Map

- `src/adapters/claude-cli/runner.ts` -- `ClaudeCliRunner.#run`: `stop()` escalation (add SIGKILL timer), `close` handler (move settling to leader `exit` + bounded stdio wait), local `killGroup`. Add options `sigkillGraceMs`, `closeWaitMs` (or similar) and `pids?: { record(stageId, pid): void; clear(stageId): void }`.
- `src/adapters/host/runner.ts` -- reuse `writePidFile`, `killSteps`/`stepGroupMismatch`, `PID_FILE`. `killSteps(ids, dir)` already reads `<dir>/<id>/pid`, so `data/stages` works as `dir`; generalize its log event names (e.g. a `kind` label) only if needed, keeping host-step events unchanged.
- `src/app/daemon.ts` -- `new ClaudeCliRunner` (~l.189): wire `pids` to `writePidFile(join(stagesDir, id, PID_FILE), pid, logger)` / `rmSync`. Boot (~l.356–365): after `recoverSteps`, kill groups of `store.stagesInStatus(['starting','running'])` before `recover()`; include the count in the boot report fields alongside `host_steps_killed` if one exists.
- `src/app/stages.ts` -- `data/stages/<id>/role` is already materialized there (~l.389); no change expected.
- `test/fixtures/fake-claude/claude` -- add scenario flags: `ignoreSigterm`, and `holdStdout` (spawn a detached-in-group child that inherits stdout and ignores SIGTERM, then exit).
- `test/adapters/claude-cli/runner.test.ts` -- existing timeout/abort tests (~l.207–229) are the pattern.
- `test/adapters/host/runner.test.ts`, `test/app/` daemon boot tests -- pattern for pid-file and boot kill tests (`test/helpers/daemon.ts`).

## Tasks & Acceptance

**Execution:**
- [x] `test/fixtures/fake-claude/claude` -- add `ignoreSigterm` and `holdStdout` -- to exercise the two hang paths.
- [x] `src/adapters/claude-cli/runner.ts` -- SIGKILL escalation, settle on leader exit with bounded stdio wait, SIGKILL survivors on leader exit, injected pid recording -- closes deferred item "end the whole process group".
- [x] `src/adapters/host/runner.ts` -- only if needed: let the kill-by-pid-file function label Stage kills distinctly -- logs stay truthful.
- [x] `src/app/daemon.ts` -- wire pid recording; kill orphaned Stage groups at boot before `recover()` -- closes deferred item "record Stage pids".
- [x] `test/adapters/claude-cli/runner.test.ts` -- tests for the matrix rows Normal end, Ignores SIGTERM, Child holds stdout, plus pid record/clear calls.
- [x] `test/app/` (daemon boot test) -- a `running` Stage with a pid file of a live process group (a spawned `sleep` with its real start) is killed at boot before relaunch; a mismatched start is spared.
- [x] `docs/implementation-artifacts/deferred-work.md` -- add `resolved:` lines to the two 1-7 items.

**Acceptance Criteria:**
- Given daemon shutdown while a Stage's group ignores SIGINT and SIGTERM, when `stages.stop()` runs, then it resolves within SIGTERM grace + SIGKILL grace + close wait.
- Given `pnpm verify`, when run, then typecheck, lint (AD-1 layering), tests and the dist smoke pass.

## Design Notes

Settling on `exit` rather than `close` is what makes a stdout-holding grandchild harmless; the transcript and result parsing still consume everything that arrives before the streams close or are destroyed. Killing survivors after the leader's exit is safe from pid reuse: a process group id is not reused while any member lives.

## Verification

**Commands:**
- `pnpm verify` -- expected: all green.
- `pnpm test test/adapters/claude-cli/runner.test.ts` -- expected: new hang-path tests finish in seconds, not at the vitest timeout.

## Implementation Notes

- `killSteps` and the new `killStages` share one `killRecorded` in `src/adapters/host/runner.ts`; Stage kills log `stage_killed` / `stage_kill_skipped` with `stage_id`, host-step events unchanged. `writePidFile` still logs `step_start_time_unknown` for a Stage whose start cannot be read.
- `CLOSE_WAIT_MS` is 5 s (`closeWaitMs` option). The daemon passes no SIGKILL-grace override, so it is 10 s there; boot reports `stages_killed` next to `host_steps_killed`.
- A `pids.record` or `pids.clear` that throws is logged (`stage_pid_record_failed` / `stage_pid_clear_failed`) and never fails the Stage.
- The fake `claude` gained `ignoreSigterm` and `holdStdout: true | 'detached'`; `detached` puts the holder outside the group so the destroy-after-bounded-wait path is exercised.

## Spec Change Log

## Review Triage Log

| # | Source | Finding | Verdict | Evidence | Route |
|---|--------|---------|---------|----------|-------|
| 1 | blind, edge | Abort after leader exit (during close wait) re-runs `stop()`: SIGINT to a killed, possibly reused pgid, new grace timer, `stage_stopping` | medium | `onAbort` is removed and `stopping` set only in `cleanup()` at settle; `stop()` checks only `stopping` and `child.pid` | patch |
| 2 | blind | `observe()` reports a Stage up to `closeWaitMs` after its leader exited | low | `#live.delete` runs in `cleanup()` at settle; same one-line move as #1 | patch (with #1) |
| 3 | blind | Exit-time SIGKILL comment claims it reaches only the Stage's processes | low | Once the reaped leader leaves no member, the pgid is free; window tiny but the comment overstates | patch |
| 4 | blind | Boot test's reused start `start - 3600` reads as 'host restarted' on a host booted < 1 h ago | medium | `stepGroupMismatch` checks `start < init.start - 2` before 'pid reused'; CI containers fail the `why: 'pid reused'` assertion | patch |
| 5 | verification-gap | Daemon's `pids` wiring (path, `<pid> <start>`, clear) is never checked end to end | medium | Pre-verified: runner tests inject their own fakes, the boot test writes pid files by hand | patch |
| 6 | blind, verification-gap | Ordering check `restartedAt === -1 \|\| restartedAt > killedAt` pins little | low | Order is protected indirectly: a kill after `recover()` would find the Stage `failed` and `stages_killed: 1` / `stage_killed` would fail | reject |
| 7 | blind, edge | Boot does not wait for the SIGKILLed group to die before `recover()` relaunches | low | SIGKILL is delivered at once and the relaunch goes through effects later; a bounded poll adds complexity for a negligible window | reject |
| 8 | blind | A killed git may leave `.git/index.lock` in the reused worktree | maybe-false (medium) | Needs a Stage killed mid-git and a relaunch to settle | defer |
| 9 | blind, edge | Pid files of killed/skipped orphan Stages are never removed | low | Same as host steps (`killSteps` leaves them; only a finished step removes its file); boot filters by status, so stale files are inert | reject |
| 10 | blind, edge | `writePidFile` logs `step_start_time_unknown` for a Stage; `killGroup` failure logs `step_kill_failed` without `stage_id` | low | True, but rare (ps failure / kill error) and the fix threads labels through shared functions | reject |
| 11 | blind, edge | `pids.record` runs a sync `ps` in the spawn handler, blocking the loop | low | Same sync `writePidFile` host steps already use on every spawn; one `ps` per Stage launch | reject |
| 12 | blind | A pid that cannot be recorded leaves no Owner notice | false | Not an Owner-must-see failure: the Stage runs normally; the spec puts it in the log only | reject |
| 13 | blind, edge | AC "`stages.stop()` resolves within the bound" has no daemon-level test; post-run work in `entry.done` is unbounded | maybe-false (medium) | Runner settling is tested; the post-run part predates this change; a daemon test needs new boot options | defer |
| 14 | blind | Tests miss `clear` on failure paths and a throwing `clear` | low | "Ignores SIGTERM" asserts `cleared === 1`; a throwing `clear` is a log line | reject |
| 15 | blind | Fake holder may write `undefined` to `holder.pid`; `holdStdout: true` test leaks the holder on failure | false / low | `spawn` of `process.execPath` sets `pid` synchronously; the leak needs a failing test first | reject |
| 16 | edge | SIGKILLed leader that never emits `exit` (D-state) keeps `run()` pending | low | Needs uninterruptible sleep forever; fix adds a further timer branch | reject |
