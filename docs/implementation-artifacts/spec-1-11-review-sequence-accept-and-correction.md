---
title: 'Review sequence, Accept and Correction'
type: 'feature'
created: '2026-11-30'
status: 'ready-for-dev'
baseline_commit: '9967b8cdf88418ab2b62be354a6110bad6f09e18'
route: 'dispatch'
review_loop_iteration: 0
context:
  - '{project-root}/docs/planning-artifacts/architecture/architecture-antipod-2026-11-05/ARCHITECTURE-SPINE.md'
  - '{project-root}/docs/planning-artifacts/ux-designs/ux-antipod-2026-11-05/EXPERIENCE.md'
  - '{project-root}/docs/planning-artifacts/ux-designs/ux-antipod-2026-11-05/DESIGN.md'
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** A Task reaches `in_review` and the Owner sees nothing. No Evidence messages, Demo or Review card are sent. `Accept`, `Undo` and `Request changes` do not exist. A Correction has no route to the Implementer, and the Stuck card does not resend the last Evidence (CAP-24, CAP-26, CAP-27, CAP-28 Correction; AD-10).

**Approach:** Entering `in_review` from `verifying` queues one Review group in a single outbox transaction: one silent media message per current-round Evidence row, then the Demo, then the loud Review card. Card buttons are Coordinator commands bound to `in_review` and the round. `accepted`, `undone` and `undo_expired` edit the card in place. `Request changes` sends a force-reply. Intake interprets the reply, and its `correction` instruction applies `correction{note}`. The next Implementer brief carries that note.

## Boundaries & Constraints

**Always:**
- Review order and copy follow DESIGN.md:
  - One Evidence message per row, ordered by `AC<n>`, then row order. Never an album. `sendPhoto` for `screenshot|composite|render`, `sendVideo` for `screencast`, `sendDocument` otherwise.
  - Caption `<b>#n · ACn</b> ✅ caption`. A Degraded row reads `⚠️ caption · degraded: reason`. Captions are clipped to 1024 characters.
  - Then the round's Demo, if it has one: `sendDocument` with the caption `Demo · what_to_try`. Over 50 MB, a text message `Demo · what_to_try · file too large, not sent` instead.
  - Then `review_card`.
- Demo production:
  - When the Recipe declares `demo`, the Evidence Producer may run `antipod step <demo.step>`.
  - Its output gains an optional `demo: {name, what_to_try} | null`, which is null when the Task changes nothing the Owner can try.
  - Ingest resolves `name` the same way it resolves Evidence and checks it is a regular file. It applies no size or duration check, so the over-50 MB case reaches the caption.
  - The file is copied immutably to `r<round>/demo-<id>.<ext>`, and its `demos` row (migration 0011) is written in the `evidence_produced` transaction. A repeat in the same round supersedes the earlier row.
  - The Validator does not judge the Demo.
- Review card:
  - Title `<b>#n · title</b>`, followed by `Changed: …` from round 2 on. That line is the first line of the latest Implementer `done` summary.
  - One-line summary: the contract `goal`. Then the criteria strip `AC1 ✅ AC2 ⚠️`. A criterion shows `⚠️` when any of its rows is degraded.
  - `🅿️ Pn finding` lines for the Task's `parked` Parking Lot rows.
  - At most 5 prose lines. A block that does not apply is omitted.
  - Row 1 is `Accept` · `Request changes`, each a `callbacks` row with `round = review_round`.
- Accept:
  - Toast `Accepted. Integrating.`
  - The card gets the state line `✅ Accepted · integrating` and the keyboard `[Undo]`, whose callback has `expires_at = undo_expires_at`.
  - `undone` restores the text and the Row 1 keyboard in the same round, with toast `Undone.`
  - `undo_expired` removes the keyboard.
  - A `resume` back into `in_review` restores the Review keyboard.
- `Request changes` removes the keyboard and sends the force-reply `What should change on #n?` (kind `correction_prompt`, with `task_id` and `round`). The Task stays `in_review`.
- Correction:
  - A reply to a `correction_prompt` starts Intake like any Owner text. Its brief also names the target Task: `#n`, title and active criteria.
  - A `correction{task, note}` instruction for a Task of this Project in `in_review` applies `correction{note}`. The scratch draft is cancelled silently, and the reply `Sent back to #n.` goes to the Owner message.
  - If the target is not `in_review`, the draft is cancelled and the reply is `#n is ${state} now.`
