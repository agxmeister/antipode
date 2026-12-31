import { titleFromGoal } from '../../../core/domain/contract.ts';
import { confirmPayloadSchema, questionPayloadSchema, type InterpretationRow } from '../../../core/domain/interpretation.ts';
import type { OutboxDraft } from '../../../core/domain/telegram.ts';
import { clip, oneLine } from '../../../core/domain/text.ts';
import { escapeHtml, keyboard, NO_KEYBOARD, textMessage, visibleLength, TEXT_LIMIT, type ButtonSpec, type CardEnv } from './card.ts';
import type { NoticeInput } from './index.ts';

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

/** Callback commands (AD-9: Coordinator commands, never Intake); each binds to its `interpretations` row. */
export const INTERPRETATION_CONFIRM = 'interpretation_confirm';
export const INTERPRETATION_EDIT = 'interpretation_edit';
export const INTAKE_ANSWER = 'intake_answer';

/** At most this many quick-answer buttons on a question (spec 1-14c). */
export const MAX_QUICK_ANSWERS = 8;

/** Owner-facing copy (spec 1-14c, Owner decisions 2026-12-09). */
export const INTERPRETATION_COPY = {
  title: (taskNo: number) => `<b>#${taskNo}</b> · understood as:`,
  cancel: (taskNo: number) => `Cancel #${taskNo} · branch kept`,
  /** `title` already escaped. */
  newDraft: (title: string) => `New draft: "${title}"`,
  restarts: (taskNo: number) => `Restarts #${taskNo} from implementing.`,
  confirmed: 'Confirmed',
  edited: 'Edited',
  answer: (answer: string) => `Answer: ${answer}`,
} as const;

const LINE_MAX = 200;
const TITLE_MAX = 80;
const BUTTON_MAX = 32;
const QUESTION_MAX = 1_000;

function field(text: string, max: number): string {
  return escapeHtml(clip(oneLine(text), max));
}

function interpretationOf(input: NoticeInput, env: CardEnv, kind: string): InterpretationRow {
  const id = input.effect.payload?.['interpretation_id'];
  const row = typeof id === 'string' ? env.store.getInterpretation(id) : undefined;
  if (row === undefined) throw new Error(`notice ${kind} has no known payload.interpretation_id`);
  return row;
}

/** `#n · understood as:`, one line per instruction, the restart line, then `Confirm` · `Edit`; a reply to the Owner's message. */
export function renderInterpretationCard(input: NoticeInput, env: CardEnv): OutboxDraft[] {
  const row = interpretationOf(input, env, INTERPRETATION_CARD);
  const payload = confirmPayloadSchema.parse(row.payload);
  const target = row.target_task_id === null ? undefined : env.store.getTask(row.target_task_id);
  if (target === undefined || target.task_no === null) throw new Error(`notice ${INTERPRETATION_CARD} needs a numbered target`);
  const taskNo = target.task_no;
  const lines = [INTERPRETATION_COPY.title(taskNo)];
  for (const instruction of payload.instructions) {
    if (instruction.kind === 'amendment') lines.push(field(instruction.changes, LINE_MAX));
    else if (instruction.kind === 'cancel') lines.push(escapeHtml(INTERPRETATION_COPY.cancel(taskNo)));
    else if (instruction.kind === 'new_draft') lines.push(INTERPRETATION_COPY.newDraft(field(instruction.title ?? titleFromGoal(instruction.goal), TITLE_MAX)));
  }
  let html = lines.join('\n');
  if (payload.restarts) html += `\n\n${escapeHtml(INTERPRETATION_COPY.restarts(taskNo))}`;
  if (visibleLength(html) > TEXT_LIMIT) html = escapeHtml(clip(html.replace(/<[^>]*>/g, ''), TEXT_LIMIT));
  const args = { interpretation_id: row.id };
  const markup = keyboard(env, [
    [
      { text: 'Confirm', command: INTERPRETATION_CONFIRM, task_id: target.id, args },
      { text: 'Edit', command: INTERPRETATION_EDIT, task_id: target.id, args },
    ],
  ]);
  return [textMessage(INTERPRETATION_CARD, html, { task_id: row.draft_id, reply_to: payload.message_id ?? undefined, reply_markup: markup })];
}

/** The question, then one button per quick answer (at most `MAX_QUICK_ANSWERS`), one per row; a reply to the Owner's message. */
export function renderIntakeQuestion(input: NoticeInput, env: CardEnv): OutboxDraft[] {
  const row = interpretationOf(input, env, INTAKE_QUESTION);
  const payload = questionPayloadSchema.parse(row.payload);
  const rows: ButtonSpec[][] = payload.question.quick_answers
    .slice(0, MAX_QUICK_ANSWERS)
    .map((answer) => [{ text: clip(answer, BUTTON_MAX), command: INTAKE_ANSWER, task_id: row.target_task_id, args: { interpretation_id: row.id, answer } }]);
  return [
    textMessage(INTAKE_QUESTION, field(payload.question.text, QUESTION_MAX), {
      task_id: row.target_task_id ?? row.draft_id,
      reply_to: payload.message_id ?? undefined,
      reply_markup: keyboard(env, rows),
    }),
  ];
}

/** The tapped card or question edited to its closing line, `Confirmed`, `Edited` or `Answer: …`, with no buttons. */
export function interpretationClosedEdit(kind: typeof INTERPRETATION_CARD | typeof INTAKE_QUESTION, taskId: string | null, messageId: number, text: string): OutboxDraft[] {
  return [{ kind, task_id: taskId, target_message_id: messageId, payload: { method: 'editMessageText', params: { text: escapeHtml(text), reply_markup: NO_KEYBOARD } } }];
}
