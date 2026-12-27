import type { Api } from 'grammy';
import { INTAKE_FAILED } from '../../core/coordinator/transitions.ts';
import type { EffectOf, EffectRow } from '../../core/domain/effects.ts';
import type { Task } from '../../core/domain/task.ts';
import { ACTIVE_STATES } from '../../core/domain/task.ts';
import type { OutboxDraft } from '../../core/domain/telegram.ts';
import type { Alerter } from '../../core/ports/alerter.ts';
import type { Clock } from '../../core/ports/clock.ts';
import type { EvidenceStore } from '../../core/ports/evidence-store.ts';
import { silentLog, type Log } from '../../core/ports/log.ts';
import type { Messenger } from '../../core/ports/messenger.ts';
import type { Store } from '../../core/ports/store.ts';
import { backOnlineCard } from './cards/back-online.ts';
import { escapeHtml, NO_KEYBOARD, textMessage, type CardEnv } from './cards/card.ts';
import { defaultNotices, type NoticeRenderer } from './cards/index.ts';
import { FAILURE, renderFailure } from './cards/failure.ts';
import { registrationFailedCard, registrationReplyCard } from './cards/registration.ts';
import { INTAKE_REPLY, renderIntakeReply } from './cards/intake-reply.ts';
import { INTAKE_QUESTION, INTERPRETATION_CARD, renderIntakeQuestion, renderInterpretationCard } from './cards/interpretation-card.ts';
import { renderReview, renderReviewCard, REVIEW, REVIEW_CARD } from './cards/review.ts';
import { renderStuckCard, STUCK_CARD } from './cards/stuck-card.ts';
import { RELEASED, RELEASE_FAILED, renderReleased, renderReleaseFailed } from './cards/release.ts';
import { ONBOARDING_BLOCKED, renderOnboardingBlocked } from './cards/onboarding.ts';
import { ChannelHealth } from './channel.ts';
import { Poller, type CallbackCommand, type CommandHandler, type TextHandler } from './poller.ts';
import { OutboxSender } from './sender.ts';

/** The `/` menu, in order (Owner decision 2026-11-11), registered with `setMyCommands` at boot. */
export const COMMAND_MENU: ReadonlyArray<{ command: string; description: string }> = [
  { command: 'register', description: 'Bind this group to a repo' },
  { command: 'status', description: 'Tasks in this Project' },
  { command: 'peek', description: 'Latest progress of a Task' },
  { command: 'parked', description: 'Parking Lot findings' },
  { command: 'cost', description: 'Usage and cost' },
  { command: 'pause', description: 'Pause new work' },
  { command: 'resume', description: 'Resume work' },
  { command: 'cancel', description: 'Cancel a Task' },
  { command: 'evidence', description: "Resend a Task's Evidence" },
  { command: 'log', description: 'Stage history of a Task' },
];

/**
 * AD-10's failure reaction: `👎`, since `❌` is not in Telegram's reaction set (Sprint Change
 * Proposal 2026-12-01). A refusal is still only logged, and the reply still goes out.
 */
export const FAIL_REACTION = '👎';
/** The reply when Intake gave up on an Owner message (EXPERIENCE State Patterns). */
export const INTAKE_FAILED_REPLY = "Couldn't process that — send it again.";

export interface TelegramConfig {
  /** `owner.telegram_user_id`. */
  ownerId: number;
  /** `telegram.stale_after_ms`. */
  staleAfterMs: number;
  /** `outbox.retries`. */
  outboxRetries: number;
  /** `telegram.conflict_down_after_ms`. */
  conflictDownAfterMs: number;
}

