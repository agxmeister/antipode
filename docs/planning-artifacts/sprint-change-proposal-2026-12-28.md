---
title: 'Sprint Change Proposal: divergences between the spec and the epic 1 build (retro A4)'
date: '2026-12-28'
trigger_story: 'epic 1 retrospective, action item A4'
scope: 'moderate'
status: 'approved'
approved: '2026-12-28'
mode: 'batch'
---

# Sprint Change Proposal: divergences between the spec and the epic 1 build (retro A4)

## 1. Issue Summary

**Trigger.** The epic 1 retrospective (`docs/implementation-artifacts/epic-1-retro-2026-12-26.md`) found places where the build and the documents disagree and no spec records why: D-A1 to D-A7, R4, CAP-22, and two decisions SPEC.md never caught up with (D-R1, D-R2). Retro A7 then added Owner messages that no UX document contains.

**Problem.** The documents are the build contract. While they disagree with the code, epic 2 would build on rules that aren't true.

**Owner decisions, 2026-12-27 and 2026-12-28.**

| # | Subject | Decision | Changes |
|---|---|---|---|
| D-A1 | `/status` | Show the waiting reason and the lap count | code, docs (wording) |
| D-A2 | Media per criterion | Several Evidence messages per criterion are allowed | docs |
| D-A4 | `Raise budget +2` | The number is the number of real Implementer runs: +2 gives exactly 2 | code, docs |
| D-A5 | Custom Roles beyond the five | Post-MVP; overriding the five stays | docs |
| D-A6, R4 | Restarts | A restart never uses a Stage retry | code, docs |
| D-A7 | Evidence kind | Ingest requires the approved kind, or an artifact marked Degraded | code, docs |
| CAP-22 | Before/after following a Correction | The Validator rejects Evidence without it when the change is visible; before/after messages go first | code, docs |
| A7 | Failure messages | Adopted as built, without `using defaults` | code (one string), docs |

**Proposed without a separate question; approving this proposal approves them.**

| # | Subject | Proposal | Changes |
|---|---|---|---|
| D-A3 | Implementer brief after a Correction | The code follows SPEC CAP-28: the brief lists the previous Evidence | code |
| D-R1 | Task number | SPEC CAP-9 follows the decision of 2026-12-06: numbered at the first draft | docs |
| D-R2 | Budget by free text | SPEC, PRD and EXPERIENCE follow spec 1-14c: only `Raise budget +2` changes the budget | docs |
| D-A7 | Bootstrap | Degraded Evidence doesn't stand in for a declared kind in a bootstrap, because CAP-3 has it prove every kind | code, docs |
| D-A1 | `/status` wording | The five waiting phrases in 4.3 that no document has yet | code, docs |

## 2. Impact Analysis

**Epics.** Epic 1 stays done. The code changes are follow-up work from its retrospective, to finish before story 2-18. Epics 2 to 4 keep their scope and order. Story 2-18 benefits: the Android emulator is where a wrong Evidence kind and frequent restarts are most likely.

| Artifact | Change |
|---|---|
| SPEC.md | CAP-9, 10, 11, 13, 15, 18, 21, 22, 23; the Coordinator constraint; Non-goals |
| glossary.md | Iteration Budget, Review |
| ARCHITECTURE-SPINE.md | AD-3, AD-4, AD-8, AD-11, AD-15, AD-18, the NFR-1 map row, Deferred |
| EXPERIENCE.md | Evidence messages, Interpretation card, Stuck card, Status list, State Patterns |
| DESIGN.md | Status list |
| PRD | FR-10, FR-18, FR-28 |
| config-defaults.md, stories.yaml | none |

**Technical impact.** No schema migration and no new config key.

## 3. Recommended Approach

**Direct Adjustment.** Edit the documents with this proposal, then build the code in two follow-up specs. A rollback isn't useful, since every change is small and local. The MVP scope shrinks only by custom Roles, which no story uses.

**Risk: low to medium.**
- **Kind check:** a Task whose Evidence passes today can be refused and use a budget unit. The refusal reason names the criterion and the kind, and the Degraded route stays open.
- **Restarts:** a Stage that crashes the daemon every time would relaunch without limit. A Stage is a separate process, so this is unlikely, and every relaunch is logged as `stage_restarted`.

