---
title: 'Sprint Change Proposal: Parking Lot promotion details'
date: '2026-12-22'
trigger_story: '1-17-parking-lot-promotion'
scope: 'minor'
status: 'approved'
approved: '2026-12-22'
mode: 'batch'
---

# Sprint Change Proposal: Parking Lot promotion details

## 1. Issue Summary

**Trigger.** Planning story 1-17 (CAP-33). The story is the last one in epic 1.

**Problem.** CAP-33, EXPERIENCE and DESIGN describe the Parking Lot only at its happy path. Several behaviours a build has to pick are not written down:
- how a Draft card shows its source Task;
- what a `/parked` message or the Review card shows after a tap;
- what a stale tap on a finding says;
- what happens to the Review card's Parking Lot row after Accept;
- what `/parked` lists;
- what happens when Intake makes no draft from a promoted finding.

The last case conflicts with spine AD-9, which lets `parking_lot.status` change only through `promote_finding` and `dismiss_finding`.

**Owner decisions, 2026-12-22.**
1. A Draft card from a promoted finding shows `From #12 · P1` under its title.
2. A `/parked` message after `→ Task` loses its buttons and appends `→ Drafting`. That line is then edited to `→ Drafted #15` once the draft is numbered, or to `→ Not drafted`. After `Dismiss` the message appends `Dismissed`. A stale tap toasts `P1 is promoted now.` or `P1 is dismissed now.` and redraws the message.
3. The Review card's Parking Lot row is removed together with row 1 on Accept or Request changes. The card has no Dismiss.
4. A finding can be promoted any time after it is parked. `/parked` lists the open findings of every Task in the group's Project, cancelled Tasks included.
5. When Intake makes no draft for a promoted finding, the finding goes back to `open`.
6. Deferred item 1-9 #13/#14 (re-parking every lap; `criterion_id` as free text) is fixed in 1-17. This is a code change; no document changes.

## 2. Impact Analysis

| Artifact | Location | Change |
|---|---|---|
| ARCHITECTURE-SPINE.md | AD-9, last bullet | a third status change: back to `open` when the promotion's draft is retired without a number |
| EXPERIENCE.md | Parking Lot on the card; Parked list; Flow 6; Failure table | tap outcomes, the row going away on Accept, `/parked` scope, the failure toast and the not-drafted row |
| DESIGN.md | Draft card; Parked list | the `From` line; state lines |
| PRD, SPEC, glossary, config-defaults | none | CAP-33 already covers this; no new config key |

Epic 1 stays complete as planned; 1-17 absorbs everything here. Later epics are not affected.

## 3. Recommended Approach

Direct Adjustment: edit the three documents with this proposal, then build story 1-17 against them. Effort is small and the risk is low. The revert to `open` happens inside the transaction that already retires the draft, so no new Stage path is added.

## 4. Detailed Change Proposals

**4.1 ARCHITECTURE-SPINE.md, AD-9, last bullet**

OLD: `` `parking_lot.status` changes only by `promote_finding` (→ `promoted`, the draft stores `source_finding_id`) and `dismiss_finding` (→ `dismissed`). ``

NEW: `` `parking_lot.status` changes only by `promote_finding` (→ `promoted`, the draft stores `source_finding_id`), `dismiss_finding` (→ `dismissed`), and the retirement of a promoted finding's draft before it is numbered (→ `open`, in the same transaction). Both changes start from `open`, except the revert, which starts from `promoted`; a finding in any other status refuses them. ``

**4.2 EXPERIENCE.md, Screens table, Parking Lot on the card**

OLD: `` Promoting a finding sends it to Intake, which replies with a Draft card linked to the source Task. Findings that are not promoted remain in `/parked` after Accept. Nothing is ever auto-drafted (OQ7). ``

NEW: `` Promoting a finding sends it to Intake, which replies with a Draft card linked to the source Task. The tapped finding's button goes away and its line gains `→ Drafting`, then `→ Drafted #${id}` or `→ Not drafted` (see Parked list). The Parking Lot row is removed with the first row on Accept or Request changes; the card offers no Dismiss. Findings that are not promoted remain in `/parked` after Accept. Nothing is ever auto-drafted (OQ7). ``

**4.3 EXPERIENCE.md, Screens table, Parked list**

OLD: `One message per finding, each with → Task and Dismiss. Dismiss removes the finding from the list; the entry stays in the Task record.`

NEW: `` One message per open finding of every Task in the group's Project, cancelled Tasks included, ordered by Task and then by `P${n}`. Each has `→ Task` and `Dismiss`. A finding can be promoted at any time, whatever its Task's state. After `→ Task` the buttons are removed and the message gains `→ Drafting`. That becomes `→ Drafted #${id}` once the Draft card is numbered, or `→ Not drafted` when Intake makes no draft; the finding is then open again and the next `/parked` lists it. After `Dismiss` the message gains `Dismissed` with no buttons; the entry stays in the Task record. ``

**4.4 EXPERIENCE.md, Flow 6, step 4**

OLD: `**Climax:** a Draft card arrives with criteria built from the finding. It is approved like any other Draft (Flow 1).`

NEW: `` **Climax:** the finding's message reads `→ Drafting`, and a Draft card arrives titled with its new number and `From #12 · P1`, with criteria built from the finding. The finding's message then reads `→ Drafted #15`. The Draft is approved like any other (Flow 1). ``

and to its Failure line add: `` If Intake makes no draft, the message reads `→ Not drafted` and the finding is back in `/parked`. ``

**4.5 EXPERIENCE.md, Failure table, new rows after Empty `/parked`**

NEW: `` | Stale finding button | Toast | Tapping `→ Task`, `Dismiss` or `🅿️ P${n} → Task` on a finding that is no longer open: `P${n} is promoted now.` or `P${n} is dismissed now.`, and the message is redrawn to its current state. | ``

NEW: `` | Promotion not drafted | Message edit | The finding's line or message reads `→ Not drafted`; Intake's own failure reply, if any, still applies. The finding is open again. | ``

**4.6 DESIGN.md, Draft card**

Item 1 (title) gains: `` When the draft comes from a Parking Lot finding, the next line is `From #${source-task-id} · P${n}`. ``

**4.7 DESIGN.md, Parked list**

OLD: `` One message per finding: `🅿️ P${n} ${finding} (from #${task-id})`, with buttons `→ Task` · `Dismiss`. ``

NEW: `` One message per finding: `🅿️ P${n} ${finding} (from #${task-id})`, with buttons `→ Task` · `Dismiss`. After a tap the buttons give way to a state line: `→ Drafting`, then `→ Drafted #${id}` or `→ Not drafted`; or `Dismissed`. On the Review card the same suffix follows the finding's line. ``

**4.8 Proposed for approval (not in the Owner decisions above)**
- The Review card's `🅿️ Parked (n) →` button sends the Parked list for that Task only, not the whole Project.
- A promotion tapped on the Review card is tracked on the card's Parking Lot line, as in 4.2. If Intake makes no draft and the card is still in Review, the finding's button comes back.

## 5. Implementation Handoff

**Scope:** Minor. The documents are edited with this proposal, and story 1-17 (`spec-1-17-parking-lot-promotion.md`) implements it, together with deferred item 1-9 #13/#14.

**Success criteria:**
- Tapping `→ Task` (on the card or in `/parked`) produces a numbered Draft card with `From #n · Pn`, and the tapped message reads `→ Drafted #m`.
- A failed or not-actionable promotion leaves the finding open and listed in `/parked`.
- `Dismiss` removes the finding from `/parked` but keeps its row.
- A repeat tap toasts the finding's status.
- No finding is drafted without a tap.
