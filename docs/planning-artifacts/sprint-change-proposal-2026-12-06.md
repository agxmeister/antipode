---
title: 'Sprint Change Proposal: no cancel after Integration starts; Task numbers from the first draft'
date: '2026-12-06'
trigger_story: '1-14-owner-messages-and-controls'
scope: 'minor'
status: 'approved'
approved: '2026-12-06'
mode: 'batch'
---

# Sprint Change Proposal: no cancel after Integration starts; Task numbers from the first draft

## 1. Issue Summary

**Trigger.** Building and reviewing the controls half of story 1-14 (2026-12-05/06) surfaced three questions the Owner settled on 2026-12-06.

1. **Cancel after Integration.** Spine AD-3 lets `cancel` run from every non-terminal state, and `/cancel` follows it. From `merged` the code is already on `main`: cancel only skips the release step and, since a `cancelled` dependency never counts as merged, sends dependent Tasks to Stuck though their dependency is on `main`. From `integrating` it can land after the push. From `release_failed`, `Leave it` already ends the release.
2. **Task numbers.** The Task number is assigned at approval, so a draft has no number: `/cancel 13` cannot name a draft, the Draft card has no `#`, and stale taps on drafts need a separate `This draft is … now.` toast. EXPERIENCE Flow 4 already reads "replies `/peek` to the #21 Draft card", so the UX doc half-assumes numbered drafts.
3. **Unknown-number copy.** Spec 1-14 used `No #99 in ${Name}.`; EXPERIENCE says `No Task #${id} in Training.`

**Owner decisions (2026-12-06).**
- `/cancel` (and `cancel` itself) work only before Integration: `integrating`, `merged` and `release_failed` refuse it with the usual `#${id} is ${state} now.`
- A Task gets its number when Intake first writes its draft. A first Intake run that fails (no Draft card) assigns none. A discarded or cancelled draft keeps its number, so numbers can skip.
- `/cancel` on a draft acts as `Discard` (`Discarded · undo within 1 min` with `Undo`).
- Unknown-number copy: `No Task #99 in Training.`

## 2. Impact Analysis

**Epic and story impact.** Epic 1 only. Story 1-14's controls spec is done; these changes land as a second controls spec under 1-14 (`spec-1-14b`), before the Intake messages follow-up, whose Intake `cancel` must use the same states. No other story changes; 1-15 `/status` and 1-17 Parking Lot promotion simply show numbered drafts.

**Artifact conflicts.**

| Artifact | Location | Change |
|---|---|---|
| PRD | FR (line 219) | cancel only until Integration starts |
| SPEC.md | CAP-14 (line 81) | same |
| ARCHITECTURE-SPINE.md | AD-3 generic events (line 105) | `cancel` not from `integrating`, `merged`, `release_failed` |
| ARCHITECTURE-SPINE.md | AD-5 Branch (line 178) | number at first draft; Branch and worktree still at approval |
| ARCHITECTURE-SPINE.md | ID rule (line 263) | number at first draft or bootstrap creation; gaps allowed |
| EXPERIENCE.md | Task targeting (line 53) | `/cancel` on a draft discards; refused from Integration on |
| EXPERIENCE.md | Draft card (line 114) | number from the first draft, replacing the `[ASSUMPTION]` |
| EXPERIENCE.md | Stale button (line 167) | drop the draft-only toast |
| EXPERIENCE.md | Flow 1 (lines 214-215) | Draft card title carries the number |
| DESIGN.md | `draft-card.titlePattern` (line 52) | `#${task-id} · ` prefix |

