import { INTAKE_REPLY } from '../../../core/domain/notices.ts';
import type { OutboxDraft } from '../../../core/domain/telegram.ts';
import { fit, textMessage, type CardEnv } from './card.ts';
import type { NoticeInput } from './index.ts';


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
