import type { EffectOf, EffectRow } from '../domain/effects.ts';
import type { Project, Task, TaskState } from '../domain/task.ts';
import type { CallbackRow, TelegramMessageRow } from '../domain/telegram.ts';

/**
 * The Owner surface (AD-10), implemented by `adapters/telegram`. The composition root registers
 * these as effect handlers; each renders through a `cards/` template into the outbox and resolves
 * once the rows are persisted, not when they are delivered.
 */
export interface Messenger {
  /** A `notify` effect: renders its `notice_kind` into the Project's chat. */
  notify(effect: EffectOf<'notify'>, row: EffectRow): Promise<void>;
  /** A `back_online` effect: one silent notice in the Project's chat (AD-18). */
  backOnline(effect: EffectOf<'back_online'>, row: EffectRow): Promise<void>;
  /** A `retire_card` effect: strips the keyboard of the Task's card of that round (AD-10). */
  retireCard(effect: EffectOf<'retire_card'>, row: EffectRow): Promise<void>;
  /** Replaces the `👀` on an Owner message with `👎` and replies `text` (AD-10, Intake failures). */
  failAck(chatId: number, messageId: number, text: string): Promise<void>;
}

/** An Owner message as handlers see it. */
export interface InboundMessage {
  chatId: number;
  messageId: number;
  /** Text or caption; empty for media without one. */
  text: string;
  /** The Project bound to the chat; undefined only for `/register` in an unbound chat. */
  project: Project | undefined;
  /** The bot message this one replies to, when Antipode sent it. */
  replyTo: TelegramMessageRow | undefined;
  /** The message is older than `telegram.stale_after_ms` (sent while Antipode was offline). */
  stale: boolean;
}

export interface CommandInput extends InboundMessage {
  command: string;
  /** Text after the command, trimmed. */
  args: string;
}

/**
 * Handles one Owner command.
 *
 * Updates are handled one at a time, and `telegram.last_update_id` is saved only after the handler
 * returns. A handler must therefore return quickly (commit a Coordinator event and let effects do the
 * work), so the acks of later updates stay within 5 s (NFR-6), and must be idempotent: an update is
 * handled again if the daemon dies mid-handler.
 */
export type CommandHandler = (input: CommandInput) => Promise<void> | void;
/**
 * Handles Owner text that is not a command.
 *
 * Updates are handled one at a time, and `telegram.last_update_id` is saved only after the handler
 * returns. A handler must therefore return quickly (commit a Coordinator event and let effects do the
 * work), so the acks of later updates stay within 5 s (NFR-6), and must be idempotent: an update is
 * handled again if the daemon dies mid-handler.
 */
export type TextHandler = (input: InboundMessage) => Promise<void> | void;

export interface CallbackInput {
  callback: CallbackRow;
  task: Task | undefined;
  chatId: number | undefined;
  messageId: number | undefined;
}

/**
 * A button command: the Task states its rows are valid in, and the handler that returns the toast.
 *
 * Updates are handled one at a time, and `telegram.last_update_id` is saved only after the handler
 * returns. A handler must therefore return quickly (commit a Coordinator event and let effects do the
 * work), so the acks of later updates stay within 5 s (NFR-6), and must be idempotent: an update is
 * handled again if the daemon dies mid-handler.
 * A handler slower than 4 s gets its tap answered without text and its toast sent as a reply.
 */
export interface CallbackCommand {
  /** States the Task must be in; omit for a command without a Task. */
  states?: readonly TaskState[];
  /** Only a tap on the Task's newest card acts (the Stuck card, AD-10): an older card's buttons never do. */
  newestCardOnly?: boolean;
  /**
   * How a tap that cannot act is answered (AD-10). Omitted: the Review answer, a toast that a newer
   * Review replaced this one and a reply to the Task's latest card, or on that card itself `stateToast` and its last render again.
   * Given: `stateToast`, and the tapped card is redrawn: `redraw` when it is the
   * Task's newest card, otherwise its buttons are removed. `redraw` resolves `false` when the card cannot
   * show the Task's state; its buttons are then removed too. `redrawMessage` is asked first for a message that is
   * no Task's card (`Which Task?`), and returns `true` when the message now shows what it should.
   */
  stale?: { redraw(task: Task): Promise<boolean> | boolean; redrawMessage?(task: Task, chatId: number, messageId: number): boolean };
  handle(input: CallbackInput): Promise<CallbackResult | void> | CallbackResult | void;
}

/** A handler's answer: its toast, or `stale` when the Coordinator refused, answered like a stale tap. */
export interface CallbackResult {
  toast?: string;
  stale?: boolean;
}
