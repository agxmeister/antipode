import { ONBOARDING_BLOCKED } from './task.ts';

// Every `notice_kind` of a `notify` effect: the core and `app/` queue them, the Telegram adapter renders each.

/** The Draft card, rendered from the rows; sent once, then edited in place. Payload `{refusal?, closed?}`. */
export const DRAFT_CARD = 'draft_card';
/** Intake gave up on a draft: `👀` becomes `👎` with `Couldn't process that — send it again.` (AD-10). */
export const INTAKE_FAILED = 'intake_failed';
/**
 * The loud Stuck card (DESIGN `stuck-card`), sent on every entry to `stuck` with payload `{reason}`.
 * Later renders edit that card: `{mode: 'confirm' | 'restore'}` swaps its buttons, `{closed: 'raised', amount}`,
 * `{closed: 'cancelled' | 'paused' | 'amended'}` replace them with a state line.
 */
export const STUCK_CARD = 'stuck_card';
/**
 * The Review group (AD-10, DESIGN `review-card`), sent once per round on entry to `in_review` from
 * `verifying`, payload `{round}`: one silent media message per current Evidence row, the Demo, then the
 * loud Review card.
 */
export const REVIEW = 'review';
/**
 * An in-place edit of a round's Review card, payload `{mode, round}`: `accepted` (state line and `[Undo]`),
 * `restore` (Row 1 back), `settled` (state line, no keyboard), `changes` (no keyboard, then the
 * Correction prompt), `paused` (`⏸ Paused by you`, no keyboard), `cancelled` (`Cancelled · branch kept`,
 * no keyboard), `amended` (`⏳ Amended · resuming`, no keyboard).
 */
export const REVIEW_CARD = 'review_card';
/**
 * The silent reply to the Review card when a Task is released (EXPERIENCE `Review card`), payload
 * `{label?}` after a `release` step, `{no_release_step: true}` when the Recipe declares none.
 */
export const RELEASED = 'released';
/**
 * The loud Release-failed notice (EXPERIENCE State Patterns), payload `{reason}` with `Retry release` ·
 * `Leave it`; later renders edit it: `{mode: 'retrying' | 'left'}`.
 */
export const RELEASE_FAILED = 'release_failed';
/**
 * The loud Onboarding-blocked notice (EXPERIENCE State Patterns, AD-13), sent when a bootstrap's first
 * `test_failed`, `evidence_missing` or `stage_retries_exhausted` cancels it. Payload `{step}` for the failed
 * Recipe step (`test`, or `evidence` with the `stage_id` whose latest run it was), whose log follows as a
 * document; or `{role, reason, detail}` of the Stage failure when no step run failed.
 */
export const ONBOARDING_BLOCKED_NOTICE = ONBOARDING_BLOCKED;
/** Usage-window notices of a held Task (AD-3): the wait, once per pause plus one late update, and the end of it. */
export const USAGE_WINDOW_WAIT = 'usage_window_wait';
export const USAGE_WINDOW_RESUMED = 'usage_window_resumed';
/**
 * A Parking Lot finding's message after a tap (CAP-33, spec 1-17), payload `{finding_id, chat_id, message_id}`: the
 * tapped message, edited to the finding's state read from the rows (`→ Drafting`, `→ Drafted #n`, `→ Not drafted`,
 * `Dismissed`); with `→ Not drafted` the finding is open again and the message gets `→ Task` · `Dismiss` back. Its
 * `task_id` is the finding's Task. A tap on a Review card is shown by the card's own redraw instead.
 */
export const PARKED_FINDING = 'parked_finding';
/**
 * Intake's one-line answer to the Owner message a draft came from, payload `{text, target_task_id?}`: a
 * Correction reads `Sent back to #n.`, or where the Task is now (spec 1-11). The row is recorded under the
 * target Task; a reply to it is not routed to that Task and reaches Intake as new Owner text.
 */
export const INTAKE_REPLY = 'intake_reply';
/**
 * The Interpretation card (EXPERIENCE `Interpretation card`, spec 1-14c), payload `{interpretation_id}`: what
 * Intake understood an Owner Message about an existing Task as, with `Confirm` · `Edit`. Recorded under the
 * scratch draft the Intake Stage ran in, never under the target, so it is never the target's card. Silent.
 */
export const INTERPRETATION_CARD = 'interpretation_card';
/**
 * Intake's clarifying question (EXPERIENCE State Patterns `Ambiguous Owner Message`), payload `{interpretation_id}`:
 * the question with one button per quick answer. Recorded under the target Task when there is one, so a reply to
 * it targets that Task; not a card (no `_card` suffix). Silent.
 */
export const INTAKE_QUESTION = 'intake_question';
/**
 * A failure that would otherwise reach only the log (AGENTS.md, spine Errors; retro A7). Silent: the loud
 * kinds of AD-10 are a closed list. Payload `{what, reason}`.
 */
export const FAILURE = 'failure';
