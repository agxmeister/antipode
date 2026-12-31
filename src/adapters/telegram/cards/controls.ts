import type { Task } from '../../../core/domain/task.ts';
import type { OutboxDraft } from '../../../core/domain/telegram.ts';
import { clip, oneLine } from '../../../core/domain/text.ts';
import { escapeHtml, keyboard, NO_KEYBOARD, textMessage, type CardEnv, type InlineKeyboard } from './card.ts';
import { DISCARD_PENDING_LINE, DISCARD_REPLY, undoKeyboard } from './draft-card.ts';

/**
 * Outbox kinds of the Owner controls (`/pause`, `/resume`, `/cancel`). They are replies queued directly,
 * never Coordinator notices, and none ends in `_card`, so none is ever a Task's card (AD-10). All are silent.
 */
export const CONTROL_REPLY = 'control_reply';
export const TASK_CANDIDATES = 'task_candidates';
export const CANCEL_CONFIRM = 'cancel_confirm';

/** Callback commands (AD-9: Coordinator commands, never Intake). */
export const PICK_CANCEL = 'pick_cancel';
export const CONTROL_CANCEL = 'control_cancel';
export const CONTROL_KEEP = 'control_keep';

/** At most this many candidate buttons, newest first (EXPERIENCE Task targeting). */
export const MAX_CANDIDATES = 8;
const LABEL_MAX = 40;

/** Owner-facing copy of the controls (spec 1-14 I/O matrix). */
export const CONTROL_COPY = {
  taskPaused: (taskNo: number) => `⏸ #${taskNo} paused`,
  taskResumed: (taskNo: number) => `▶️ #${taskNo} resumed`,
  projectPaused: (name: string) => `⏸ ${name} paused`,
  projectResumed: (name: string) => `▶️ ${name} resumed`,
  unknown: (label: string, name: string) => `No Task #${label} in ${name}.`,
  nothingToCancel: 'Nothing to cancel.',
  whichTask: 'Which Task?',
  cancelConfirm: (taskNo: number) => `Cancel #${taskNo}? The Branch is kept.`,
  cancelled: 'Cancelled',
  kept: 'Kept',
  cancelledToast: 'Cancelled.',
} as const;

/** A silent reply to the command message. */
export function controlReply(text: string, replyToMessage: number | undefined, taskId: string | null = null): OutboxDraft[] {
  return [textMessage(CONTROL_REPLY, escapeHtml(text), { task_id: taskId, reply_to: replyToMessage })];
}

/** `#12 Rest timer`, clipped. */
export function candidateLabel(task: Task): string {
  const title = oneLine(task.title ?? (task.kind === 'bootstrap' ? 'Bootstrap' : ''));
  return clip(title === '' ? `#${task.task_no}` : `#${task.task_no} ${title}`, LABEL_MAX);
}

/** The candidates shown: numbered Tasks, newest first, at most `MAX_CANDIDATES`. The one place that orders and limits them. */
export function shownCandidates(tasks: readonly Task[]): Task[] {
  return tasks
    .filter((task) => task.task_no !== null)
    .sort((a, b) => (b.task_no as number) - (a.task_no as number))
    .slice(0, MAX_CANDIDATES);
}

/** `Which Task?` with one `command` button (`pick_cancel` by default) per candidate, one per row. */
export function candidatesMessage(tasks: readonly Task[], replyToMessage: number | undefined, env: CardEnv, command: string = PICK_CANCEL): OutboxDraft[] {
  const rows = shownCandidates(tasks).map((task) => [{ text: candidateLabel(task), command, task_id: task.id }]);
  return [textMessage(TASK_CANDIDATES, escapeHtml(CONTROL_COPY.whichTask), { reply_to: replyToMessage, reply_markup: keyboard(env, rows) })];
}

/** The same question edited in place to the candidates left, or `none` with no buttons (retro R12). */
export function candidatesEdit(tasks: readonly Task[], messageId: number, none: string, env: CardEnv): OutboxDraft[] {
  return candidatesMessage(tasks, undefined, env).map((draft) => ({
    ...draft,
    target_message_id: messageId,
    payload: {
      method: 'editMessageText',
      params: tasks.length === 0 ? { text: escapeHtml(none), reply_markup: NO_KEYBOARD } : { text: draft.payload.params['text'], reply_markup: draft.payload.params['reply_markup'] },
    },
  }));
}

function confirmKeyboard(task: Task, env: CardEnv): InlineKeyboard {
  return keyboard(env, [
    [
      { text: 'Cancel Task', command: CONTROL_CANCEL, task_id: task.id },
      { text: 'Keep', command: CONTROL_KEEP, task_id: task.id },
    ],
  ]);
}

/** `Cancel #12? The Branch is kept.` with `Cancel Task` · `Keep`, as a reply to the command message. */
export function cancelConfirmMessage(task: Task, replyToMessage: number | undefined, env: CardEnv): OutboxDraft[] {
  return [textMessage(CANCEL_CONFIRM, escapeHtml(CONTROL_COPY.cancelConfirm(task.task_no as number)), { task_id: task.id, reply_to: replyToMessage, reply_markup: confirmKeyboard(task, env) })];
}

/** The same confirmation, edited into the tapped `Which Task?` message in place. */
export function cancelConfirmEdit(task: Task, messageId: number, env: CardEnv): OutboxDraft[] {
  return [
    {
      kind: CANCEL_CONFIRM,
      task_id: task.id,
      target_message_id: messageId,
      payload: { method: 'editMessageText', params: { text: escapeHtml(CONTROL_COPY.cancelConfirm(task.task_no as number)), reply_markup: confirmKeyboard(task, env) } },
    },
  ];
}

/**
 * `/cancel` on a draft discarded it (spec 1-14b): `Discarded · undo within 1 min` with its own `Undo` (the Draft
 * card's `UNDO`, bound to `discard_pending`, expiring with the undo window), as a silent reply to the command.
 * `task` is the Task as the `discarded` event left it.
 */
export function discardReply(task: Task, replyToMessage: number | undefined, env: CardEnv): OutboxDraft[] {
  return [textMessage(DISCARD_REPLY, escapeHtml(DISCARD_PENDING_LINE), { task_id: task.id, reply_to: replyToMessage, reply_markup: undoKeyboard(task, env) })];
}

/** The same reply, edited into the tapped `Which Task?` message in place. */
export function discardEdit(task: Task, messageId: number, env: CardEnv): OutboxDraft[] {
  return [
    {
      kind: DISCARD_REPLY,
      task_id: task.id,
      target_message_id: messageId,
      payload: { method: 'editMessageText', params: { text: escapeHtml(DISCARD_PENDING_LINE), reply_markup: undoKeyboard(task, env) } },
    },
  ];
}

/** The confirmation closed: `Cancelled` or `Kept`, no buttons. */
export function cancelClosedEdit(task: Task, messageId: number, outcome: 'cancelled' | 'kept'): OutboxDraft[] {
  const text = outcome === 'cancelled' ? CONTROL_COPY.cancelled : CONTROL_COPY.kept;
  return [{ kind: CANCEL_CONFIRM, task_id: task.id, target_message_id: messageId, payload: { method: 'editMessageText', params: { text, reply_markup: NO_KEYBOARD } } }];
}
