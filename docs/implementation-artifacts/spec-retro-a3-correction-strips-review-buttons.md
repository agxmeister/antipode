---
title: 'Retro A3: a Correction sent as a text reply strips the Review card buttons'
type: 'bugfix'
created: '2026-12-27'
status: 'done'
route: 'oneshot'
context: []
---

<frozen-after-approval reason="human-owned intent — do not modify unless human renegotiates">

## Intent

**Problem:** Epic 1 retro finding R3 (`docs/implementation-artifacts/epic-1-retro-2026-12-26.md`, action A3). A Correction can reach `in_review` without a `Request changes` tap: a text reply to the Review card, or a message naming `#n` (spec 1-14c). `in_review → implementing` on `correction` queues no card edit, so the card keeps `Accept` · `Request changes`. Every later tap answers "replaced by a newer one". If the Task then goes Stuck or is cancelled, no next Review retires the card, and the buttons stay for good.

**Approach:** The `correction` transition retires the current round's card, just as entering a new Review retires the previous one (AD-10). The card ends as it does after a tap: same text, no buttons, no new state line.

</frozen-after-approval>

## Implementation Notes

- Reuse the `retire_card` effect (`editMessageReplyMarkup` with no keyboard, `TelegramMessenger.retireCard`). No new card mode and no new copy: the tap path (`Request changes`, mode `changes`) also leaves the card with no state line.
- After a tap the card already has no buttons. The edit then gets Telegram's "message is not modified", which `sender.ts` `classify` counts as sent. The next Review's `retire_card` for the same round does the same.
- `correction` is valid only from `in_review` (not from a paused Review), so there is one place to change: `in_review.correction` in `src/core/coordinator/transitions.ts`.
- A Correction that changes criteria goes through an Interpretation card to `amended`, which already edits the card to `⏳ Amended · resuming` with no keyboard (spec 1-14c), so it needs no `retire_card`.
- The `review_round > 0` check is kept because `retire_card` requires a positive round in its schema. `in_review` is always entered from `verifying`, which sets round ≥ 1.
- Tests: `test/core/coordinator/transitions.test.ts` (the correction case now expects `retire_card` first) and `test/app/loop.test.ts` "a Correction sent as a text reply to the Review card strips its buttons…". The loop test fails without the fix (the card keeps `Accept` · `Request changes`).

## Review Triage Log

Blind Hunter, one pass:
- `!('ignored' in outcome)` is dead: `enter` returns `Applied`. **low**, patched: the guard is removed.
- The extra edit on the tap path is not tested at loop level. **low**, rejected: `sender.ts` maps "message is not modified" to sent (unit-tested in `sender.test.ts`). The existing tap-path loop test passes with the extra edit. The next Review's `retire_card` already did the same double edit before this change.
- The `#n` route is untested. **low**, rejected: targeting is Intake's job and is tested in spec 1-14c. The fix sits on the `correction` transition, which every route shares.
- No unit test for round 0. **low**, rejected: `in_review` with round 0 is unreachable. The check guards the effect schema; see the note above.
- The loop test's title says "before the next Review", but the run holds in `implementing`. **low**, patched: it is retitled.
- No test for Stuck or cancel after a Correction. **low**, rejected: the card loses its buttons at the `correction` commit, whatever follows. The loop test pins that state.
- The spec status and the sprint-status item were not done yet. **false**: bookkeeping happens at finalize.
- The `amended` path is not discussed. **low**, patched: a note was added above.
- A tapped prompt stays open when the Owner then replies to the card itself. **false**: a later reply to the prompt reaches Intake, whose `correction` is refused outside `in_review`, and the reply names the state. That path is covered by "a late Correction reply names the state".
