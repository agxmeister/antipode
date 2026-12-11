---
title: 'Sprint Change Proposal: an amendment keeps a Task stuck on unsatisfiable dependencies'
date: '2026-12-11'
trigger_story: '1-14-owner-messages-and-controls'
scope: 'minor'
status: 'approved'
approved: '2026-12-11'
mode: 'batch'
---

# Sprint Change Proposal: an amendment keeps a Task stuck on unsatisfiable dependencies

## 1. Issue Summary

**Trigger.** Deferred from the spec 1-14c review (`docs/implementation-artifacts/deferred-work.md`). AD-3 sends a confirmed amendment from `stuck` to `implementing`. A Task enters `stuck` by `deps_unsatisfiable` only from `waiting_on_dependencies`, so it has never started. Restarting it skips the dependency gate that held it. An amendment changes criteria only and keeps `depends_on`, so the dependency still cannot merge afterwards.

**Owner decision (2026-12-11).** Treat it like the other Tasks that have not started (decision of 2026-12-09): the amendment writes the new contract version and the Task keeps its state, `stuck` or `paused` from it. The Stuck card stays open with `Cancel Task` alone, and the Interpretation card shows no `Restarts #n from implementing.` line.

## 2. Impact Analysis

**Epic and story impact.** None; a follow-up to spec 1-14c.

| Artifact | Location | Change |
|---|---|---|
| PRD, epics, UX docs | — | none (no new copy; the restart line is already conditional) |
| ARCHITECTURE-SPINE.md | AD-3 generic events, `amended` | adds `stuck` entered by `deps_unsatisfiable` to the not-started states |

**Technical impact.** `amendRestarts` in `transitions.ts` takes the stuck cause; `generic` `amended` passes `ctx.stuckCause`; the Intake hook passes it when it records the Interpretation card's `restarts`. One transitions test.

## 3. Recommended Approach

Direct Adjustment. Low risk: no new states, events or copy.

## 4. Detailed Change Proposals

**ARCHITECTURE-SPINE.md, AD-3 generic events**

OLD: `` from `queued` or `waiting_on_dependencies`, or `paused` from them, the Task has not started and keeps its state with the new contract version. ``

NEW: `` from `queued`, `waiting_on_dependencies` or a `stuck` entered by `deps_unsatisfiable`, or `paused` from any of them, the Task has not started and keeps its state with the new contract version (a kept `stuck` leaves its Stuck card open). ``

## 5. Implementation Handoff

**Scope:** Minor; AD-3 edited and the code changed with this proposal.

**Success criteria:** a confirmed amendment of a Task stuck by `deps_unsatisfiable`, or paused from it, keeps its state with no effects; any other `stuck` still restarts; build, typecheck, lint and tests pass.
