import { RELEASE_FAILED, RELEASED } from '../../../core/coordinator/transitions.ts';
import type { Task } from '../../../core/domain/task.ts';
import type { OutboxDraft } from '../../../core/domain/telegram.ts';
import { oneLine } from '../../../core/domain/text.ts';
import { escapeHtml, fit, keyboard, NO_KEYBOARD, textMessage, TEXT_LIMIT, type CardEnv } from './card.ts';
import type { NoticeInput } from './index.ts';

export { RELEASED, RELEASE_FAILED };

/** Callback commands of the Release-failed notice (AD-9: Coordinator commands, never Intake). */
export const RETRY_RELEASE = 'retry_release';
export const LEAVE_IT = 'leave_it';

/** The Review card's state lines and the silent reply's text (EXPERIENCE `Review card`, Owner decisions 2026-12-03). */
export const RELEASE_LINES = {
  released: (label: string | undefined) => (label === undefined ? '📦 Released' : `📦 Released ${escapeHtml(label)}`),
  releasedReply: (label: string | undefined) => (label === undefined ? '📦 Released.' : `📦 Released as ${escapeHtml(label)}.`),
  merged: '✅ Merged · no release step',
  failed: '❌ Merged · release failed',
  left: '✅ Merged · not released',
  retrying: '⏳ Retrying release',
  leftNotice: 'Left unreleased',
} as const;

function numbered(input: NoticeInput, kind: string): { task: Task; taskNo: number } {
  const { task } = input;
  if (task === undefined || task.task_no === null) throw new Error(`notice ${kind} needs a numbered Task`);
  return { task, taskNo: task.task_no };
}

/** The label of a `release_done`, when the payload has one. */
export function labelOf(payload: Record<string, unknown> | undefined): string | undefined {
  const label = payload?.['label'];
  return typeof label === 'string' && label !== '' ? label : undefined;
}

/** The Task's Review card as sent in its current round: the silent reply goes under it (UJ-2). */
function cardMessageId(task: Task, env: CardEnv, fallback: number | undefined): number | undefined {
  return env.store.latestCardOutbox(task.id, task.review_round)?.sent_message_id ?? fallback;
}

/**
 * The silent reply to the Review card when a Task is released (EXPERIENCE `Review card`, UJ-2):
 * `📦 Released as <label>.`, `📦 Released.` with no label, or `✅ Merged · no release step`.
 */
export function renderReleased(input: NoticeInput, env: CardEnv): OutboxDraft[] {
  const { task } = numbered(input, RELEASED);
  const payload = input.effect.payload;
  const text = payload?.['no_release_step'] === true ? RELEASE_LINES.merged : RELEASE_LINES.releasedReply(labelOf(payload));
  return [textMessage(RELEASED, text, { task_id: task.id, reply_to: cardMessageId(task, env, input.replyTo) })];
}

/**
 * The loud Release-failed notice (EXPERIENCE State Patterns): `❌ #n merged · release failed: <reason>. Main
 * not rolled back.` with `Retry release` · `Leave it`, replying to the Review card. `mode: retrying` and
 * `mode: left` edit the newest such notice in place, without buttons: `⏳ Retrying release`, `Left unreleased`.
 */
export function renderReleaseFailed(input: NoticeInput, env: CardEnv): OutboxDraft[] {
  const { task, taskNo } = numbered(input, RELEASE_FAILED);
  const payload = input.effect.payload ?? {};
  const mode = payload['mode'];
  if (mode === 'retrying' || mode === 'left') {
    const chatId = env.store.getProject(task.project_id)?.telegram_chat_id;
    const sent =
      chatId === null || chatId === undefined
        ? undefined
        : env.store
            .outboxOfChat(chatId)
            .filter((row) => row.task_id === task.id && row.kind === RELEASE_FAILED && row.payload.method === 'sendMessage' && row.status !== 'failed')
            .at(-1);
    if (sent === undefined) return [];
    const text = mode === 'retrying' ? RELEASE_LINES.retrying : RELEASE_LINES.leftNotice;
    return [{ kind: RELEASE_FAILED, task_id: task.id, target_outbox_id: sent.id, payload: { method: 'editMessageText', params: { text, reply_markup: NO_KEYBOARD } } }];
  }
  const reason = typeof payload['reason'] === 'string' && payload['reason'] !== '' ? payload['reason'] : 'unknown';
  const html = fit((field) => `❌ #${taskNo} merged · release failed: ${field}. Main not rolled back.`, oneLine(reason), TEXT_LIMIT);
  const markup = keyboard(env, [
    [
      { text: 'Retry release', command: RETRY_RELEASE, task_id: task.id },
      { text: 'Leave it', command: LEAVE_IT, task_id: task.id },
    ],
  ]);
  return [textMessage(RELEASE_FAILED, html, { task_id: task.id, reply_to: cardMessageId(task, env, input.replyTo), reply_markup: markup })];
}