- `correction` carries `note` (min 1). `lastLapOf` returns it, and the Implementer brief gets the line `Correction from the Owner: note`. It uses no budget unit (already true).
- On entry to `stuck`, the newest non-superseded round's Evidence is sent as silent media before the Stuck card, in the same outbox group. Nothing is sent when there are no rows.
- Every new `notice_kind` has a template. A `notify` with an unregistered kind fails the effect with `no template` (test closes the 1-4 deferred item).

**Never:**
- No Parking Lot buttons (1-17), no cost line (1-16), no Interpretation card (1-14).
  - Until 1-14, an `amendment` from a Correction reply stays unhandled: `stage_failed(unhandled_output)`, then `❌`.
- No Integration or Release work, and no `Re-review:` line (1-12). No `/evidence` (1-15).
- The Telegram adapter draws nothing. Composites come only from the Evidence Producer.
- Never edit committed migrations 0001–0010.

## I/O & Edge-Case Matrix

| Scenario | Input / State | Expected Output / Behavior | Error Handling |
|----------|--------------|---------------------------|----------------|
| Review | `verifying` → `evidence_verified`, 2 rows | 2 silent media, then the loud card with buttons | — |
| Degraded | A row with `degraded` | `⚠️` and reason in caption, `⚠️` in strip | — |
| Accept | Tap `Accept` in `in_review` | `accept_pending`, toast, card shows `[Undo]` | — |
| Undo | Tap `Undo` within 10 s | `in_review`, same round, Review keyboard back | Expired: stale toast |
| Expire | 10 s pass | `integrating`, card keeps state line, no keyboard | — |
| Old round | Tap on a round-1 card in round 2 | `This Review was replaced by a newer one.` | — |
| Request changes | Tap | Keyboard removed, force-reply sent, still `in_review` | — |
| Correction | Reply "make timer bigger" | `implementing`, budget unchanged, brief has note, `Sent back to #n.` | — |
| Late reply | Reply after Accept | Draft cancelled, `#n is accepted · undo open now.` | — |
| Stuck | Task with round-2 rows goes `stuck` | Media of those rows, then the Stuck card | No rows: card only |
| Demo | Producer returns `demo` | Document after the media, before the card | — |
| Big Demo | 60 MB Demo | Text `Demo · … · file too large, not sent` | — |
| No Demo | `demo: null` or no Recipe `demo` | No Demo message | — |

## Owner decisions (2026-11-30)

- **Demo.** The Evidence Producer makes the Demo and reports `demo: {name, what_to_try}`, stored in a `demos` table (migration 0011). This extends `EvidenceOutput`, which spine AD-8 does not mention.
- **Summary.** The card summary is the contract goal. `Changed:` is the first line of the latest Implementer `done` summary.
- **Scope.** One spec. The Owner kept it whole over the 1600-token target.

</frozen-after-approval>

## Code Map

