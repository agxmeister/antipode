---
title: 'Retro A5: usage-window notices tell the truth, every Validator launch is gated'
type: 'bugfix'
created: '2026-12-30'
status: 'done'
route: 'oneshot'
review_loop_iteration: 0
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** The usage-window notices mislead (epic 1 retro R5, R6, R13): `resumed` never comes when the hold ends while the daemon is down, a second hold with the same reset time is silent, and a drifting estimate repeats the notice. The Integration Validator launches without asking the usage gate (R8). `/cost` shows a window whose reset time has passed (R15).

**Approach:**
- One wait notice per pause of a Task (Owner decision 2026-12-30, Sprint Change Proposal 2026-12-30). A pause ends with its `resumed` notice, or with an Owner `pause`. Within a pause it is sent again only when the Task is still held at the announced time and the new reset is more than an hour after it.
- Any live launch the gate lets through answers an open wait with `resumed`.
- After its rebase and test, the `integrating` Stage launches its Validator through a gated `start_stage` effect.
- `/cost` shows `—` for **This window** once the newest sample's reset has passed.

</frozen-after-approval>

## Implementation Notes
- A wait notice is keyed `after:<effect_id of the wait before it>`, so two callers that saw the same state queue one. A `resumed` notice carries the key of the wait it answers. Rows written before this change (key = `resets_at`) read the same way.
- Only an Owner `pause` ends a pause early: `/resume` answers with its own `▶️ #12 resumed`. If the window is still full then, the Task is told again. An amendment leaves the Task held or relaunches it, so the same pause goes on.
- `Coordinator.launchCurrentStage` inserts the Validator's `start_stage` effect on the existing `integrating` row. A restart during that hold runs `integrate` again: the rebase is skipped, the test runs once more.
- The periodic safety drain that spec A1 tied to R13 is still not needed: no path was found that misses the commit hook.
- The spine, SPEC, EXPERIENCE and DESIGN sentences are in Sprint Change Proposal 2026-12-30, waiting for the Owner's approval of the wording.

## Review Triage Log

| Layer | Finding | Verdict | Route | Evidence |
|---|---|---|---|---|
| blind | A long hold after the test validates a stale base and uses a retry | medium | defer | real: `main_moved` follows the retry count; needs `integrate` to be asked again after a hold |
| blind | An amendment of a queued Task repeats the notice | medium | patch | `amended` no longer ends a pause; tested |
| blind | A flapping reading sends resumed/waiting pairs | low | reject | follows the Owner's rule (a new hold after `resumed` is told); an unreadable poll falls back to the estimate, so it needs a store without calibration |
| blind | `resumed` while another gate holds the Task | low | defer | real, and older than this change |
| blind | The gate leaves `waiting_reason` on a launch it lets through | medium | patch | cleared in `launchGuard`; tested |
| blind | The code follows a rule the spine does not state yet | low | reject | known; the proposal waits for approval |
| blind | The proposal omits `/cost` and the second effect | low | patch | DESIGN edit added; AD-3 already gates every Stage launch, so AD-13 needs nothing |
| blind | R8 has no Integration test | medium | patch | added in `integration.test.ts` |
| blind | `launchCurrentStage` returning false is silent | low | patch | logged as `integration_skipped` |
| blind | R5 tested without a restart; amendment untested | medium | patch | `daemon.test.ts` restarts into an open window; amendment tested |
| blind | `/cost` clock wiring untested | low | patch | added in `read-commands.test.ts` |
| blind | One hour is a hard-coded limit | low | reject | A9 decides all such constants; named in the proposal |
| blind | Event history read on every tick of a hold | low | reject | one Task's events, once a second; the same tick already does it for paused Projects |
| blind | Bookkeeping incomplete | false | reject | set at Finalize |

## Verification

- typecheck, lint, build, all tests and the `dist/` smoke run: exit 0.
