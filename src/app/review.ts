import { ACCEPT, REQUEST_CHANGES, UNDO_ACCEPT } from '../adapters/telegram/cards/review.ts';
import type { CallbackCommand } from '../adapters/telegram/poller.ts';
import type { Coordinator } from '../core/coordinator/coordinator.ts';

/** Toasts of the Review card buttons (EXPERIENCE Voice and Tone, Flow 2). */
export const REVIEW_TOAST = {
  accepted: 'Accepted. Integrating.',
  /** A bootstrap is never integrated (Owner decision 2026-12-04). */
  bootstrapAccepted: 'Accepted.',
  undone: 'Undone.',
} as const;

/**
 * The Review card's buttons (AD-9, AD-10): Coordinator commands bound to the state they act in and, through
 * their `callbacks` row, to the Review round. They carry no `stale` answer, so a tap that cannot act gets the
 * Review answer: on the current card where the Task is now; on an older one `This Review was replaced by a newer
 * one.` and a reply pointing at the current card. The
 * card edits are effects of the transitions (`accepted`, `undone`, `undo_expired`); the handlers only apply
 * events and return toasts. `Request changes` applies no event: it re-renders the card without buttons and
 * sends the Correction prompt, once however often it is tapped; the Task stays `in_review`.
 */
export function reviewCallbacks(coordinator: Pick<Coordinator, 'accept' | 'undoAccept' | 'requestChanges'>): Array<[string, CallbackCommand]> {
  const stale = { stale: true };
  return [
    [
      ACCEPT,
      {
        states: ['in_review'],
        handle: async ({ task }) =>
          (await coordinator.accept(task!.id)).applied ? { toast: task!.kind === 'bootstrap' ? REVIEW_TOAST.bootstrapAccepted : REVIEW_TOAST.accepted } : stale,
      },
    ],
    [
      UNDO_ACCEPT,
      {
        states: ['accept_pending'],
        handle: async ({ task }) => ((await coordinator.undoAccept(task!.id)).applied ? { toast: REVIEW_TOAST.undone } : stale),
      },
    ],
    [
      REQUEST_CHANGES,
      {
        states: ['in_review'],
        handle: async ({ task, callback }) =>
          (await coordinator.requestChanges(task!.id, callback.round ?? task!.review_round)) === 'refused' ? stale : {},
      },
    ],
  ];
}