export interface TelegramMessengerOptions {
  /** The one grammY `Api` every call goes through; tests install a transformer on it (AD-24). */
  api: Api;
  store: Store;
  clock: Clock;
  /** Read on every use so a SIGHUP reload applies. */
  config: () => TelegramConfig;
  log?: Log;
  timeZone?: string;
  /** Evidence and Demo rows, for the Review group and the Stuck card's media (AD-8, AD-10). */
  evidence?: Pick<EvidenceStore, 'evidenceOf' | 'demoOf'>;
  /** `$ANTIPOD_HOME/data`: media files are uploaded from row paths under it. */
  dataDir?: string;
  setTimer?: (fn: () => void, ms: number) => { cancel(): void };
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Raises the desktop alert when the channel goes down (AD-10, AD-19). */
  alerter?: Alerter;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const NOT_SUPERGROUP = 'this chat is not a supergroup';
export const CANT_READ = "the bot can't read all messages here: make it an admin or turn off privacy mode";

/**
 * Whether `/register` may bind `chatId` (AD-10): it must be a supergroup in which the bot reads every
 * message, because privacy mode is off (`getMe().can_read_all_group_messages`) or the bot is an admin.
 * Resolves the refusal reason, or undefined when the chat qualifies.
 */
export async function checkChat(api: Api, chatId: number): Promise<string | undefined> {
  let chat;
  try {
    chat = await api.getChat(chatId);
  } catch (error) {
    return `can't open this chat: ${errorText(error)}`;
  }
  if (chat.type !== 'supergroup') {
    return NOT_SUPERGROUP;
  }
  const me = await api.getMe();
  if (me.can_read_all_group_messages) {
    return undefined;
  }
  const member = await api.getChatMember(chatId, me.id);
  return member.status === 'administrator' || member.status === 'creator' ? undefined : CANT_READ;
}

/** How a registration ended, as the reply shows it. */
export type RegistrationOutcome = { ok: true; name: string; bootstrapCreated?: boolean } | { ok: false; reason: string };

/**
 * The `telegram` adapter (AD-10) behind the `Messenger` port: an outbox sender, a long-polling
 * receiver, the card templates, and the registries later stories fill with command, callback and
 * free-text handlers.
 */
export class TelegramMessenger implements Messenger {
  readonly #api: Api;
  readonly #store: Store;
  readonly #clock: Clock;
  readonly #log: Log;
  readonly #env: CardEnv;
  readonly #notices = defaultNotices();
  readonly sender: OutboxSender;
  readonly poller: Poller;
  /** The `telegram.channel` health shared by the poller and the sender (AD-10). */
  readonly channel: ChannelHealth;

  constructor(options: TelegramMessengerOptions) {
    this.#api = options.api;
    this.#store = options.store;
    this.#clock = options.clock;
    this.#log = options.log ?? silentLog;
    this.#env = { store: options.store, clock: options.clock, timeZone: options.timeZone, evidence: options.evidence, dataDir: options.dataDir };
    this.channel = new ChannelHealth({
      store: options.store,
      clock: options.clock,
      alerter: options.alerter,
      enqueue: (chatId, drafts) => this.enqueue(chatId, drafts, null),
      conflictDownAfterMs: () => options.config().conflictDownAfterMs,
      onUp: () => this.sender.wake(),
      timeZone: options.timeZone,
      log: this.#log,
    });
    this.sender = new OutboxSender({
      channel: this.channel,
      api: options.api,
      store: options.store,
      clock: options.clock,
      retries: () => options.config().outboxRetries,
      log: this.#log,
      ...(options.setTimer === undefined ? {} : { setTimer: options.setTimer }),
    });
    this.poller = new Poller({
      api: options.api,
      store: options.store,
      clock: options.clock,
      config: () => ({ ownerId: options.config().ownerId, staleAfterMs: options.config().staleAfterMs }),
      enqueue: (chatId, drafts) => this.enqueue(chatId, drafts, null),
      failAck: (chatId, messageId, text) => this.failAck(chatId, messageId, text),
      log: this.#log,
      channel: this.channel,
      ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    });
    this.registerNotice(STUCK_CARD, renderStuckCard);
    this.registerNotice(REVIEW, renderReview);
    this.registerNotice(REVIEW_CARD, renderReviewCard);
    this.registerNotice(INTAKE_REPLY, renderIntakeReply);
    this.registerNotice(INTERPRETATION_CARD, renderInterpretationCard);
    this.registerNotice(INTAKE_QUESTION, renderIntakeQuestion);
    this.registerNotice(RELEASED, renderReleased);
    this.registerNotice(RELEASE_FAILED, renderReleaseFailed);
    this.registerNotice(ONBOARDING_BLOCKED, renderOnboardingBlocked);
    this.registerNotice(FAILURE, renderFailure);
  }

