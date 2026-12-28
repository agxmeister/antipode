---
title: 'Retro A13: +2 means two runs, restarts are free, /status says why'
type: 'bugfix'
created: '2026-12-28'
status: 'done'
route: 'oneshot'
review_loop_iteration: 0
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** The build differs from the documents as decided in Sprint Change Proposal 2026-12-28. `Raise budget +2` gives three Implementer runs. Each daemon restart uses a Stage retry, so three restarts during a usage hold can end a Task as Stuck although `claude` never ran. `/status` shows neither the lap nor why a Task waits. The Recipe failure notice claims `using defaults`, which is untrue for an inbox scan.

**Approach:**
- The run that `budget_raised` starts counts against the budget (AD-3).
- `stage_failed(restart)` relaunches the Stage with the same attempt number and never exhausts retries (AD-4, AD-18, CAP-11).
- `/status` adds ` (lap n/budget)` from `implementing` to `verifying`, and the waiting reason in the words of EXPERIENCE State Patterns (CAP-15, AD-11).
- The Recipe notice reads `Recipe unreadable at ${sha7}`.

</frozen-after-approval>

## Implementation Notes

- A graceful stop applies no event and leaves live Stages to boot recovery, so the one rule in `transitions.ts` covers both stops and crashes.
- `RESTART` moved from `recovery.ts` to `core/domain/stage.ts` as `STAGE_RESTART`, because `transitions.ts` now reads it too.
- A Task waiting on dependencies reads `queued · after #n` in `/status` only; its state words stay `waiting on dependencies` elsewhere. Once every dependency is merged, and before the next tick, it reads plain `queued`.
- A Task held by the usage window shows the reason after its state words in any state, including `integrating` and `draft`.
- The lap is `budget_used/budget_limit`, as on `/peek`, so a Task amended back to a fresh budget reads `lap 0/5` until its next counted run.
- `/log` captions the transcript of an interrupted Stage `Implementer · attempt 1 · restart`, since its relaunch has the same attempt number.
- Accepted risk (Sprint Change Proposal 2026-12-28, section 3): a Stage that crashes the daemon every time relaunches without limit; the trace is `stage_restarted` in the log and the repeated Stage lines in `/log`.
- `+2` adds two units to the budget. A Task Stuck with units left keeps them too, so it gets those runs and two more.

## Review Triage Log

| Layer | Finding | Verdict | Route | Evidence |
|---|---|---|---|---|
| blind | `+2` allows more than two runs when Stuck with budget left | low | defer | real against the words "exactly two"; AD-3 adds `n` to the limit, and a limit of `used + 2` would lower a budget stuck at 2/5 to 4. Behavior is right, SPEC and EXPERIENCE wording is not; documents change only through correct-course |
| blind | `waiting on 2 open Reviews` after the gate opened | low | reject | lasts until the next tick, one second |
| blind | Other reasons are shown as stored; the comment promises more | low | patch | the lag is the same one second; comment corrected |
| blind | An unnumbered blocker vanishes from the line | false | reject | `depends_on` holds Task numbers (`contract.ts`), so every dependency is numbered |
| blind | A relaunched brief no longer hints at an interrupted run | low | reject | AD-4 relaunches with the same brief, and ordinary retries never explained the worktree either |
| blind | `/log` transcripts get identical captions | medium | patch | caused by this change; the interrupted one now ends ` · restart` |
| blind | Unlimited restarts have no Owner-visible signal | low | patch | the policy is the Owner's; the accepted risk is now in the notes |
| blind | Ten restarts under a usage hold untested | medium | patch | a stated success criterion; `daemon.test.ts` now does it, with one wait notice |
| blind | Two `RESTART` constants with different meanings | low | patch | the Stage one is now `STAGE_RESTART` |
| blind | Lap states, `lap 0/5` and a held draft untested | low | patch | covered in `cards.test.ts` |
| blind | Tracking and spec metadata incomplete | false | reject | set at Finalize; the one-shot template has no acceptance section |
| blind | `recover` comment unwrapped and inexact | low | patch | rewritten |

## Verification

- typecheck, lint, build, all tests and the `dist/` smoke run: exit 0.
