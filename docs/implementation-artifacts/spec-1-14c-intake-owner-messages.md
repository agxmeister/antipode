---
title: 'Owner Messages about existing Tasks: amendment, cancel, clarifying question and the Interpretation card'
type: 'feature'
created: '2026-12-09'
status: 'done'
route: 'dispatch'
review_loop_iteration: 0
baseline_commit: '4c3afde54b8849b175450e7444ad84830f449856'
context:
  - '{project-root}/docs/planning-artifacts/architecture/architecture-antipod-2026-11-05/ARCHITECTURE-SPINE.md'
  - '{project-root}/docs/planning-artifacts/ux-designs/ux-antipod-2026-11-05/EXPERIENCE.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** Intake reads an existing Task only from a Correction prompt reply, and only `correction` is applied. A reply to a Stuck or Review card, or a message naming `#9`, becomes a new draft. `amendment` and `cancel` are dropped, and an ambiguous message cannot be asked about (CAP-10, CAP-14 edit, CAP-28 Stuck replies).

**Approach:** Give Intake a target Task (reply, then `#n`), or the list of open Tasks when there is none, so it can ask one clarifying question with buttons. Intake's `amendment` (the full revised criteria) and `cancel`, with any `new_draft` alongside, become a pending Interpretation shown on an Interpretation card. `Confirm` applies them together. `Edit` asks again.

## Boundaries & Constraints