  /** The env templates render with: callbacks rows, clock and time zone. */
  get cardEnv(): CardEnv {
    return this.#env;
  }

  registerCommand(command: string, handler: CommandHandler): void {
    this.poller.commands.set(command, handler);
  }

  registerCallback(command: string, definition: CallbackCommand): void {
    this.poller.callbacks.set(command, definition);
  }

  onText(handler: TextHandler): void {
    this.poller.onText(handler);
  }

  registerNotice(noticeKind: string, renderer: NoticeRenderer): void {
    this.#notices.set(noticeKind, renderer);
  }

  /** Whether `noticeKind` has a template; a `notify` of any other kind fails `no template` (story 1-4). */
  hasNotice(noticeKind: string): boolean {
    return noticeKind === INTAKE_FAILED || this.#notices.has(noticeKind);
  }

  /** Registers the command menu, then starts the sender (resending rows left pending) and the long poll. */
  async start(): Promise<void> {
    try {
      await this.#api.setMyCommands(COMMAND_MENU);
    } catch (error) {
      this.#log.warn({ event: 'telegram_commands_failed', error: errorText(error) }, 'telegram_commands_failed');
    }
    this.sender.start();
    this.poller.start();
    this.#log.info({ event: 'telegram_started' }, 'telegram_started');
  }

  /** Stops the long poll, then the sender; pending rows are resent at the next boot. */
  async stop(): Promise<void> {
    await this.poller.stop();
    await this.sender.stop();
  }

  /** Persists one group of rows in a chat and wakes the sender. Idempotent by `effectId`. */
  enqueue(chatId: number, drafts: readonly OutboxDraft[], effectId: string | null): void {
    this.#store.enqueueOutbox(chatId, drafts, effectId, this.#clock.now().toISOString());
    this.sender.wake();
  }

  /** The chat of a Project, or undefined (logged `notice_unroutable`) when it has none. */
  #chatOf(projectId: string | undefined, fields: Record<string, unknown>): number | undefined {
    const chat = projectId === undefined ? undefined : this.#store.getProject(projectId)?.telegram_chat_id;
    if (chat === undefined || chat === null) {
      this.#log.warn({ event: 'notice_unroutable', project_id: projectId, ...fields }, 'notice_unroutable');
      return undefined;
    }
    return chat;
  }

