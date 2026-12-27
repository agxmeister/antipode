import type { Effect } from '../../../core/domain/effects.ts';
import type { OutboxDraft } from '../../../core/domain/telegram.ts';
import { escapeHtml, fit, textMessage } from './card.ts';
import type { NoticeInput } from './index.ts';

/**
 * A failure that would otherwise reach only the log (AGENTS.md, spine Errors; retro A7). Silent: the loud
 * kinds of AD-10 are a closed list. Payload `{what, reason}`.
 */
export const FAILURE = 'failure';

/** `what` of a Stage or release whose outcome could not be written; it stays stalled until boot recovery (AD-18). */
export const RESULT_NOT_RECORDED = 'Stage result not recorded · restart Antipode to recover';

/** `what` of an inbox file whose import threw; it is offered again at every scan. */
export function importFailed(path: string): string {
  return `couldn't import ${path}`;
}

/** `what` of a Recipe that cannot be read or is invalid at `sha`, where defaults stand in for it. */
export function recipeUnreadable(sha: string): string {
  return `Recipe unreadable at ${sha.slice(0, 7)}, using defaults`;
}

function words(name: string): string {
  return name.replaceAll('_', ' ');
}

/** `what` of a failed effect, which never runs again: `couldn't send review card`, `couldn't start the triage Stage`. */
export function effectFailed(effect: Effect): string {
  switch (effect.kind) {
    case 'notify':
      return `couldn't send ${words(effect.notice_kind)}`;
    case 'start_stage':
      return `couldn't start the ${effect.role} Stage`;
    default:
      return `couldn't ${words(effect.kind)}`;
  }
}

/**
 * `⚠️ #12 ${what}: ${reason}`, or `⚠️ ${what}: ${reason}` for a Project or a draft that has no number yet
 * (Owner decision 2026-12-27).
 */
export function renderFailure(input: NoticeInput): OutboxDraft[] {
  const { task } = input;
  const { what, reason } = input.effect.payload ?? {};
  if (typeof what !== 'string' || typeof reason !== 'string') throw new Error(`notice ${FAILURE} needs payload.what and payload.reason`);
  const prefix = task === undefined || task.task_no === null ? '⚠️ ' : `⚠️ #${task.task_no} `;
  const html = fit((field) => `${prefix}${escapeHtml(what)}: ${field}`, reason);
  return [textMessage(FAILURE, html, { task_id: task?.id ?? null, reply_to: input.replyTo })];
}