## 4. Detailed Change Proposals

### 4.1 SPEC.md

**CAP-9** (D-R1)

OLD: `` On approval the Task gets its per-Project number, Branch and worktree and enters the queue; ``

NEW: `` The Task gets its per-Project number with its first draft; on approval it gets its Branch and worktree and enters the queue; ``

**CAP-10** (D-R2)

OLD: `` any free-text change to criteria, budget or cancellation needs `Confirm` on an Interpretation card; ``

NEW: `` any free-text change to criteria, or a free-text cancellation, needs `Confirm` on an Interpretation card; the budget changes only by the `Raise budget +2` button; ``

**CAP-11** (D-A6)

OLD: `` a Stage that was running is retried under the normal policy, never counted as a failure. ``

NEW: `` a Stage that was starting, held or running is relaunched, and the restart never counts as a failure or uses a Stage retry. ``

**CAP-13** (D-A4)

OLD: `` Implementer runs caused by findings, Triage, failed tests, missing or rejected Evidence or Integration rework each use one budget unit; ``

NEW: `` Implementer runs caused by findings, Triage, failed tests, missing or rejected Evidence, Integration rework or a raised budget each use one budget unit, so `Raise budget +2` gives exactly two runs; ``

**CAP-15** (D-A1)

OLD: `` a waiting Task shows `Queued · after #n` in `/status`. ``

NEW: `` a waiting Task shows `queued · after #n` in `/status`. ``

**CAP-18** (D-A5)

OLD: `` overrides them per Project, and adds new Roles by configuration. ``

NEW: `` and overrides them per Project. ``

OLD: `` a new Role directory is usable by name with no code change; a Unity Project ``

NEW: `` a Unity Project ``

The capability title `Role Configs and extensible Roles` becomes `Role Configs`.

**CAP-21** (D-A7)

OLD: `` A Task with any criterion lacking Evidence goes back to the Implementer and never reaches the Owner; ``

NEW: `` A Task with any criterion lacking Evidence of its Required Evidence kind, or an artifact marked Degraded in its place, goes back to the Implementer and never reaches the Owner; ``

**CAP-22**

OLD: `` The Review after a Correction opens with before/after composites against the previous Review; ``

NEW: `` The Review after a Correction that changed something visible opens with before/after Evidence against the previous Review, and the Validator rejects Evidence that lacks it; ``

**CAP-23** (D-A2)

OLD: `` each criterion is one media message; ``

NEW: `` each artifact is its own media message, and a criterion may have several; ``

**Constraints, Coordinator** (D-R2)

OLD: `` free text that changes criteria, budget or cancellation takes effect only after the Owner confirms. ``

NEW: `` free text that changes criteria or cancels a Task takes effect only after the Owner confirms. ``

**Non-goals** (D-A5), new item after `iOS for the training app.`

NEW: `` - Custom Roles beyond the five shipped ones; post-MVP. ``

The Concurrency constraint needs no edit: its list of uncounted runs never included a raised budget.

### 4.2 glossary.md

**Iteration Budget** (D-A4)

OLD: `` except Owner Corrections, Stage retries, resumes and amendments. ``

NEW: `` except Owner Corrections, Stage retries, restarts, resumes and amendments. The run that follows `Raise budget +2` counts. ``

**Review** (D-A2)

OLD: `` one Evidence message per criterion, the Demo, ``

NEW: `` one or more Evidence messages per criterion, the Demo, ``

### 4.3 EXPERIENCE.md

**Surfaces, Evidence messages** (D-A2)

OLD: `` One media message per criterion, then Demo file ``

NEW: `` One media message per artifact, at least one per criterion, then Demo file ``

**Evidence message** (D-A2, CAP-22)

OLD: `` One message per criterion: a photo, a video (≤60 s) or a before/after composite. ``

NEW: `` One message per artifact, at least one per criterion: a photo, a video (≤60 s), a before/after composite or a file. Before/after messages come first; the rest follow in criterion order. ``

**Interpretation card** (D-R2)

OLD: `` would change criteria, budget or cancellation (FR-10). ``

NEW: `` would change criteria or cancel a Task (FR-10). Free text never changes the budget. ``

