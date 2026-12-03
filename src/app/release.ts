import { LEAVE_IT, RETRY_RELEASE } from '../adapters/telegram/cards/release.ts';
import type { CallbackCommand } from '../adapters/telegram/poller.ts';
import type { Coordinator } from '../core/coordinator/coordinator.ts';

/** Toasts of the Release-failed notice's buttons (EXPERIENCE Interaction Primitives: every tap gets one). */
export const RELEASE_TOAST = {
  retrying: 'Retrying release.',
  left: 'Left unreleased.',
} as const;

/**
 * The Release-failed notice's buttons (AD-9, AD-10): Coordinator commands bound to state `release_failed`.
 * A tap that cannot act gets `#n is ${state} now.` and the notice loses its buttons (EXPERIENCE Stale
 * button). The notice and card edits are effects of the transitions (`retry_release`, `leave_it`).
 */
export function releaseCallbacks(coordinator: Pick<Coordinator, 'retryRelease' | 'leaveIt'>): Array<[string, CallbackCommand]> {
  // The notice is not a card: a stale tap redraws nothing and only strips its buttons.
  const base = { states: ['release_failed'] as const, stale: { redraw: () => false } };
  const stale = { stale: true };
  return [
    [RETRY_RELEASE, { ...base, handle: async ({ task }) => ((await coordinator.retryRelease(task!.id)).applied ? { toast: RELEASE_TOAST.retrying } : stale) }],
    [LEAVE_IT, { ...base, handle: async ({ task }) => ((await coordinator.leaveIt(task!.id)).applied ? { toast: RELEASE_TOAST.left } : stale) }],
  ];
}
