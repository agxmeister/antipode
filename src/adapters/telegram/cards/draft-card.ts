import { DRAFT_CARD } from '../../../core/coordinator/transitions.ts';
import { activeCriteria, openItems, openQuestions, type CriterionRow, type DraftQuestionRow } from '../../../core/domain/contract.ts';
import { ulid } from '../../../core/domain/ids.ts';
import type { Task } from '../../../core/domain/task.ts';
import type { OutboxDraft } from '../../../core/domain/telegram.ts';
import { clip, oneLine } from '../../../core/domain/text.ts';
import { escapeHtml, keyboard, NO_KEYBOARD, textMessage, visibleLength, TEXT_LIMIT, type ButtonSpec, type CardEnv, type InlineKeyboard } from './card.ts';
import type { NoticeInput } from './index.ts';

export { DRAFT_CARD };

/** Callback commands of the Draft card (AD-9: Coordinator commands, never Intake). */
export const ANSWER = 'answer';
export const USE_PROPOSAL = 'use_proposal';
export const DROP = 'drop';
export const APPROVE = 'approve';
export const DISCARD = 'discard';
export const UNDO = 'undo';

/** The discard-pending line, on the Draft card and on the `/cancel` reply that discarded the draft. */
export const DISCARD_PENDING_LINE = 'Discarded · undo within 1 min';
/**
 * Outbox kind of the `/cancel` reply that discarded a draft (spec 1-14b), sent or edited into a `Which Task?`
 * message, with its own `Undo`. Not a card (no `_card` suffix). Closed with the Draft card when the Task leaves
 * `discard_pending`: `Restored` on `undone`, `Discarded` on `undo_expired`, with no keyboard.
 */
export const DISCARD_REPLY = 'discard_reply';
export const DISCARD_REPLY_CLOSED = { restored: 'Restored', discarded: 'Discarded' } as const;

/** The `Undo` keyboard of a discard-pending draft: `UNDO`, expiring with the undo window. */
export function undoKeyboard(task: Task, env: CardEnv): InlineKeyboard {
  return keyboard(env, [[{ text: 'Undo', command: UNDO, task_id: task.id, expires_at: task.undo_expires_at }]]);
}

/** Field budgets that keep the card within one phone screen (CAP-7). */
const TITLE_MAX = 80;
const GOAL_MAX = 240;
const CRITERION_MAX = 140;
const QUESTION_MAX = 140;
const ANSWER_MAX = 60;
const NOTE_MAX = 60;
const BUTTON_MAX = 32;
/** Criteria shown; the rest are summarised on one line. */
const CRITERIA_SHOWN = 10;

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"' };

/** The card as the Owner reads it: tags removed, entities decoded. */
function plainText(html: string): string {
  return html.replace(/<[^>]*>/g, '').replace(/&(amp|lt|gt|quot);/g, (_m, name: string) => ENTITIES[name] ?? '');
}

function field(text: string, max: number): string {
  return escapeHtml(clip(oneLine(text), max));
}

function criterionLine(criterion: CriterionRow): string {
  const label = `<b>AC${criterion.ac_no}</b>`;
  if (criterion.infeasible_wanted !== null) {
    const proposed = criterion.infeasible_proposal === null ? '' : ` · proposed: ${field(criterion.infeasible_proposal, NOTE_MAX)}`;
    return `${label} ⚠️ can't evidence ${field(criterion.infeasible_wanted, NOTE_MAX)}${proposed}`;
  }
  return `${label} ${field(criterion.text, CRITERION_MAX)} · ${criterion.required_evidence}`;
}

function questionLine(question: DraftQuestionRow): string {
  return question.answer === null
    ? `❓ Q${question.q_no} ${field(question.text, QUESTION_MAX)}`
    : `Q${question.q_no} ${field(question.text, QUESTION_MAX)} · ${field(question.answer, ANSWER_MAX)}`;
}

