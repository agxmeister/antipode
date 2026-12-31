---
title: 'Sprint Change Proposal: when the usage-window wait notice is sent (retro A5)'
date: '2026-12-30'
trigger_story: 'epic 1 retrospective, action item A5 (R6, R13)'
scope: 'minor'
status: 'approved'
approved: '2026-12-31'
mode: 'batch'
---

# Sprint Change Proposal: when the usage-window wait notice is sent (retro A5)

## 1. Issue Summary

SPEC CAP-17 and EXPERIENCE say the wait notice is sent once per pause. Spine AD-3 says once per `(task_id, resets_at)`, and the code follows AD-3. The two differ in practice:

- **R6:** a hold that ends and starts again with the same `resets_at` (an unreadable poll in between is enough) sends `#12 resumed` and then nothing, while the Task waits for hours.
- **R13:** the estimator's `resets_at` moves during one hold, and each move sends the notice again.

**Owner decision, 2026-12-30.** One wait notice per pause. If the Task is still held at the announced time and the new reset is more than an hour later, one more notice gives the new time.

## 2. Impact Analysis

| Artifact | Change |
|---|---|
| ARCHITECTURE-SPINE.md | AD-3, the usage-window rule |
| SPEC.md | CAP-17 success line |
| EXPERIENCE.md | State Patterns, `Paused for usage window` |
| DESIGN.md | Cost reply: `—` when no window is current (R15) |
| PRD, glossary.md, config-defaults.md, stories.yaml | none |

Epics keep their scope and order. No migration, no config key, no new message copy. The one-hour limit is a constant, listed for A9 with the others.

## 3. Recommended Approach

**Direct Adjustment**, built in `spec-retro-a5-usage-window.md`. Risk: low. A reset that moves by an hour or less leaves the announced time slightly wrong.

## 4. Detailed Change Proposals

### 4.1 ARCHITECTURE-SPINE.md, AD-3

OLD: `` The "waiting for usage window" notice is sent once per `(task_id, resets_at)`. ``

NEW: `` The "waiting for usage window" notice is sent once per pause of a Task, which ends with its `resumed` notice or with an Owner `pause`. It is sent again within a pause only when the Task is still held at the announced time and the new `resets_at` is more than an hour after it. ``

### 4.2 SPEC.md, CAP-17

OLD: `` once per pause and a silent `Resumed` after, never a failure; ``

NEW: `` once per pause (again only when the Task is still held at that time and the new one is more than an hour later) and a silent `Resumed` after, never a failure; ``

### 4.3 EXPERIENCE.md, State Patterns, `Paused for usage window`

OLD: `` A silent `Resumed` notice follows. ``

NEW: `` Sent again only when the Task is still held at the announced time and the new one is more than an hour later. A silent `Resumed` notice follows. ``

### 4.4 DESIGN.md, Cost reply

OLD: `` **This window** (`${share}% used · resets ~${time}`) ``

NEW: `` **This window** (`${share}% used · resets ~${time}`, or `—` when there is no reading or its window has already reset) ``

## 5. Implementation Handoff

Minor scope: Dev, in retro item A5. Done when the four sentences are in place and `scheduler.test.ts` covers a re-hold with the same `resets_at`, a drifting `resets_at`, and a reset that moves more than an hour.
