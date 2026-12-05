---
title: 'Sprint Change Proposal: the bootstrap Review title follows the Review card pattern'
date: '2026-12-05'
trigger_story: '1-13-bootstrap-gate-and-end-to-end-smoke-test'
scope: 'minor'
status: 'approved'
approved: '2026-12-05'
mode: 'batch'
---

# Sprint Change Proposal: the bootstrap Review title follows the Review card pattern

## 1. Issue Summary

**Trigger.** The story 1-13 build (2026-12-04) rendered the bootstrap Review card title with DESIGN's `review-card.titlePattern`, `<b>#${task-id} · ${task-title}</b>`, so the card reads `#1 · Bootstrap · Recipe check`. Three planning lines write the same title without the dot after the number: `#1 Bootstrap · Recipe check`.

**Evidence.**
- DESIGN.md line 49: `review-card.titlePattern: '<b>#${task-id} · ${task-title}</b>'`.
- EXPERIENCE.md line 152 (State Patterns, Bootstrap Review) and line 206 (Flow 0, step 5) use the undotted form.
- SPEC.md line 38 (bootstrap success line) uses the undotted form.
- Every other card title in EXPERIENCE uses the dotted form, e.g. line 216 `#12 · Rest timer after each set`. The undotted `#12 Rest timer` appears only where DESIGN defines no card title: status-list lines, candidate buttons and tone examples.

**Owner decision (2026-12-05).** The dotted form is correct. Fix EXPERIENCE.md lines 152 and 206 and SPEC.md line 38. Leave the archived adversary review (`reviews/review-adversary.md`) and the done 1-13 spec as records.

## 2. Impact Analysis

**Epic impact.** None.

**Story impact.** None. Story 1-13 already renders the dotted form, and its smoke test asserts it. No code change.

**Artifact conflicts.**

| Artifact | Location | Change |
|---|---|---|
| EXPERIENCE.md | line 152, State Patterns: Bootstrap Review | `#1 Bootstrap · Recipe check` → `#1 · Bootstrap · Recipe check` |
| EXPERIENCE.md | line 206, Flow 0 step 5 | same |
| SPEC.md | line 38, bootstrap success line | same |

**Technical impact.** None.

## 3. Recommended Approach

Direct Adjustment: three one-word text edits. No risk, no timeline impact.

## 4. Detailed Change Proposals

**EXPERIENCE.md, State Patterns, Bootstrap Review**

OLD: `Same shape as any Review, with the title `#1 Bootstrap · Recipe check`.`
NEW: `Same shape as any Review, with the title `#1 · Bootstrap · Recipe check`.`

**EXPERIENCE.md, Flow 0, step 5**

OLD: `…then the card `#1 Bootstrap · Recipe check`.`
NEW: `…then the card `#1 · Bootstrap · Recipe check`.`

**SPEC.md, bootstrap success**

OLD: `…and is titled `#1 Bootstrap · Recipe check`;`
NEW: `…and is titled `#1 · Bootstrap · Recipe check`;`

Rationale for all three: DESIGN's Review card title pattern is the single source for card titles; these lines quoted the title informally.

## 5. Implementation Handoff

**Scope:** Minor. Applied directly by the Developer agent with this proposal.

**Success criteria:** no planning doc outside archived reviews and done specs writes the bootstrap title without the dot.