/** The keyboard of an open draft: quick answers, then `Use proposal` · `Drop ACn`, then `Approve` (when resolved) · `Discard`. */
function openKeyboard(task: Task, criteria: readonly CriterionRow[], questions: readonly DraftQuestionRow[], resolved: boolean, env: CardEnv): InlineKeyboard {
  const rows: ButtonSpec[][] = [];
  for (const question of openQuestions(questions)) {
    if (question.quick_answers.length === 0) continue;
    rows.push(question.quick_answers.map((answer) => ({ text: clip(answer, BUTTON_MAX), command: ANSWER, task_id: task.id, args: { q_no: question.q_no, answer } })));
  }
  for (const criterion of activeCriteria(criteria)) {
    if (criterion.infeasible_wanted === null) continue;
    const row: ButtonSpec[] = [];
    if (criterion.infeasible_proposal !== null) row.push({ text: 'Use proposal', command: USE_PROPOSAL, task_id: task.id, args: { ac_no: criterion.ac_no } });
    row.push({ text: `Drop AC${criterion.ac_no}`, command: DROP, task_id: task.id, args: { ac_no: criterion.ac_no } });
    rows.push(row);
  }
  const last: ButtonSpec[] = [];
  if (resolved) last.push({ text: 'Approve', command: APPROVE, task_id: task.id });
  last.push({ text: 'Discard', command: DISCARD, task_id: task.id });
  rows.push(last);
  return keyboard(env, rows);
}

/**
 * Edits closing every open `/cancel` discard reply of `task` to `text`, with no keyboard: every reply row not
 * `failed` (pending or sent) that no non-failed close edit targets yet, so a failed close is retried by the next
 * render. A reply sent as its own message is targeted by `target_outbox_id`; one edited into `Which Task?` by that
 * message's id, since its edit row may have no `sent_message_id`. Queued in the Draft card's render transaction,
 * never inside `applyEvent` (AD-3).
 */
function closeDiscardReplies(task: Task, text: string, env: CardEnv): OutboxDraft[] {
  const rows = env.store.outboxOfTask(task.id, DISCARD_REPLY);
  const replies = rows.filter(isReply);
  const closes = rows.filter((row) => !isReply(row) && row.status !== 'failed');
  const closed = (reply: (typeof rows)[number]): boolean =>
    closes.some((close) =>
      reply.target_message_id !== null
        ? close.chat_id === reply.chat_id && close.target_message_id === reply.target_message_id && close.sequence > reply.sequence
        : close.target_outbox_id === reply.id,
    );
  return replies
    .filter((row) => row.status !== 'failed' && !closed(row))
    .map((row) => ({
      kind: DISCARD_REPLY,
      task_id: task.id,
      ...(row.target_message_id !== null ? { target_message_id: row.target_message_id } : { target_outbox_id: row.id }),
      payload: { method: 'editMessageText', params: { text: escapeHtml(text), reply_markup: NO_KEYBOARD } },
    }));
}

/** A discard reply row (it carries `Undo`), as opposed to an edit closing one. */
function isReply(row: { payload: { params: Record<string, unknown> } }): boolean {
  const markup = row.payload.params['reply_markup'] as { inline_keyboard?: unknown[] } | undefined;
  return (markup?.inline_keyboard?.length ?? 0) > 0;
}

/** `From #${source-task-id} · P${n}` under the title of a draft promoted from a Parking Lot finding (DESIGN `draft-card` item 1). */
function fromLine(task: Task, env: CardEnv): string | undefined {
  if (task.source_finding_id == null) return undefined;
  const finding = env.store.parkedFinding(task.source_finding_id);
  const source = finding === undefined ? undefined : env.store.getTask(finding.task_id);
  return finding === undefined || source?.task_no == null ? undefined : `From #${source.task_no} · P${finding.p_no}`;
}

/**
 * The Draft card (DESIGN `draft-card`), rendered from the rows: title, goal, numbered criteria with
 * their Evidence kind, questions, the `Approve after: …` line, buttons. Sent once, then edited in place
 * on every change (EXPERIENCE: never reposted). Titled `#n · title · draft` from the first draft, then
 * `#n · title` with `⏳ Queued · starts next` once approved. Discard shows `Discarded · undo within 1 min`
 * with `Undo`, then `Discarded`. A card that was never sent and is now closed renders nothing. Leaving
 * `discard_pending` also closes the `/cancel` replies that discarded the draft.
 */
export function renderDraftCard(input: NoticeInput, env: CardEnv): OutboxDraft[] {
  const { task } = input;
  if (task === undefined) throw new Error(`notice ${DRAFT_CARD} needs a Task`);
  const payload = input.effect.payload ?? {};
  const closed = typeof payload['closed'] === 'string' ? payload['closed'] : undefined;
  const replies =
    task.state === 'awaiting_approval'
      ? closeDiscardReplies(task, DISCARD_REPLY_CLOSED.restored, env)
      : task.state === 'cancelled' && closed === 'discarded'
        ? closeDiscardReplies(task, DISCARD_REPLY_CLOSED.discarded, env)
        : [];
  return [...renderCard(input, env, closed), ...replies];
}

