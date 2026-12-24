---
title: 'Sprint Change Proposal: what a finding shows when its promotion makes no draft'
date: '2026-12-24'
trigger_story: '1-17-parking-lot-promotion'
scope: 'minor'
status: 'approved'
approved: '2026-12-24'
mode: 'incremental'
---

# Sprint Change Proposal: what a finding shows when its promotion makes no draft

## 1. Issue Summary

**Trigger.** Story 1-17 (CAP-33), in review. Follow-up to Sprint Change Proposal 2026-12-22, decision 2 (`→ Not drafted`).

**Problem.** The `→ Not drafted` outcome is written two ways, and neither one lets the Owner act on the finding where they see it:
- **Review card.** The EXPERIENCE.md Failure row "Promotion not drafted" says the finding's line reads `→ Not drafted` *and* its `🅿️ P${n} → Task` button returns. The build (`promotionSuffix`, `src/adapters/telegram/cards/parked.ts`) only shows a suffix while the finding is `promoted`. Once the finding is open again, the line is plain and the button is back. A `→ Not drafted` line next to a live `→ Task` button would give two signals that conflict.
- **`/parked` message.** The message reads `→ Not drafted` with no buttons, though the finding is `open` again. The Owner has to send `/parked` again to promote or dismiss it. A promoted draft gets no `INTAKE_FAILED` reply (spec 1-17), so this line is the only sign the promotion failed.

**Owner decisions, 2026-12-24.**
1. On a Review card still in Review, a finding whose promotion made no draft loses its suffix, and its `🅿️ P${n} → Task` button returns. The card shows no `→ Not drafted`.
2. A `/parked` message whose promotion made no draft reads `→ Not drafted` and gets its `→ Task` · `Dismiss` buttons back.

## 2. Impact Analysis

| Artifact | Location | Change |
|---|---|---|
| EXPERIENCE.md | Parking Lot on the card; Parked list; Failure table "Promotion not drafted"; Flow 6 Failure line | the card drops the suffix; the `/parked` message keeps `→ Not drafted` and gets its buttons back |
| DESIGN.md | Parked list | with `→ Not drafted` the buttons return |
| PRD, SPEC, ARCHITECTURE-SPINE, config-defaults | none | none; AD-9's return to `open` is unchanged |
| Epics | epic 1, story 1-17 | the open spec takes the change; no new story |

No new copy string: `→ Not drafted`, `→ Task` and `Dismiss` already exist.

## 3. Recommended Approach

Direct Adjustment, folded into the open spec `docs/implementation-artifacts/spec-1-17-parking-lot-promotion.md`. Effort: small (one renderer branch, two test files). Risk: low. Stale-tap handling is unaffected, because the restored buttons act on an `open` finding like those of a fresh `/parked` message.

## 4. Detailed Change Proposals

**4.1 EXPERIENCE.md, Parking Lot on the card**

OLD: `` The tapped finding's button goes away and its line gains `→ Drafting`, then `→ Drafted #${id}` or `→ Not drafted` (see Parked list). ``

NEW: `` The tapped finding's button goes away and its line gains `→ Drafting`, then `→ Drafted #${id}`; if Intake makes no draft, the suffix goes and the button returns (see Parked list). ``

**4.2 EXPERIENCE.md, Parked list**

OLD: `` …, or `→ Not drafted` when Intake makes no draft; the finding is then open again and the next `/parked` lists it. ``

NEW: `` …, or `→ Not drafted` when Intake makes no draft; the finding is then open again, and the message gets its `→ Task` and `Dismiss` buttons back. ``

**4.3 EXPERIENCE.md, Failure table, Promotion not drafted**

OLD: `` | Promotion not drafted | Message edit | The finding's line or message reads `→ Not drafted`; Intake's own failure reply, if any, still applies. The finding is open again; on a Review card still in Review its `🅿️ P${n} → Task` button returns. | ``

NEW: `` | Promotion not drafted | Message edit | A `/parked` message reads `→ Not drafted` and gets its `→ Task` · `Dismiss` buttons back. On a Review card still in Review, the finding's line loses its suffix and its `🅿️ P${n} → Task` button returns. Intake's own failure reply, if any, still applies. The finding is open again. | ``

**4.4 EXPERIENCE.md, Flow 6, Failure line**

OLD: `` If Intake makes no draft, the message reads `→ Not drafted` and the finding is back in `/parked`. ``

NEW: `` If Intake makes no draft, the message reads `→ Not drafted` and offers `→ Task` and `Dismiss` again. ``

**4.5 DESIGN.md, Parked list**

OLD: `` After a tap the buttons give way to a state line: `→ Drafting`, then `→ Drafted #${id}` or `→ Not drafted`; or `Dismissed`. On the Review card the same suffix follows the finding's line. ``

NEW: `` After a tap the buttons give way to a state line: `→ Drafting`, then `→ Drafted #${id}` or `→ Not drafted`; or `Dismissed`. With `→ Not drafted` the buttons return. On the Review card the same suffix follows the finding's line, except `→ Not drafted`: there the line goes plain and its button returns. ``

## 5. Implementation Handoff

**Scope:** Minor. The documents are edited with this proposal. The Developer implements it in the open spec 1-17 and refreshes `epic-1-context.md` (Parking Lot on the Review card; Parked list).

**Code:** `findingStateEdit` keeps the `→ Task` · `Dismiss` keyboard when the finding is `open`. The Review card already matches 4.1. Tests: the state loop in `test/adapters/telegram/review.test.ts` and the two not-drafted cases in `test/app/parked.test.ts` expect the buttons back.

**Success criteria:** after a promoted draft is retired without a number, the tapped `/parked` message reads `→ Not drafted` with `→ Task` · `Dismiss`, and a tap on either acts on the open finding. A Review card still in Review shows the plain finding line with its `🅿️ P${n} → Task` button. `pnpm verify` exits 0.
