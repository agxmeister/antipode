---
title: 'Stage runner ends its whole process group; boot recovery kills an orphaned claude'
type: 'bugfix'
created: '2026-12-21'
status: 'in-progress'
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