**Stuck card** (D-A4)

OLD: `` `Raise budget +2` adds 2 runs to the spent budget. ``

NEW: `` `Raise budget +2` gives exactly 2 more Implementer runs, the one it starts included. ``

**Status list** (D-A1)

OLD: `` One line per Task, grouped by Needs you / Running / Queued / Done (last 5). ``

NEW: `` One line per Task, grouped by Needs you / Running / Queued / Done (last 5). After the state words, a Task from `implementing` to `verifying` shows its lap, and a Task held by a scheduler gate shows why (State Patterns). ``

**State Patterns, Running** (D-A1)

OLD: `` `⏳ #12 Rest timer · implementing (lap 2/5)`. ``

NEW: `` `⏳ #12 Rest timer · being implemented (lap 2/5)`. ``

**State Patterns, Backpressure** (D-A1)

OLD: `` `Queued · waiting on 3 open Reviews`. ``

NEW: `` `⏳ #12 Rest timer · queued · waiting on 3 open Reviews`. ``

**State Patterns, Waiting on dependency** (D-A1), and a new row after it

OLD: `` | Waiting on dependency | Status list | `Queued · after #11`. | ``

NEW:

```text
| Waiting on dependency | Status list | `⏳ #12 Rest timer · queued · after #11`, naming only the dependencies not merged yet (`after #11, #14`). |
| Waiting for another gate | Status list | After the state words: `waiting for usage window` (also on a running Task whose next Stage is held), `waiting for a free slot`, `waiting for the bootstrap Review`, `waiting for a tool another Project is using`, `Project paused`. |
```

**State Patterns, Re-review after Correction** (CAP-22)

OLD: `` Opens with before/after composites against the previous Review (FR-22). ``

NEW: `` When the change is visible, opens with before/after composites, or labelled pairs, against the previous Review (FR-22). ``

**State Patterns, new rows after `Telegram back`** (A7)

```text
| Something failed that Antipode won't fix by itself | Silent notice, once per cause; a reply to the Task's card where there is one | `⚠️ #${id} ${what}: ${reason}`, or `⚠️ ${what}: ${reason}` for a Project or a draft with no number. `${what}` is `couldn't ${action}` (`couldn't send review card`), `couldn't import ${path}`, `Recipe unreadable at ${sha7}`, or `Stage result not recorded · restart Antipode to recover`. |
| Scheduler failing | Desktop alert, once per step and error until that step works again | Mac notification `Antipode scheduler failing` · `${step} failed: ${error}. antipod.log has details.` |
```

### 4.4 DESIGN.md

**Status list** (D-A1)

OLD: `` with `${state}` in EXPERIENCE.md → State words. Every line in Needs you ``

NEW: `` with `${state}` in EXPERIENCE.md → State words, followed by ` (lap ${n}/${budget})` or ` · ${waiting reason}` where EXPERIENCE.md → State Patterns gives one. Every line in Needs you ``

### 4.5 ARCHITECTURE-SPINE.md

**AD-3, Iteration Budget** (D-A4)

OLD: `` `test_failed` or `rebase_or_revalidation_failed`. ``

NEW: `` `test_failed`, `rebase_or_revalidation_failed` or `budget_raised`. ``

**AD-4** (D-A6)

OLD: `` after `retries` failures the Coordinator emits `stage_retries_exhausted`. ``

NEW: `` after `retries` failed retries the Coordinator emits `stage_retries_exhausted`. A `failed(restart)` relaunches with the same attempt number and is not a failure here (AD-18). ``

**AD-8, ingest** (D-A7)

OLD: `` Ingest rejects a video longer than 60 s or any artifact over 50 MB with `evidence_missing` and the reason. ``

NEW: `` Ingest rejects a video longer than 60 s or any artifact over 50 MB with `evidence_missing` and the reason. It rejects in the same way a criterion with no artifact of its `required_evidence` kind, unless one of its artifacts has `degraded` set; a `composite` also satisfies `screenshot` and `render`. In a bootstrap Task `degraded` does not satisfy the kind (CAP-3). A criterion may have several artifacts. ``

**AD-8, Validator** (CAP-22)

OLD: `` The Validator reads Evidence; the Telegram adapter renders it; ``

NEW: `` The Validator reads Evidence. When the round follows a Correction, its Evidence-mode brief carries the Correction note and the previous round's Evidence, and it rejects the Evidence if the Correction changed something visible and no artifact shows it before and after. The Telegram adapter renders Evidence, before/after artifacts first (`composite`, or linked by `before_of`), then by criterion; ``

**AD-11** (D-A1, A7)

OLD: `` The failing gate is stored as `tasks.waiting_reason` for `/status`. ``

NEW: `` The failing gate is stored as `tasks.waiting_reason`, which `/status` shows. A scheduler step that throws raises one desktop alert through `Alerter` per step and error until that step succeeds again. ``

**AD-15** (D-A5)

OLD: `` The five MVP Roles ship as directories; a new directory is a new Role, usable by name from a Recipe step or transition config. ``

NEW: `` The five MVP Roles ship as directories. The Role each state runs is fixed in `transitions.ts`; custom Roles are post-MVP (Deferred). ``

**AD-18** (D-A6)

OLD: `` as `failed(restart)` and applies the retry policy (AD-4), then ``

NEW: `` as `failed(restart)` and relaunches it with the same attempt number, using no Stage retry, then ``

**Map, NFR-1** (D-A2)

OLD: `` ingest limits, one media message per criterion ``

NEW: `` ingest limits, before/after Evidence first ``

**Deferred** (D-A5), new item

NEW: `` - **Custom Roles.** A Role beyond the five needs an output schema, a place in the state machine and an event for each outcome. No MVP Project needs one. ``

### 4.6 PRD

**FR-10** (D-R2)

OLD: `` (dropping, adding or editing a criterion, or raising the budget) ``

NEW: `` (dropping, adding or editing a criterion) ``

**FR-18** (D-A5)

OLD: `` The Owner can also add Roles beyond the five MVP Roles, in configuration rather than code. ``

NEW: `` Adding Roles beyond the five MVP Roles is post-MVP. ``

**FR-28, Stuck** (D-R2)

OLD: `` raising the budget or cancelling. Intake interprets the reply (FR-10). ``

NEW: `` raising the budget or cancelling. Raising the budget is a button; Intake interprets a free-text reply (FR-10). ``

## 5. Implementation Handoff

**Scope: Moderate.** On approval the documents are edited in one commit and `sprint-status.yaml` gets two action items. The Developer builds each as one `bmad-build` spec, before story 2-18.

**A13, Coordinator and `/status`** (D-A1, D-A4, D-A6/R4, A7 string)
- `transitions.ts`: `budget_raised` joins `COUNTING_CAUSES`; `stage_failed(restart)` keeps the attempt number and never exhausts retries.
- `read-replies.ts`, `read-commands.ts`: lap and waiting reason on the `/status` line.
- `failure.ts`: drop `, using defaults`.
- Tests that pin the old behavior change: `transitions.test.ts` (`budget_raised`), `recovery.test.ts` and `daemon.test.ts` (attempt 2), `read-commands.test.ts`, `cards.test.ts`, `intake.test.ts`.

**A14, Evidence and the Correction round** (D-A3, D-A7, CAP-22)
- `evidence-ingest.ts`: the kind check, with the Degraded and bootstrap rules.
- `stages.ts`: previous Evidence in the Implementer brief after a Correction; the Correction note, previous Evidence and `before_of` links in the Validator's Evidence-mode brief. The Correction must still reach the Validator when more laps ran between it and the Review.
- `roles/evidence-producer/prompt.md` and `roles/validator/prompt.md`: the matching instructions.
- `evidence-media.ts`: before/after first.

**Success criteria**
- `/status` shows `being implemented (lap 2/5)`, `queued · after #11` and every waiting reason in 4.3.
- A Task Stuck at 5/5 gets exactly 2 Implementer runs after `Raise budget +2`.
- Ten restarts during a usage hold leave the Stage on attempt 1.
- A test log for a screencast criterion is refused unless marked Degraded, and always refused in a bootstrap.
- After a Correction with a visible change, the Review opens with before/after Evidence, and Evidence without it is rejected.
- `pnpm verify` exits 0.

A9 (hard-coded timeouts, `intake.retries`) stays a separate Owner decision.