- `src/core/domain/events.ts:74` -- `correction` becomes `{type, note}`
- `src/core/coordinator/transitions.ts` `enter` -- `in_review` via `evidence_verified`: `notify review` (the full group). `accept_pending`: `notify review_card {mode:'accepted'}`. `in_review` via `undone`/`resume`: `{mode:'restore'}`. Exit of `accept_pending` by `undo_expired`: `{mode:'settled'}`. `stuck` payload gains nothing; the renderer adds media. Update the table test in `test/core/coordinator/transitions.test.ts`
- `src/core/domain/loop.ts:109` `lastLapOf` -- carry the `correction` note from `stage_events.payload`. `src/app/stages.ts:703` `renderLoopBrief` adds the line
- `src/adapters/telegram/cards/review.ts` (new) -- `renderReview` (media rows plus card), `renderReviewCard` edits that reuse `latestCardOutbox`, as `stuck-card.ts` does. `cards/evidence-media.ts` (new) turns an Evidence row into a media draft (`{file_path}` under the data dir), shared with the Stuck path. `cards/correction-prompt.ts` (new) uses `force_reply: true`
- `src/adapters/telegram/cards/stuck-card.ts` `renderStuckCard` fresh branch -- prepend media drafts. Needs an Evidence row reader in `CardEnv` or the `Store` port (`evidenceOf` already exists in `ports/evidence-store.ts`)
- `src/adapters/telegram/messenger.ts:115` -- `registerNotice` for `review` and `review_card`. The data dir path must reach the media renderer through options
- `src/app/review.ts` (new) -- callbacks `accept`, `undo_accept`, `request_changes`, `states` and round-bound like `src/app/stuck.ts`. No `stale`, so the poller's Review answer applies. Wired in `src/app/daemon.ts:221-226`
- `src/core/coordinator/coordinator.ts` -- `accept`, `undoAccept` and `correct(taskId, note)` wrappers next to `raiseBudget` and `cancelTask`
- `src/app/intake.ts:118` `onText` -- a reply to `correction_prompt` records the target in the scratch draft's source. `outputHook` (:160) handles `correction` (target by `task_no` in this Project) and cancels the scratch draft. `stages.ts:381` `#intakeBrief` adds the target block. `roles/intake/prompt.md` covers a Correction reply
- `src/core/domain/telegram.ts:93` -- `REVIEW_SEQUENCE_KINDS` gains `demo` (exists) and `review_card`. `LOUD_KINDS` already lists `review_card`
- Demo:
  - `src/adapters/sqlite/migrations/0011-demos.ts` (new), registered in `migrations/index.ts`: `demos(id, task_id, round, path, bytes, what_to_try, stage_id, superseded, created_at)`, with the same immutability triggers as 0010.
  - `src/core/domain/stage-output/evidence.ts`: optional `demo`.
  - `src/core/coordinator/evidence-ingest.ts`: resolve the Demo name.
  - `src/app/evidence.ts`: copy and insert the row.
  - `src/core/ports/evidence-store.ts` and `src/adapters/sqlite/evidence-store.ts`: `insertDemo`, `demoOf(taskId, round)`, and `sweepOrphans` covering Demo files.
  - `roles/evidence-producer/prompt.md`: the Demo instructions.
- Tests: `test/app/loop.test.ts` (extend past `in_review`), the grammY transformer helpers used by `test/app/stuck*.test.ts`, and `test/adapters/telegram/*`

## Tasks & Acceptance

**Execution:**
- [ ] `events.ts`, `transitions.ts`, `loop.ts`, `coordinator.ts` -- the `correction` note, Review notify effects, wrappers, table test -- AD-3
- [ ] `cards/review.ts`, `cards/evidence-media.ts`, `cards/correction-prompt.ts`, `stuck-card.ts`, `messenger.ts` -- Review group, card edits, Stuck media -- AD-10
- [ ] `src/app/review.ts`, `daemon.ts` -- buttons and wiring -- AD-9, AD-10
- [ ] `intake.ts`, `stages.ts`, `roles/intake/prompt.md` -- Correction targeting, the hook, the Implementer note line -- AD-9, AD-21
- [ ] `migrations/0011-demos.ts`, `stage-output/evidence.ts`, `evidence-ingest.ts`, `app/evidence.ts`, `evidence-store`, `roles/evidence-producer/prompt.md` -- Demo output, ingest and row -- AD-8
- [ ] `test/**` -- one test per matrix row, plus an unregistered `notice_kind` test

**Acceptance Criteria:**
- Given the scripted fake `claude` loop of 1-10, when an approved Task reaches `in_review`, then the transformer records, in order, one silent media call per Evidence row and then one loud `sendMessage` card with `Accept` · `Request changes`.
- Given that Review, when the Owner taps `Request changes`, replies with a note, and the fake Intake returns `correction`, then the Task re-enters `implementing` with `budget_used` unchanged. The Implementer brief contains the note, and the second Review's card has a `Changed:` line while the round-1 card has no buttons.
- Given `pnpm build && pnpm typecheck && pnpm lint && pnpm test`, when run, then every command exits 0.

## Implementation Notes

## Spec Change Log

## Review Triage Log

## Design Notes

- Decided: a Correction reply goes through a scratch Intake draft, the same path as any other Owner text (AD-9: Intake is the only interpreter). The scratch draft is cancelled silently once the instruction applies, as `not_actionable` already does.
- Decided: the Accept and Undo edits are `notify review_card` effects from `transitions.ts`, so they are committed with the state (AD-3) and replayed after a crash. The callback handlers only apply events and return toasts.

## Verification

**Commands:**
- `pnpm build && pnpm typecheck && pnpm lint && pnpm test` -- expected: all exit 0
