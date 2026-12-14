---
title: 'Sprint Change Proposal: AD-3 corrections (State words, bootstrap retries, Intake cancel)'
date: '2026-12-14'
trigger_story: '1-15-read-only-commands'
scope: 'minor'
status: 'approved'
approved: '2026-12-14'
mode: 'batch'
---

# Sprint Change Proposal: AD-3 corrections (State words, bootstrap retries, Intake cancel)

## 1. Issue Summary

**Trigger.** The Owner asked for a review of spine AD-3. It found three places where AD-3 is behind other docs or the code.

1. **State words.** The paragraph under the AD-3 diagram says `testing` and `verifying` "both appear in `/status` as 'validating'". EXPERIENCE State words (correct-course 2026-11-24) write them as `being tested` and `checking Evidence` everywhere the Owner sees a state, the status list included. Owner decision 2026-12-13 for story 1-15: the EXPERIENCE words win. The code follows it. The stale sentence is logged in `docs/implementation-artifacts/deferred-work.md` as needing a correct-course.
2. **Bootstrap retries.** AD-3 sends `stage_retries_exhausted` to `stuck` from any running Stage "except `draft`". AD-16 sends a bootstrap Task's first `stage_retries_exhausted` to `cancelled(onboarding_blocked)`, and AD-3 does not point to it. Spec 1-13 also keeps a bootstrap whose Triage Stage runs out of retries on the Stuck path. That exception is in its Never list and enforced by review patch `d19bc5f` (`generic` in `transitions.ts`: `task.kind === 'bootstrap' && task.state !== 'triage'`). Neither AD-3 nor AD-16 records it.
3. **Intake's own cancel.** AD-3 says a Stage the Coordinator ends (pause, cancel, amendment, timeout) gets `cancelled(<reason>)`. When an Intake Stage's output makes no draft, its `draft` Task is retired by a `cancel` that carries that Stage's `stage_id`, and the Stage row is set to `succeeded` (`src/app/intake.ts`; `generic` `cancel` in `transitions.ts`). That happens for `not_actionable` on a first run, `correction`, a clarifying question, an Interpretation card and a refused interpretation. The Stage finished its work, so the Coordinator did not end it. AD-3 does not say this, and reads as if the row should be `cancelled`.

**Owner decision (2026-12-14).** Item 2 is recorded in AD-16, with a pointer from AD-3.

## 2. Impact Analysis

**Epic and story impact.** None. The code already behaves as described. No story reopens.

| Artifact | Location | Change |
|---|---|---|
| PRD, epics, UX docs, SPEC | — | none |
| ARCHITECTURE-SPINE.md | AD-3, Stage events bullet | a `cancel` carrying the current Stage's `stage_id` is that Stage's own result; row `succeeded` |
| ARCHITECTURE-SPINE.md | AD-3, generic events bullet | `stage_retries_exhausted → stuck` names the bootstrap exception and points to AD-16 |
| ARCHITECTURE-SPINE.md | AD-3, note under the diagram | drop "both appear in `/status` as 'validating'"; point to EXPERIENCE State words |
| ARCHITECTURE-SPINE.md | AD-16, bootstrap bullet | a bootstrap in `triage` keeps the Stuck path on `stage_retries_exhausted` |
| deferred-work.md | spec 1-15 entry on the State words | mark `resolved` by this proposal |

**Technical impact.** None.

## 3. Recommended Approach

Direct Adjustment, documentation only. No risk, no timeline impact.

## 4. Detailed Change Proposals

**4.1 ARCHITECTURE-SPINE.md, AD-3, Stage events bullet**

OLD: `` A Stage the Coordinator ends (pause, cancel, amendment, timeout) has its row set to `cancelled(<reason>)` before the signal is sent. ``

NEW: `` A Stage the Coordinator ends (pause, cancel, amendment, timeout) has its row set to `cancelled(<reason>)` before the signal is sent. A `cancel` that carries the current Stage's `stage_id` is that Stage's own result, not an ending: an Intake Stage whose output makes no draft (`not_actionable` on a first run, `correction`, a clarifying question, an Interpretation card, a refused interpretation) retires its `draft` Task that way, and its row is set to `succeeded`. ``

Rationale: item 3. Records the code's behavior. A finished Stage is not a cancelled one.

**4.2 ARCHITECTURE-SPINE.md, AD-3, generic events bullet**

OLD: `` `stage_retries_exhausted → stuck` from any state whose current Stage is running, except `draft`. ``

NEW: `` `stage_retries_exhausted → stuck` from any state whose current Stage is running, except `draft` and a bootstrap Task outside `triage`, which goes to `cancelled(onboarding_blocked)` (AD-16). ``

Rationale: item 2. AD-3 states every exception and points to the rule that owns it.

**4.3 ARCHITECTURE-SPINE.md, note under the AD-3 diagram**

OLD: `` `testing` is the Coordinator-run Recipe `test` step (a Recipe without a `test` step passes it at once); `verifying` is the Validator Stage in Evidence mode; both appear in `/status` as "validating". ``

NEW: `` `testing` is the Coordinator-run Recipe `test` step (a Recipe without a `test` step passes it at once); `verifying` is the Validator Stage in Evidence mode. The Owner sees every state through EXPERIENCE's State words (`being tested`, `checking Evidence`), never its internal name. ``

Rationale: item 1. Owner decision 2026-12-13. The spine points to the UX source instead of copying its words.

**4.4 ARCHITECTURE-SPINE.md, AD-16, bootstrap bullet**

OLD: `` Its first `test_failed`, `evidence_missing` or `stage_retries_exhausted` takes it to `cancelled(onboarding_blocked)` with the step log attached to the loud notice; the Project stays unbound from feature Tasks until a new `/register`. ``

NEW: `` Its first `test_failed`, `evidence_missing` or `stage_retries_exhausted` takes it to `cancelled(onboarding_blocked)` with the step log attached to the loud notice; the Project stays unbound from feature Tasks until a new `/register`. The exception is a `stage_retries_exhausted` in `triage`, which keeps AD-3's Stuck path, as for a feature Task (spec 1-13). ``

Rationale: item 2. Owner decision 2026-12-14: the bootstrap rule lives in AD-16.

**4.5 deferred-work.md, spec 1-15 entry "Spine AD-3 says `testing` and `verifying` both appear in `/status` as 'validating'…"**

Add: `` resolved: spine sentence replaced by `docs/planning-artifacts/sprint-change-proposal-2026-12-14.md`. ``

## 5. Implementation Handoff

**Scope:** Minor. The spine and deferred-work are edited with this proposal. No code change.

**Success criteria:** AD-3 no longer contradicts EXPERIENCE, AD-16 or the code on these three points. AD-16 records the Triage exception. The deferred entry is resolved.