**Always:**
- Target: a reply to any bot message whose `telegram_messages.task_id` is a numbered, non-terminal Task of this Project (Draft-card replies keep today's revise path). Otherwise, exactly one `#n` token in the text naming such a Task. Otherwise none.
- The brief with a target names it (number, title, state, active criteria) and how it was chosen. It offers `correction` only for `in_review`, and also `amendment` (`criteria`: the whole revised set, `ac` kept), `cancel` and one accompanying `new_draft`. With no target, it adds the open numbered Tasks (at most 8, newest first, `#n title · state`), and Intake may ask which one.
- `amendment` gains `criteria` (the `new_draft` criterion shape). `changes` is the one-line summary shown on the card. Criteria using a kind outside the Recipe's `evidence_kinds`, or carrying `infeasible`, make the output unhandled.
- Clarifying question: an output whose `question` has quick answers, on a first message (no answer yet), sends a silent question card: the text, then one button per answer (at most 8). Nothing else from that output acts. The tap toasts `Answered.`, edits the card to `Answer: ${answer}` with no buttons, and starts a fresh Intake run on the original text with the answer. An answer `#n` naming an open Task becomes the target. A rerun never asks again: a second question is dropped. A tap on an answered question is stale.
- Pending rows: one `interpretations` row per Stage (id, kind `confirm`|`question`, target, the instructions or question, the target's contract version, status `pending`). The card goes out through `notifyOnce` keyed by the Stage, then the scratch draft is cancelled silently.
- Interpretation card: title `<b>#n</b> · understood as:`, then one line per instruction: amendment → `changes`; cancel → `Cancel #n · branch kept`; new draft → `New draft: "${title}"`. Then `Restarts #n from implementing.` when the amendment will restart the Task. Buttons `Confirm` · `Edit`. Silent.
- `Confirm` is checked against the target's state and stored version at tap time, and applies in one Coordinator call:
  - Amendment: next contract version from the criteria (current goal and title), then `amended`. In a Stage state, `stuck`, `in_review` or paused from them, the Task restarts from implementing with `budget_used = 0`. In `queued` or `waiting_on_dependencies`, or paused from them, it keeps its state (Owner decision 2026-12-09).
  - Cancel: `cancel`, or `discarded` for an `awaiting_approval` target.
  - New draft: a Task with its rows and a Draft card (the inbox `ready` path).
  - The card edits to `Confirmed`. A stale tap gets `stateToast` and the card loses its buttons.
- Refusals with no card (reply `#n is ${state} now.`): `cancel` where `cancelRefused`; `amendment` from `integrating`, `accept_pending`, `merged`, `release_failed`, or paused from `integrating` (Owner decision 2026-12-09).
- `Edit` marks the row `edited`, edits the card to `Edited`, and sends the force-reply `What should change on #n?`, whose reply targets that Task.
- `amended` into implementing commits the new contract (`commit_contract`) even from `implementing`. It closes the Review card with `⏳ Amended · resuming` when leaving `in_review` or paused from it. Stuck card closes are unchanged.
- Before implementation, `bmad-correct-course` updates AD-3 for the two Owner decisions (queued amendment keeps state; `amended` refused from `integrating`), and logs the new copy for the UX docs.

**Never:**
- No budget change by message, no new Task states, no change to `correction`'s direct path or to `/cancel`.
- No edits to committed migrations; no reading criteria from the YAML projection. No Intake run on a Confirm or Edit tap.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Stuck reply | Reply "drop criterion 2, new task for it" to #9's Stuck card | card `#9 · understood as:` / `Drop AC2` / `New draft: "…"` / `Restarts #9 from implementing.` | — |
| Confirm | `Confirm` | #9 v+1, AC2 `dropped`, implementing, budget 0, Stuck card `⏳ Amended · resuming`, new Draft card; card `Confirmed` | — |
| Review amend | Correction-prompt reply dropping AC1 on #12 `in_review` | card; on Confirm the Review card reads `⏳ Amended · resuming` | — |
| Queued amend | "#15 also needs a dark theme", #15 `queued` | card without the restart line; Confirm → v+1, still `queued` | — |
| By number | "cancel #12", #12 implementing | card `Cancel #12 · branch kept`; Confirm → `cancelled` | — |
| Refused | "cancel #9" or an amendment, #9 `integrating` | reply `#9 is being merged now.`; no card | — |
| Draft cancel | "cancel #14", #14 `awaiting_approval` | card; Confirm → Draft card Undo | — |
| Ambiguous Task | "drop the vibration", no reply or `#n`, #9 and #12 open | question with `#9 …` / `#12 …`; tap `#12` → Intake on #12 → card | — |
| Ambiguous AC | Reply "drop the old one" to #9's Stuck card | question with `AC1` / `AC2` / `AC3`; tap → card | — |
| Stale confirm | #9 changed state or version before `Confirm` | toast `#9 is … now.`; buttons removed | — |
| Edit | `Edit` | card `Edited`; force-reply `What should change on #9?` | — |
| No target | "add dark mode", no question | new draft as today | — |

## Owner decisions (2026-12-09)

- Scope kept whole (~2,900 tokens), clarifying question included.
- An amendment to a Task that has not started writes the new version and keeps it queued.
- An amendment is refused from `integrating`, like `cancel`.
- Copy: `⏳ Amended · resuming`, `Cancel #n · branch kept`, `Confirmed`, `Edited` accepted. `Answered.` reuses the Draft card toast, and `Answer: ${answer}` follows the same pattern.

</frozen-after-approval>

## Code Map

- `src/core/domain/stage-output/owner-instruction.ts:41` -- `amendment.criteria: z.array(draftCriterionSchema).min(1)`.
- `src/app/intake.ts` -- `onText` :147: target from a Task-bound reply (`input.replyTo.task_id`), else a single `#n` (`taskByNo`). Store it under a neutral source key (`target`), but keep reading the old `CORRECTION_TARGET` key. `outputHook` :187: on a scratch draft, a question → `#ask`; `amendment`/`cancel` (+ `new_draft`) → `#interpret`. Model both on `#correct` :248 (`notifyOnce`, then `{type:'cancel', stage_id}`). Put the callbacks (Confirm, Edit, answer) in a new `src/app/interpretation.ts` and register them in `daemon.ts` next to `intake.callbacks()`.
- `src/app/stages.ts:432,593-636` -- `#intakeBrief`/`renderIntakeBrief`: target with state and origin, open-Task list, the answer on a rerun, and return options by target state.
- `src/core/coordinator/coordinator.ts` -- `confirmInterpretation(id)`: one `#enqueue` that re-checks, applies `amended` with a rows callback (`writeDraft` in `drafts.ts` with the current goal and title, `questions: []`), or `cancel`/`discarded`, and marks the row. Then `createTask({ready: true, rows: writeDraft…})` for the new draft, with evidence kinds from the `main` Recipe (as `Intake.#import`).
- `src/core/coordinator/transitions.ts:259,491-511` -- `generic` `amended`: refused per the Always rule; same-state for not-started Tasks; `commit_contract` when `cause === 'amended'`; `reviewCard(id, 'amended', round)` when leaving `in_review` or paused from it. Extend the table test.
- `src/adapters/telegram/cards/review.ts:171-199` -- mode `amended`.
- New `src/adapters/telegram/cards/interpretation-card.ts` (kinds `interpretation_card`, `intake_question`) + notice registration. Follow `draft-card.ts` for callbacks and `intake-reply.ts` for the reply target. Question callbacks bind to the row id. Validity is the row's `pending` status.
- `src/adapters/telegram/cards/correction-prompt.ts` -- reused for `Edit`.
- New `src/adapters/sqlite/migrations/0015-interpretations.ts` + `index.ts`; Store port `insertInterpretation`/`getInterpretation`/`setInterpretationStatus`.
- `cancelRefused`, `UNCANCELLABLE_STATES` (`transitions.ts:86-94`), `ACTIVE_STATES` (`domain/task.ts`).
- Tests: `test/app/intake.test.ts` (fake `claude` output), `test/app/controls.test.ts` harness, transitions table test, migration tests.

## Tasks & Acceptance

**Execution:**
- [x] `bmad-correct-course` -- AD-3 (queued amendment, `integrating` refusal) and a UX-copy entry -- policy: spine changes go through it
- [x] `owner-instruction.ts`, migration 0015, store + port -- schema and `interpretations` rows -- AD-9, AD-23
- [x] `transitions.ts`, `cards/review.ts` -- `amended` rules, contract commit, Review card close -- AD-3, AD-21
- [x] `coordinator.ts` -- `confirmInterpretation` -- AD-3
- [x] `intake.ts`, `stages.ts`, `interpretation.ts`, `daemon.ts` -- targeting, brief, `#ask`, `#interpret`, callbacks
- [x] `cards/interpretation-card.ts` + registration -- cards and closes
- [x] Tests -- one per matrix row, plus: a replayed hook sends one card; a refused instruction stores no row; an out-of-Recipe amendment is unhandled; `amended` from `implementing` queues `commit_contract`; `correction` offered only for `in_review`; a rerun's second question is dropped

**Acceptance Criteria:**
- Given `pnpm build && pnpm typecheck && pnpm lint && pnpm test`, when run, then every command exits 0.

## Implementation Notes

- Correct-course: `docs/planning-artifacts/sprint-change-proposal-2026-12-09.md` edits AD-3; the copy is logged in `deferred-work.md` for the UX docs.
- The Interpretation card is recorded under the scratch draft (so it never becomes the target's card and never blocks the Draft, Stuck or Review card edits); its `Confirm` · `Edit` callbacks bind to the target Task with no `states`, so a refused tap gets `stateToast(target)` and the poller strips the card's buttons. The question message is recorded under the target when there is one (a reply to it targets that Task), else under the scratch draft.
- Interpretation rows are written by `Coordinator.recordInterpretation` (row and `notify`, deduplicated by Stage, one transaction); `settleInterpretation` marks `edited` / `answered`; `confirmInterpretation` re-checks state and version, applies the event and the new draft (`#createNow`, the body of `createTask`) in one transaction, and marks a refused row `stale`.
- The row stores the scratch draft's `config_sha` and the Recipe's `evidence_kinds` read by the hook; the new draft and the amended criteria are written against them (the core cannot read the repo at tap time).
- A clarifying question needs a first Owner message (an inbox-file draft keeps today's path, its question appended to the draft) and at least one quick answer. A tap on an answered question naming no Task only loses its buttons and toasts `Answered.`; with a target it is stale (`#n is ${state} now.`).
- Targeting: a Draft-card reply targets only once the Task left the draft states. `#n` tokens: `(?<![\w#])#(\d+)\b`, one distinct number.
- `amendment` additionally refused for draft states (outside `ACTIVE`), with the same reply. AD-9 still lists `amendment` as `(task, changes)`; the schema now also carries `criteria` (spec Code Map) — the spine line was left for the Owner.

## Spec Change Log

## Review Triage Log

Round 1 (blind-hunter, edge-case-hunter, verification-gap):

- medium · patch — `cancel` of a numbered `draft`/`discard_pending` Task gets a card and Confirm cancels it, cutting a running discard undo; `/cancel` never names those states (`controls.ts` `NOT_CANCELLABLE`).
- medium · patch — a typed reply to the Interpretation card has no target (card filed under the scratch draft); resolve through the draft's Stage interpretation.
- medium · patch — inbox-file scratch drafts get Open Tasks plus amend/cancel/question lines the hook treats as unhandled (Stage fails).
- low · patch — after `Edit` on a non-review Task, the brief says the Owner replied "after reviewing it".
- low · patch — brief renders `State: stuck, stuck`.
- low · patch — prompt does not state that `amendment`+`cancel` or `correction`+either is unhandled.
- patch (verification-gap) — no end-to-end test of `### Open Tasks` in a real brief.
- patch (verification-gap) — no test of a terminal target being refused in `#interpret`.
- patch (verification-gap) — no test that a rerun's `new_draft` + `question` leaves no open question.
- patch (verification-gap) — no test that a typed reply to a targeted question targets the Task.
- low · patch (verification-gap) — legacy `correction_of` fallback in `messageSource` untested.
- medium · defer — `amended` from `stuck` by `deps_unsatisfiable` skips the dependency gate; pre-existing transition rule.
- medium · defer — `amended` from a Project-paused Task restarts it inside a paused Project; pre-existing transition rule.
- low · reject — `#interpret` acts on the number Intake returned, not the brief's target; the card names the Task and needs Confirm.
- reject — `Cancel #n · branch kept` on a draft target: Owner-approved frozen copy.
- low · reject — open drafts offered `amendment` in the brief; the hook refuses with a visible `#n is … now.` reply.
- low · reject — `#answer` settles before `createTask`; failure needs a deleted Project or store error, fix needs a new Coordinator method.
- false — second tap on an answered targeted question toasts the state: the spec says that tap is stale.
- low · reject — staleness ignores `resume_state`; needs a long pause/resume sequence on an old card, fix adds a guard.
- low · reject — migration 0015 lacks indexes/JSON checks; payloads are zod-validated on read.
- reject — a first message's `new_draft` + quick-answer `question` sends only the question: frozen spec ("Nothing else from that output acts").
- low · reject — a rerun returning only `not_actionable` cancels silently: same as today's `not_actionable` on a new message.
- false — `Edit` on a no-longer-open target leaves the row pending: Confirm re-checks state and version and marks it stale.
- low · reject — a typed (not tapped) answer to a question carries no answer context; the rerun may ask again, visibly.

## Verification

**Commands:**
- `pnpm build && pnpm typecheck && pnpm lint && pnpm test` -- expected: all exit 0
