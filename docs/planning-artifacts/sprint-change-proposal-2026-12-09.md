---
title: 'Sprint Change Proposal: amendments to Tasks that have not started or are being merged; Interpretation copy'
date: '2026-12-09'
trigger_story: '1-14-owner-messages-and-controls'
scope: 'minor'
status: 'approved'
approved: '2026-12-09'
mode: 'batch'
---

# Sprint Change Proposal: amendments to Tasks that have not started or are being merged; Interpretation copy

## 1. Issue Summary

**Trigger.** Planning `spec-1-14c-intake-owner-messages` (story 1-14, the Intake half of Owner Messages) found two gaps in ARCHITECTURE-SPINE AD-3 and new copy the UX docs do not carry.

1. **Amendment before the Task starts.** AD-3 sends `amended` to `implementing` from every `ACTIVE` state. From `queued` or `waiting_on_dependencies` that skips the scheduler's gates (concurrency, backpressure, dependencies, bootstrap), and resets a budget that was never used.
2. **Amendment during Integration.** AD-3 accepts `amended` from `integrating`, where `cancel` is already refused (correct-course 2026-12-06) because the code may already be on `main`.
3. **Copy.** The Interpretation card, its closes, the clarifying question and the Review card's amended close need wording the UX docs do not have yet.

**Owner decisions (2026-12-09).** Recorded in the spec's "Owner decisions":
- An amendment to a Task that has not started (`queued`, `waiting_on_dependencies`, or paused from them) writes the new contract version and keeps its state.
- An amendment is refused from `integrating` (and paused from it), like `cancel`; `accept_pending`, `merged` and `release_failed` are outside `ACTIVE` and already refuse it.
- Copy accepted: `⏳ Amended · resuming` (Review card close, as on the Stuck card), `Cancel #n · branch kept` (Interpretation card line), `Confirmed` and `Edited` (Interpretation card closes). `Answered.` reuses the Draft card toast, and `Answer: ${answer}` follows the same pattern for the answered question.

## 2. Impact Analysis

**Epic and story impact.** Epic 1, story 1-14 only: the rules land with `spec-1-14c`. No other story changes.

**Artifact conflicts.**

| Artifact | Location | Change |
|---|---|---|
| ARCHITECTURE-SPINE.md | AD-3 generic events | `amended` refused from `integrating` (and paused from it); keeps the state of a Task that has not started |
| EXPERIENCE.md / DESIGN.md | Interpretation card, Review card, Ambiguous Owner Message | new copy, logged for a UX-docs pass (see Section 5) |

**Technical impact (for `spec-1-14c`).** `transitions.ts` `generic` `amended`: refusal and same-state rules; the transitions table test follows.

## 3. Recommended Approach

Direct Adjustment: AD-3 edited with this proposal; code in `spec-1-14c`. Low risk: no new states or events.

## 4. Detailed Change Proposals

**ARCHITECTURE-SPINE.md, AD-3 generic events**

OLD: `` `amended → implementing` from `ACTIVE` (criteria changed and confirmed; `budget_used = 0`). ``
NEW: `` `amended → implementing` from `ACTIVE` (criteria changed and confirmed; `budget_used = 0`), except: from `integrating`, or `paused` from it, it is `ignored(invalid)`, as `cancel` is; from `queued` or `waiting_on_dependencies`, or `paused` from them, the Task has not started and keeps its state with the new contract version. ``

**UX copy (logged, not yet in EXPERIENCE.md / DESIGN.md)**

- Interpretation card: title `<b>#n</b> · understood as:`; one line per instruction: the amendment's one-line `changes`, `Cancel #n · branch kept`, `New draft: "${title}"`; then `Restarts #n from implementing.` when confirming restarts the Task; buttons `Confirm` · `Edit`; silent. After `Confirm` it reads `Confirmed`, after `Edit` it reads `Edited`, with no buttons. `Edit` then sends the force-reply `What should change on #n?`.
- Review card: state line `⏳ Amended · resuming` when a confirmed amendment restarts a Task in review (or paused from review).
- Clarifying question: the question text with one button per quick answer (at most 8); the tap toasts `Answered.` and the message reads `Answer: ${answer}` with no buttons.
- Refused instruction: reply `#n is ${state} now.` with no card.

## 5. Implementation Handoff

**Scope:** Minor. AD-3 edited directly with this proposal. Developer: implement `spec-1-14c-intake-owner-messages`. The UX copy above is logged in `docs/implementation-artifacts/deferred-work.md` for the next UX-docs pass through `bmad-correct-course`.

**Success criteria:** `amended` keeps `queued` and `waiting_on_dependencies` (and paused from them) with a new contract version; `amended` from `integrating` or paused from it is `ignored(invalid)`; build, typecheck, lint and tests pass.
