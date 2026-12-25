---
title: 'Kill guard reads absolute process start times (ps lstart)'
type: 'bugfix'
created: '2026-12-25'
status: 'done'
route: 'oneshot'
review_loop_iteration: 0
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** `readProcessTable` (`src/adapters/host/runner.ts`) derives a process's start as `now − etime`, with `now` taken (default parameter) before `ps` runs, so every start is early by that `ps` call's latency. Under load `ps -p` was measured at up to 2998 ms, so the start recorded by `writePidFile` and the one read by `killSteps`/`killStages` drift past `START_TOLERANCE_S` (2 s); the AD-18 boot guard then calls a live step group "pid reused" and leaves it running. This is the deferred-work entry about `killLeased` returning 0 and the daemon boot test's child surviving under `pnpm verify`.

**Approach:** Read the absolute start time with `ps -o pid=,pgid=,lstart=` under `TZ=UTC LC_ALL=C` and parse it as UTC, so `ps` latency no longer enters the value; drop `parseElapsed` and its test. The pid-file format (`<pid> <start epoch seconds>`), `stepGroupMismatch` and `START_TOLERANCE_S` stay as they are.

</frozen-after-approval>

## Implementation Notes

- Cause confirmed before the fix: with timing logged in `readProcessTable` during a full `pnpm test` under CPU load, `ps -p` (the `writePidFile` read) reached 2998 ms (p50 124 ms); `ps -A` peaked at 210 ms. Replayed deterministically with a `ps` wrapper on `PATH` that sleeps 3 s on `-p`: the old code skipped 3/3 live groups as `pid reused` (recorded start 3–4 s early), the new code killed 3/3. The daemon boot test goes through the same `writePidFile` → `killSteps` pair, so it shares the cause.
- `src/adapters/host/runner.ts`: `readProcessTable` reads `pid=,pgid=,lstart=` with `TZ=UTC LC_ALL=C` and drops its `nowMs` parameter; `parseElapsed` is replaced by `parseStarted`, an explicit field parser (month table + `Date.UTC`, day may be space-padded), keeping spec 1-6's "no engine date parsing". `lstart` prints `Fri Dec 25 19:15:49 2026` on macOS and procps.
- `test/adapters/host/runner.test.ts`: `parseStarted` cases; `readProcessTable` start within the window around the spawn; a slow-`ps` test (fake `ps` on `PATH`, 3 s delay on `-p`, records `$TZ`) asserting `killSteps` still kills and `ps` saw `TZ=UTC`. It fails against the old `runner.ts`.
- Pid files written before this change carry `now − etime` starts; a group recorded by a slow `ps` before the upgrade may be spared once at the first boot after it. Accepted.
- `pnpm verify` green (61 files, 2631 tests).

## Review Triage Log

- Regression test passes on the old code — medium, true (no slow `ps` in it); patched: slow-`ps` test added, verified failing on the old code.
- New absolute-start test can flake (≤1 s from a timestamp taken before `spawn`) — low, true; patched: window `[floor(before) − 1, ceil(after)]`.
- Deferred entry not closed, spec still in progress — false as a defect: finalize step, done here.
- No evidence the cause was confirmed — low, true for the spec text; patched: evidence recorded above.
- Skip reason not shown in assertions — low; the new test passes the captured log as the assertion message; the older `killLeased` test left as is (rarely hit, guarded by the new test).
- `Date.parse` on a non-standard string, against spec 1-6 — medium, true; patched: explicit parser.
- `TZ=UTC` override not pinned by a test — medium, true (a UTC host hides it); patched: fake `ps` records `$TZ`.
- Older pid files not addressed — low, true; recorded above, no code change.
- Clock-step deferred entry (Linux) — false: unaffected, procps `lstart` is still boot time plus ticks, as before.
- Text mismatches — low, true; patched the `START_TOLERANCE_S` comment, the notes and the `child.pid!` use.
