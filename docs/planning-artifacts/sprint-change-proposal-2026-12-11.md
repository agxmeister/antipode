---
title: 'Sprint Change Proposal: AD-9 instruction shapes; spec 1-14b and 1-14c copy in the UX docs'
date: '2026-12-11'
trigger_story: '1-14-owner-messages-and-controls'
scope: 'minor'
status: 'approved'
approved: '2026-12-11'
mode: 'batch'
---

# Sprint Change Proposal: AD-9 instruction shapes; spec 1-14b and 1-14c copy in the UX docs

## 1. Issue Summary

**Trigger.** Story 1-14 (specs 1-14b and 1-14c) left three documentation gaps for the Owner:

1. **AD-9 `amendment` shape.** ARCHITECTURE-SPINE AD-9 lists `amendment` as `(task, changes)`. Spec 1-14c's `OwnerInstruction` schema (`src/core/domain/stage-output/owner-instruction.ts`) carries `(task, criteria, changes)`: the whole revised criteria set, in the `new_draft` criterion shape, plus the one-line summary the Interpretation card shows. The Coordinator needs the full set to write the new contract version (AD-16, AD-21). `new_draft` also gained an optional `title` (card title and Branch slug). The spec's Implementation Notes left the spine line for the Owner.
2. **Spec 1-14c copy** (Owner-accepted 2026-12-09, `sprint-change-proposal-2026-12-09.md`): the Interpretation card's shape and closes, the Review card's `⏳ Amended · resuming`, the clarifying question and the refused-instruction reply. It lives only in the spec, the proposal and the code. EXPERIENCE.md still shows the older one-line card (`Drop AC2 from #9 · New draft: "…"`) and says `Edit` = reply again.
3. **Spec 1-14b copy** (Owner choice 2026-12-08): `/cancel` on a draft replies `Discarded · undo within 1 min` with `Undo`, closing to `Restored` or `Discarded`. EXPERIENCE.md has the opening line but not the closes.

Both copy items are logged in `docs/implementation-artifacts/deferred-work.md`.

## 2. Impact Analysis

**Epic and story impact.** None. The code already does all of this; the docs catch up with approved decisions. No story reopens.

**Artifact conflicts.**

| Artifact | Location | Change |
|---|---|---|
| PRD | — | none (FR-10 unchanged) |
| Epics | — | none |
| ARCHITECTURE-SPINE.md | AD-9 Rule, bullet 1 | `new_draft` adds `title?`; `amendment` adds `criteria` |
| EXPERIENCE.md | Component Patterns: Review card, Interpretation card; State Patterns; Flow 4 | 1-14b and 1-14c copy |
| DESIGN.md | Component bodies: Review card, Interpretation card, new Clarifying question | 1-14c copy |
| deferred-work.md | the two copy entries | marked `resolved` |

**Technical impact.** None; code and tests already match.

## 3. Recommended Approach

Direct Adjustment: edit the docs to record decisions already made and built. Effort: small. Risk: low. No timeline impact.

## 4. Detailed Change Proposals

### Architecture

**ARCHITECTURE-SPINE.md, AD-9 Rule, bullet 1**

OLD: `` each instruction is one of `new_draft` (goal, criteria, up to two questions) | `draft_reply` (draft id, answers, changes) | `correction` (task, note) | `amendment` (task, changes) | `cancel` (task) | `not_actionable`, ``

NEW: `` each instruction is one of `new_draft` (title?, goal, criteria, up to two questions) | `draft_reply` (draft id, answers, changes) | `correction` (task, note) | `amendment` (task, criteria, changes: the whole revised criteria set and the one-line summary the Interpretation card shows) | `cancel` (task) | `not_actionable`, ``

Rationale: the Coordinator writes a new contract version from the amendment alone at Confirm time (AD-16, AD-21); a summary string cannot carry it.

### UX: EXPERIENCE.md

**E1. Component Patterns, Review card** (end of the state-line sentence)

OLD: `` A state line is appended (`✅ Accepted · integrating` → `📦 Released 0.4.2`, or `✅ Merged · no release step`). ``
NEW: `` A state line is appended (`✅ Accepted · integrating` → `📦 Released 0.4.2`, or `✅ Merged · no release step`; `⏳ Amended · resuming` when a confirmed amendment restarts the Task). ``

**E2. Component Patterns, Interpretation card**

OLD: `` Shows the structured instruction as Intake understood it (`Drop AC2 from #9 · Draft new Task: "jump height vs criterion 2"`), with `Confirm` and `Edit`. Required whenever **free text or voice** would change criteria, budget or cancellation (FR-10). An explicit button (`Raise budget +2`, `Cancel Task` with its confirm) already is the confirmation, so it skips this card. `Edit` = reply again. If confirming would restart an in-progress Task (FR-14), the card says `Restarts #${id} from implementing.` ``

