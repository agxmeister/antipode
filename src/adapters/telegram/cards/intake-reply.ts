import type { OutboxDraft } from '../../../core/domain/telegram.ts';
import { fit, textMessage, type CardEnv } from './card.ts';
import type { NoticeInput } from './index.ts';

/**
 * Intake's one-line answer to the Owner message a draft came from, payload `{text, target_task_id?}`: a
 * Correction reads `Sent back to #n.`, or where the Task is now (spec 1-11). The row is recorded under the
 * target Task; a reply to it is not routed to that Task and reaches Intake as new Owner text.
 */
export const INTAKE_REPLY = 'intake_reply';

export function renderIntakeReply(input: NoticeInput, env: CardEnv): OutboxDraft[] {
  const { task } = input;
  if (task === undefined) throw new Error(`notice ${INTAKE_REPLY} needs a Task`);
  const payload = input.effect.payload ?? {};
  const text = payload['text'];
  if (typeof text !== 'string' || text === '') throw new Error(`notice ${INTAKE_REPLY} has no payload.text`);
  const target = typeof payload['target_task_id'] === 'string' ? payload['target_task_id'] : task.id;
  const message = env.store
    .intakeMessagesOf(task.id)
    .filter((m) => m.sender === 'owner' && m.message_id !== null)
    .at(-1);
  return [textMessage(INTAKE_REPLY, fit((field) => field, text), { task_id: target, reply_to: message?.message_id ?? undefined })];
}
