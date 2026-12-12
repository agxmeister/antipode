---
title: 'Sprint Change Proposal: an amendment of a Project-paused Task restarts it'
date: '2026-12-12'
trigger_story: '1-14-owner-messages-and-controls'
scope: 'minor'
status: 'approved'
approved: '2026-12-12'
mode: 'batch'
---

# Sprint Change Proposal: an amendment of a Project-paused Task restarts it

## 1. Issue Summary

**Trigger.** Deferred from the spec 1-14c review (`docs/implementation-artifacts/deferred-work.md`). AD-3 sends a confirmed amendment from `paused` to `implementing`. For a Task paused by Project `/pause`, it then runs while `projects.paused_at` is set, and Project `/resume` no longer resumes it. AD-3 does not say whether this is intended.

**Owner decision (2026-12-12).** Intended. An amendment is an action on one Task, confirmed on a card that says `Restarts #n from implementing.`; like an individual `/resume`, which already wins over the Project hold (spec 1-14 Design Notes), it runs the Task while the Project stays paused. The spine did not record that precedence either; this proposal adds it.

## 2. Impact Analysis

**Epic and story impact.** None. The code already behaves this way (`generic` `amended` in `transitions.ts`; `resumedIndividuallySince` in the scheduler gate).

| Artifact | Location | Change |
|---|---|---|
| PRD, epics, UX docs | — | none |
| ARCHITECTURE-SPINE.md | AD-3, Project pause bullet | records that a Task-level `resume` or restarting `amended` wins over the Project hold |

**Technical impact.** None.

## 3. Recommended Approach

Direct Adjustment, documentation only. No risk.

## 4. Detailed Change Proposals

**ARCHITECTURE-SPINE.md, AD-3, Project pause**

OLD: `` `/resume` with no Task clears `paused_at` and applies `resume` to the Tasks that Project pause paused, not to Tasks paused one by one before it. ``

NEW: `` `/resume` with no Task clears `paused_at` and applies `resume` to the Tasks that Project pause paused, not to Tasks paused one by one before it. An action on one Task wins over the Project hold: an individual `resume`, or a confirmed `amended` that restarts a paused Task, runs it while the Project stays paused, and Project `/resume` then has nothing to resume for it. ``

## 5. Implementation Handoff

**Scope:** Minor; AD-3 edited with this proposal. No code change.

**Success criteria:** AD-3 states the precedence; the deferred entry is resolved.