**Technical impact (for `spec-1-14b`).**
- Coordinator: assign `task_no` when Intake first writes a draft, not at approval; `cancel` refused (`ignored(invalid)`) from `integrating`, `merged`, `release_failed`.
- A forward-only migration numbers existing unnumbered drafts in non-terminal states (the Owner's real database may hold some).
- Draft card title; `stateToast` loses its draft branch; every `task_no === null` check that means "draft" is revisited.
- Controls: `ACCEPTED_STATES.cancel` drops the three states; drafts match `/cancel` (by number, reply, or as candidates) and take the Discard path; unknown copy `No Task #${id} in ${Name}.`; the `Cancelled · branch kept` Review card edit no longer needs `integrating`/`release_failed`.

## 3. Recommended Approach

Direct Adjustment: doc edits now, code in one new spec under story 1-14. Low to moderate risk: the numbering move touches the draft path and needs a migration; no new states or transitions.

## 4. Detailed Change Proposals

**PRD, line 219**

OLD: `At any time, the Owner can pause, resume, or cancel any Task, and can edit its contract through an Owner Message (FR-10).`
NEW: `At any time, the Owner can pause or resume any Task, cancel any Task until its Integration starts, and edit its contract through an Owner Message (FR-10).`

**SPEC.md, CAP-14 intent**

OLD: `The Owner can pause, resume or cancel any Task or Project at any time and edit any Task's contract.`
NEW: `The Owner can pause or resume any Task or Project at any time, cancel any Task until its Integration starts, and edit any Task's contract.`

**ARCHITECTURE-SPINE.md, AD-3 generic events**

OLD: `` `cancel → cancelled` from every non-terminal state (current Stage cancelled; Branch kept). ``
NEW: `` `cancel → cancelled` from every non-terminal state except `integrating`, `merged` and `release_failed` (current Stage cancelled; Branch kept); from those three it is `ignored(invalid)`: the code may already be on `main`, and `Leave it` ends a failed release. ``

**ARCHITECTURE-SPINE.md, AD-5**

OLD: `` On approval the Coordinator assigns `task_no` and creates the Branch and worktree; nothing is committed yet. ``
NEW: `` The Task already has its `task_no` from its first draft (ID rule); on approval the Coordinator creates the Branch and worktree; nothing is committed yet. ``

**ARCHITECTURE-SPINE.md, ID rule**

OLD: `The Owner-facing Task number is per-Project sequential, assigned by the Coordinator at approval or bootstrap creation, and is what every message shows (`#12`).`
NEW: `The Owner-facing Task number is per-Project sequential, assigned by the Coordinator when Intake first writes the Task's draft (a first run that fails assigns none) or at bootstrap creation, never reused (a discarded or cancelled draft keeps its number, so numbers can skip), and is what every message shows (`#12`).`

**EXPERIENCE.md, Task targeting** (new paragraph after item 3)

NEW: `` `/cancel` on a draft discards it, as `Discard` does (`Discarded · undo within 1 min`). From Integration on (`integrating`, merged, release failed) a Task can no longer be cancelled; `/cancel` answers `#${id} is ${state} now.` ``

**EXPERIENCE.md, Draft card**

OLD: `` `[ASSUMPTION]` The card carries no Task number until approval, when the number is assigned. ``
NEW: `The card carries the Task number from the first draft; a discarded draft keeps its number, so numbers can skip.`

**EXPERIENCE.md, Stale button**

OLD: `` `#${id} is ${state} now.` (`This draft is ${state} now.` before approval), ``
NEW: `` `#${id} is ${state} now.`, ``

**EXPERIENCE.md, Flow 1**

OLD (step 3): `` A Draft card arrives (silent): `Rest timer after each set · draft` ``
NEW: `` A Draft card arrives (silent): `#12 · Rest timer after each set · draft` ``

**DESIGN.md, components.draft-card**

OLD: `titlePattern: '<b>${task-title}</b> · draft'`
NEW: `titlePattern: '<b>#${task-id} · ${task-title}</b> · draft'`

EXPERIENCE State Patterns "Unknown Task ID" (`No Task #${id} in Training.`) already matches the decision and stays.

## 5. Implementation Handoff

**Scope:** Minor. Docs edited directly with this proposal. Developer: plan `spec-1-14b-cancel-states-and-draft-numbers` with `bmad-build` from the Technical impact list; sprint-status keeps 1-14 `in-progress` until 1-14b and the Intake messages spec are done.

**Success criteria:** `/cancel` refuses `integrating`, `merged`, `release_failed`; drafts show `#n` from the first Draft card and `/cancel n` discards them with Undo; `/pause 99` replies `No Task #99 in Training.`; existing drafts are numbered by migration; build, typecheck, lint and tests pass.
