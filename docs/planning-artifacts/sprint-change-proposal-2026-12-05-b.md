---
title: 'Sprint Change Proposal: Project pause stops running Tasks; no reply-word resume'
date: '2026-12-05'
trigger_story: '1-14-owner-messages-and-controls'
scope: 'minor'
status: 'approved'
approved: '2026-12-05'
mode: 'batch'
---

# Sprint Change Proposal: Project pause stops running Tasks; no reply-word resume

## 1. Issue Summary

**Trigger.** Planning story 1-14 (2026-12-05) found two gaps.

1. **Project pause.** ARCHITECTURE-SPINE AD-3 says `/pause` with no Task sets `projects.paused_at` and "the scheduler treats every Task of that Project as paused by the Owner". The scheduler only gates `queued` Tasks, so a running Task would keep looping through its Stages under a "paused" Project.
2. **Reply `resume`.** EXPERIENCE State Patterns says a Task paused by the Owner resumes by "`/resume` or reply `resume`". Every free-text message goes to Intake (AD-9), which has no resume instruction, so the reply word has no defined path.

**Owner decisions (2026-12-05).**
- Project `/pause` also applies `pause` to every active Task of the Project. Project `/resume` clears `paused_at` and resumes only the Tasks that Project pause paused.
- Reply `resume` is dropped. Only `/resume`, which can also be sent as a reply to the Task's card.

## 2. Impact Analysis

**Epic and story impact.** Story 1-14 (controls spec) implements both. No other story changes.

**Artifact conflicts.**

| Artifact | Location | Change |
|---|---|---|
| ARCHITECTURE-SPINE.md | AD-3, Project pause (line 107) | add that active Tasks are paused too and Project resume resumes only those |
| EXPERIENCE.md | State Patterns, Paused by Owner (line 143) | "`/resume` or reply `resume`" → "`/resume`, also as a reply to the Task's card" |

**Technical impact.** None beyond story 1-14.

## 3. Recommended Approach

Direct Adjustment: two text edits. Low risk.

## 4. Detailed Change Proposals

**ARCHITECTURE-SPINE.md, AD-3**

OLD: `- Project pause: `/pause` with no Task sets `projects.paused_at`; the scheduler treats every Task of that Project as paused by the Owner.`
NEW: `- Project pause: `/pause` with no Task sets `projects.paused_at`, applies `pause` to every Task of that Project in `ACTIVE` minus `paused`, and the scheduler holds the Project's queued Tasks. `/resume` with no Task clears `paused_at` and applies `resume` to the Tasks that Project pause paused, not to Tasks paused one by one before it.`

**EXPERIENCE.md, State Patterns, Paused by Owner**

OLD: `` `⏸ Paused by you`. `/resume` or reply `resume`. ``
NEW: `` `⏸ Paused by you`. `/resume`, also as a reply to the Task's card. ``

## 5. Implementation Handoff

**Scope:** Minor. Docs edited directly with this proposal; behaviour lands in story 1-14.
