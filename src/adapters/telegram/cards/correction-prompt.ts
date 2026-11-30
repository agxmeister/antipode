import type { OutboxDraft } from '../../../core/domain/telegram.ts';

/**
 * The outbox kind of the Correction prompt. A reply to it is a Correction of its Task: Intake reads it
 * with that Task as the target (EXPERIENCE `Correction prompt`).
 */
export const CORRECTION_PROMPT = 'correction_prompt';

/** `What should change on #n?` as a force-reply, no buttons (DESIGN `Correction prompt`). */
export function correctionPrompt(taskId: string, taskNo: number, round: number): OutboxDraft {
  return {
    kind: CORRECTION_PROMPT,
    task_id: taskId,
    round,
    payload: { method: 'sendMessage', params: { text: `What should change on #${taskNo}?`, reply_markup: { force_reply: true } } },
  };
}