NEW: `` Shows the instructions as Intake understood them, one per line under `#9 · understood as:` (`Drop AC2`, `Cancel #9 · branch kept`, `New draft: "Reconcile jump height with AC2"`), with `Confirm` and `Edit`. Sent silently, as a reply to the Owner's message. Required whenever **free text or voice** would change criteria, budget or cancellation (FR-10). An explicit button (`Raise budget +2`, `Cancel Task` with its confirm) already is the confirmation, so it skips this card. If confirming would restart an in-progress Task (FR-14), the card ends with `Restarts #${id} from implementing.` After `Confirm` the card reads `Confirmed`; after `Edit` it reads `Edited` and the force-reply `What should change on #${id}?` follows, whose reply goes through Intake again. Neither close keeps buttons. ``

**E3. State Patterns, Draft discarded**

OLD: `` | Draft discarded | Draft card | `Discarded · undo within 1 min` with `Undo`; after 1 min `Discarded`, no buttons. | ``
NEW: `` | Draft discarded | Draft card, or a reply to `/cancel` | `Discarded · undo within 1 min` with `Undo`; after 1 min `Discarded`, no buttons. `/cancel` on a draft replies with the same line and its own `Undo`; the reply reads `Restored` after `Undo` (toast `Restored.`), or `Discarded` once the minute is up. | ``

**E4. State Patterns, Ambiguous Owner Message**

OLD: `` | Ambiguous Owner Message | Reply | One question with quick-answer or Task buttons (FR-10). Nothing acts until it is answered. | ``
NEW: `` | Ambiguous Owner Message | Reply | One question with quick-answer or Task buttons, at most 8 (FR-10), sent silently as a reply to the Owner's message. Nothing acts until it is answered. A tap toasts `Answered.` and the question reads `Answer: ${answer}` with no buttons; Intake then runs again with the answer. | ``

**E5. State Patterns, new row after Ambiguous Owner Message**

NEW: `` | Instruction refused | Reply | When a free-text instruction names a Task whose state refuses it (cancel or amendment from Integration on, amendment of a draft), the reply is `#${id} is ${state} now.` and no card is sent. | ``

**E6. Flow 4, step 3**

OLD: `` 3. An Interpretation card arrives: `Drop AC2 from #9 · New draft: "Reconcile jump height with AC2"` [Confirm] [Edit] ``
NEW: `` 3. An Interpretation card arrives: `#9 · understood as:` / `Drop AC2` / `New draft: "Reconcile jump height with AC2"` / `Restarts #9 from implementing.` [Confirm] [Edit] ``

### UX: DESIGN.md

**D1. Review card, closing sentence**

OLD: `After a tap, the buttons are removed and a state line is appended.`
NEW: `` After a tap, the buttons are removed and a state line is appended. A confirmed amendment appends `⏳ Amended · resuming`. ``

**D2. Interpretation card**

OLD:
```
- **Interpretation card.**
  1. Title `{components.interpretation-card.titlePattern}`.
  2. One line per instruction (`Drop AC2` · `New draft: "…"`).
  3. Buttons: `Confirm` · `Edit`.
```
NEW:
```
- **Interpretation card.**
  1. Title `{components.interpretation-card.titlePattern}`.
  2. One line per instruction: the amendment's one-line summary (`Drop AC2`), `Cancel #${task-id} · branch kept`, `New draft: "${title}"`.
  3. After a blank line, `Restarts #${task-id} from implementing.` when confirming restarts the Task.
  4. Buttons: `Confirm` · `Edit`.
  5. After a tap, the buttons give way to `Confirmed` or `Edited`, with no buttons.
```

**D3. New component after the Interpretation card**

NEW:
```
- **Clarifying question.** The question text, a silent reply to the Owner's message, with one quick-answer button per row (at most 8). After a tap: `Answer: ${answer}`, no buttons.
```

### deferred-work.md

Add `resolved:` lines to the two copy entries (1-14b `/cancel`-on-draft copy; 1-14c Interpretation copy), pointing to this proposal.

## 5. Implementation Handoff

**Scope:** Minor. The doc edits were applied with this proposal on approval (2026-12-11); no code or story changes.

**Success criteria:** AD-9 matches `owner-instruction.ts`; every string in `INTERPRETATION_COPY`, `AMENDED_LINE`, `DISCARD_REPLY_CLOSED` and `TOAST.answered` / `TOAST.restored` appears in EXPERIENCE.md or DESIGN.md; the two deferred entries are resolved.