function renderCard(input: NoticeInput, env: CardEnv, closed: string | undefined): OutboxDraft[] {
  const task = input.task as Task;
  const { store } = env;
  const contract = store.latestContract(task.id);
  const previous = store.latestCardOutbox(task.id);
  const sent = previous !== undefined && previous.status !== 'failed' ? previous : undefined;
  const payload = input.effect.payload ?? {};
  const refusal = typeof payload['refusal'] === 'string' ? payload['refusal'] : undefined;
  if (contract === undefined || task.state === 'draft') return [];
  // A later card (a Stuck card) is never overwritten with the draft, e.g. by a stale tap's redraw.
  if (previous !== undefined && previous.kind !== DRAFT_CARD) return [];
  const isOpen = task.state === 'awaiting_approval';
  const isPending = task.state === 'discard_pending';
  const isClosed = task.state === 'cancelled';
  if (isClosed && sent === undefined) return [];

  const criteria = store.criteriaOf(task.id);
  const active = activeCriteria(criteria);
  const questions = store.questionsOf(task.id);
  const title = field(task.title ?? 'Untitled', TITLE_MAX);
  const approved = !isOpen && !isPending && !isClosed && task.task_no !== null;
  // DESIGN `draft-card.titlePattern`; a draft numbered by neither `draft_ready` nor migration 0014 shows no `#`.
  const heading = task.task_no === null ? title : `#${task.task_no} · ${title}`;

  const blocks: string[][] = [];
  const from = fromLine(task, env);
  blocks.push([approved ? `<b>${heading}</b>` : `<b>${heading}</b> · draft`, ...(from === undefined ? [] : [from]), `Goal: ${field(contract.goal, GOAL_MAX)}`]);
  const criteriaBlock = active.slice(0, CRITERIA_SHOWN).map(criterionLine);
  if (active.length > CRITERIA_SHOWN) criteriaBlock.push(`… and ${active.length - CRITERIA_SHOWN} more`);
  if (criteriaBlock.length > 0) blocks.push(criteriaBlock);
  if (questions.length > 0 && !approved) blocks.push(questions.map(questionLine));

  let markup: InlineKeyboard = NO_KEYBOARD;
  const items = openItems(criteria, questions);
  if (isOpen) {
    const notes: string[] = [];
    if (items.length > 0) notes.push(`Approve after: ${items.join(' · ')}`);
    if (refusal !== undefined) notes.push(`❌ Can't approve: ${field(refusal, 200)}`);
    if (notes.length > 0) blocks.push(notes);
    markup = openKeyboard(task, criteria, questions, items.length === 0, env);
  } else if (isPending) {
    blocks.push([DISCARD_PENDING_LINE]);
    markup = undoKeyboard(task, env);
  } else if (isClosed) {
    if (closed === 'discarded') blocks.push(['Discarded']);
  } else if (approved) {
    blocks.push(['⏳ Queued · starts next']);
  }

  let html = blocks.map((block) => block.join('\n')).join('\n\n');
  if (visibleLength(html) > TEXT_LIMIT) html = escapeHtml(clip(html.replace(/<[^>]*>/g, ''), TEXT_LIMIT));
  if (isOpen) {
    // Antipode's side of the conversation, for the next Intake brief (AD-4).
    // Once per distinct text: re-renders and replays must not crowd Owner messages out of the brief window.
    const plain = plainText(html);
    const lastBot = store.intakeMessagesOf(task.id).filter((m) => m.sender === 'bot').at(-1);
    if (lastBot?.text !== plain) {
      store.insertIntakeMessage({ id: ulid(), task_id: task.id, sender: 'bot', text: plain, message_id: null, at: env.clock.now().toISOString() });
    }
  }
  if (sent === undefined) {
    return [textMessage(DRAFT_CARD, html, { task_id: task.id, reply_markup: markup })];
  }
  return [
    {
      kind: DRAFT_CARD,
      task_id: task.id,
      target_outbox_id: sent.id,
      payload: { method: 'editMessageText', params: { text: html, reply_markup: markup } },
    },
  ];
}
