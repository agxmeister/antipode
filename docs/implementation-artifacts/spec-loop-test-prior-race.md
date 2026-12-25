---
title: 'loop.test.ts round 2 prior: wait for the Validator launch, not the state'
type: 'bugfix'
created: '2026-12-25'
status: 'done'
route: 'oneshot'
review_loop_iteration: 0
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** `test/app/loop.test.ts` "round 2 prior: ANTIPOD_PRIOR holds the round-1 files and index …" fails under `pnpm verify` load with `readdirSync(prior)` empty (deferred from `spec-1-17-not-drafted-buttons.md`).

**Approach:** The test reads `ANTIPOD_PRIOR` once the Task is `verifying`, but the Validator Stage's launch then rebuilds the folder (`buildPrior`: `rm`, `mkdir`, copy, index). Wait until the Validator's `claude` run has started, after the rebuild, before reading it. Test-only; launch already awaits the rebuild, so a Stage never sees a partial folder.

</frozen-after-approval>

## Implementation Notes

- Cause: `evidence_produced` moves the Task to `verifying`; the scheduler launches the Evidence verifier a little later, and that launch rebuilds `ANTIPOD_PRIOR` (`buildPrior`, `src/app/evidence.ts`: `rm`, empty `mkdir`, copies, `index.json`). A read right after the state change usually precedes the rebuild; under `pnpm verify` load it lands in the empty window.
- Reproduced: with a 1.5 s delay injected after `mkdir` in `buildPrior` and a 300 ms delay before the read, the old test fails with the logged error (`expected [] to deeply equal [ …(3) ]`); the fixed test passes. Both injections reverted.
- Fix (`test/app/loop.test.ts`): after `verifying`, wait until the newest fake `claude` call's `ANTIPOD_STAGE_ID` is the Task's `current_stage_id` (the verifier's run started, so its rebuild is done), then read. The test gets an explicit 60 s timeout for its three sequential waits.
- Runs: `pnpm test test/app/loop.test.ts` 36/36; on the final fix, the forced-timing check passes and `pnpm verify` exited 0 in 2 of 3 runs. The other run failed two unrelated leased-step kill tests (`host/runner.test.ts`, `daemon.test.ts`), deferred. This test passed in all 6 verify runs after the fix (before: it failed 2 of 3).

## Review Triage Log

| # | Finding | Verdict | Evidence | Route |
|---|---------|---------|----------|-------|
| 1 | three 20 s waits under a 20 s test limit may time out under load | low | `vitest.config.ts` `testTimeout: 20_000`; the test sets none | patch (60 s) |
| 2 | `toHaveLength(8)` is a magic number, never checks it is the verifier | low | count-based; a reorder would reopen the race silently | patch (wait on `ANTIPOD_STAGE_ID` = `current_stage_id`) |
| 3 | the read now sees the verifier's copy, not the Producer's | false | both are built from the same round-1 rows (`priorRows`, unchanged `review_round`); the Producer brief's listing and path are still checked | reject |
| 4 | root cause asserted, not shown | false | reproduced by injected delays (notes) | reject |
| 5 | notes empty, status in-progress | false | filled at finalize | reject |
| 6 | deferred entry not closed | low | `deferred-work.md` | patch (resolved line) |
| 7 | nothing tests that launch awaits the rebuild | low | `stages.ts:384` awaits `buildPrior` before launch; a test would need a launch-time fake listing | reject |
| 8 | spec name has no story key | low | freeform bug fix, not a story | reject |
| 9 | comment omits the empty `mkdir` window | low | the empty folder is the observed failure | patch |