  async notify(effect: EffectOf<'notify'>, row: EffectRow): Promise<void> {
    const task = effect.task_id === undefined ? undefined : this.#store.getTask(effect.task_id);
    const chatId = this.#chatOf(effect.project_id ?? task?.project_id, { task_id: effect.task_id, notice_kind: effect.notice_kind });
    if (chatId === undefined) {
      return;
    }
    if (effect.notice_kind === INTAKE_FAILED && task !== undefined) {
      await this.#intakeFailed(chatId, task, row);
      return;
    }
    const render = this.#notices.get(effect.notice_kind);
    if (render === undefined) {
      throw new Error(`no template for notice ${effect.notice_kind}`);
    }
    const card = task === undefined ? undefined : this.#store.latestCardOfTask(task.id);
    this.#store.transaction(() => {
      const drafts = render({ effect, task, replyTo: card?.chat_id === chatId ? card.message_id : undefined }, this.#env);
      this.#store.enqueueOutbox(chatId, drafts, row.effect_id, this.#clock.now().toISOString());
    });
    this.sender.wake();
  }

  /**
   * Intake gave up (AD-10): the `👀` on the Owner's latest message of the draft becomes `👎` with a
   * reply. A draft from an inbox file has no message to mark; the chat is told which file failed. A draft
   * promoted from a Parking Lot finding with no Owner message gets nothing.
   */
  async #intakeFailed(chatId: number, task: Task, row: EffectRow): Promise<void> {
    const message = this.#store
      .intakeMessagesOf(task.id)
      .filter((m) => m.sender === 'owner' && m.message_id !== null)
      .at(-1);
    if (message?.message_id != null) {
      await this.failAck(chatId, message.message_id, INTAKE_FAILED_REPLY, row.effect_id);
      return;
    }
    // A promoted draft with no Owner message: its finding's `→ Not drafted` says it (spec 1-17).
    if (task.source_finding_id != null) return;
    const source = this.#store.contractSourceOfTask(task.id);
    const what = source === undefined ? 'that' : `<code>${escapeHtml(source.path)}</code>`;
    this.enqueue(chatId, [textMessage(INTAKE_FAILED, `❌ Couldn't process ${what} — change it and push it again.`, { task_id: task.id })], row.effect_id);
  }

  async backOnline(effect: EffectOf<'back_online'>, row: EffectRow): Promise<void> {
    const chatId = this.#chatOf(effect.project_id, { notice_kind: 'back_online' });
    if (chatId === undefined) {
      return;
    }
    const tasks = this.#store.tasksInStates(ACTIVE_STATES).filter((task) => task.project_id === effect.project_id).length;
    this.enqueue(chatId, backOnlineCard.render({ tasks }, this.#env), row.effect_id);
  }

  async retireCard(effect: EffectOf<'retire_card'>, row: EffectRow): Promise<void> {
    const card = this.#store.latestCardOutbox(effect.task_id, effect.round);
    if (card === undefined || card.status === 'failed') {
      this.#log.debug({ event: 'retire_card_none', task_id: effect.task_id, round: effect.round }, 'retire_card_none');
      return;
    }
    const edit: OutboxDraft = {
      kind: 'retire_card',
      task_id: effect.task_id,
      round: effect.round,
      target_outbox_id: card.id,
      payload: { method: 'editMessageReplyMarkup', params: { reply_markup: NO_KEYBOARD } },
    };
    this.enqueue(card.chat_id, [edit], row.effect_id);
  }

  /** `checkChat` through this adapter's `Api`. */
  checkChat(chatId: number): Promise<string | undefined> {
    return checkChat(this.#api, chatId);
  }

  /** The Registration reply to a `/register` message: silent on success, loud `registration_failed` otherwise. */
  replyRegistration(chatId: number, messageId: number | undefined, outcome: RegistrationOutcome): void {
    const drafts = outcome.ok
      ? registrationReplyCard.render({ name: outcome.name, bootstrap: outcome.bootstrapCreated === true, reply_to: messageId }, this.#env)
      : registrationFailedCard.render({ reason: outcome.reason, reply_to: messageId }, this.#env);
    this.enqueue(chatId, drafts, null);
  }

  /**
   * A reply of the Owner controls (`/pause`, `/resume`, `/cancel` and their buttons): `render` builds the
   * outbox rows, inserting their `callbacks` rows, inside the same transaction that queues them; then the
   * sender wakes. Queued directly, never as a Coordinator notice.
   */
  replyControl(chatId: number, render: (env: CardEnv) => OutboxDraft[]): void {
    this.#store.transaction(() => {
      this.#store.enqueueOutbox(chatId, render(this.#env), null, this.#clock.now().toISOString());
    });
    this.sender.wake();
  }

  /** `effectId` makes the reply idempotent when an effect replays it (AD-3). */
  async failAck(chatId: number, messageId: number, text: string, effectId: string | null = null): Promise<void> {
    try {
      await this.#api.setMessageReaction(chatId, messageId, [{ type: 'emoji', emoji: FAIL_REACTION as '👎' }]);
    } catch (error) {
      this.#log.warn({ event: 'telegram_ack_failed', chat_id: chatId, message_id: messageId, error: errorText(error) }, 'telegram_ack_failed');
    }
    const replied = this.#store.getTelegramMessage(chatId, messageId);
    this.enqueue(chatId, [textMessage('fail_ack', escapeHtml(text), { task_id: replied?.task_id ?? null, reply_to: messageId })], effectId);
  }
}
