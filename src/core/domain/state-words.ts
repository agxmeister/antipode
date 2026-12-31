import type { Task, TaskState } from './task.ts';

/**
 * How a Task's state reads to the Owner (EXPERIENCE.md → Voice and Tone → State words): after "is", never
 * the internal name. The one source for `${state}`.
 */
export const STATE_WORDS: Readonly<Record<TaskState, string>> = {
  draft: 'being revised',
  awaiting_approval: 'waiting for your approval',
  discard_pending: 'discarded · undo open',
  queued: 'queued',
  waiting_on_dependencies: 'waiting on dependencies',
  implementing: 'being implemented',
  testing: 'being tested',
  validating: 'being validated',
  triage: 'deciding the next step',
  evidencing: 'collecting Evidence',
  verifying: 'checking Evidence',
  in_review: 'ready for review',
  accept_pending: 'accepted · undo open',
  integrating: 'being merged',
  merged: 'merged, releasing',
  release_failed: 'merged, release failed',
  released: 'released',
  cancelled: 'cancelled',
  stuck: 'stuck',
  paused: 'paused',
};

/** The stale answer of a non-Review card (EXPERIENCE.md → Stale button): where the Task is now, in State words. */
export function stateToast(task: Task): string {
  const state = STATE_WORDS[task.state];
  // A Task without a number has no card or control to tap; the fallback only keeps the copy whole.
  return task.task_no === null ? `This Task is ${state} now.` : `#${task.task_no} is ${state} now.`;
}
