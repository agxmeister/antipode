import { CHANNEL_SETTING, parseChannelHealth, type ChannelCause, type ChannelHealthRow, type OutboxDraft } from '../../core/domain/telegram.ts';
import { errorFields } from '../../core/domain/text.ts';
import type { Alerter } from '../../core/ports/alerter.ts';
import type { Clock } from '../../core/ports/clock.ts';
import { silentLog, type Log } from '../../core/ports/log.ts';
import type { Store } from '../../core/ports/store.ts';
import { channelDownAlert, telegramBackNotice, telegramDownNotice } from './cards/telegram-channel.ts';

export interface ChannelHealthOptions {
  store: Store;
  clock: Clock;
  /** Raises the one desktop alert of an outage; without it the switch to down is only logged. */
  alerter?: Alerter | undefined;
  /** Persists a group of rows in a chat and wakes the sender. */
  enqueue: (chatId: number, drafts: OutboxDraft[]) => void;
  /** `telegram.conflict_down_after_ms`, read on every 409 so a SIGHUP reload applies. */
  conflictDownAfterMs: () => number;
  /** Called after a down state ends, so the sender drains what it held. */
  onUp?: () => void;
  timeZone?: string | undefined;
  log?: Log;
}

/**
 * The Telegram channel health (AD-10, Channel health), shared by the poller and the sender: one
 * `settings` row `telegram.channel`, read at construction and written on each transition and on the
 * first successful poll of a boot. A switch to down logs an error and raises one desktop alert; for
 * `other_poller`, where sends still work, it also queues a loud `telegram_down` in every bound chat.
 * The first success after any down state, including one an earlier run recorded, queues a
 * `telegram_back` in every bound chat. Failures while already down raise nothing new.
 */
export class ChannelHealth {
  readonly #options: ChannelHealthOptions;
  readonly #log: Log;
  #row: ChannelHealthRow | undefined;
  /** When the current streak of other-poller 409s began; only in memory. */
  #firstConflict: string | undefined;
  /** Whether this boot has written the row after a successful poll. */
  #confirmed = false;

  constructor(options: ChannelHealthOptions) {
    this.#options = options;
    this.#log = options.log ?? silentLog;
    const value = options.store.getSetting(CHANNEL_SETTING);
    this.#row = parseChannelHealth(value);
    if (value !== undefined && this.#row === undefined) {
      this.#log.warn({ event: 'telegram_channel_unreadable', value }, 'telegram_channel_unreadable');
    }
  }

  /** The current health, as persisted. */
  get current(): ChannelHealthRow | undefined {
    return this.#row;
  }

  /** Whether the sender holds every chat: the channel is `down/token_rejected` (including at boot). */
  holding(): boolean {
    return this.#row?.state === 'down' && this.#row.cause === 'token_rejected';
  }

  /** A 401 from `getUpdates` or a send: the bot token was rejected. */
  rejected(error: string): void {
    this.#down('token_rejected', this.#now(), error);
  }

  /**
   * A 409 because another program polls the bot. The channel goes down once the streak has lasted
   * `telegram.conflict_down_after_ms`, with `since` the streak's first 409.
   */
  conflict(error: string): void {
    const now = this.#now();
    this.#firstConflict ??= now;
    if (Date.parse(now) - Date.parse(this.#firstConflict) < this.#options.conflictDownAfterMs()) return;
    this.#down('other_poller', this.#firstConflict, error);
  }

  /** A successful `getUpdates`: ends any down state and confirms the channel once per boot. */
  ok(): void {
    this.#firstConflict = undefined;
    const row = this.#row;
    const now = this.#now();
    if (row?.state === 'down') {
      this.#write({ state: 'up', since: now, checked_at: now });
      const cause = row.cause;
      this.#log.info({ event: 'telegram_up', cause, down_since: row.since }, 'telegram_up');
      this.#toChats(() => telegramBackNotice(cause, row.since, now, this.#options.timeZone));
      this.#options.onUp?.();
      return;
    }
    if (!this.#confirmed) {
      this.#write({ state: 'up', since: row?.since ?? now, checked_at: now });
    }
  }

  #down(cause: ChannelCause, since: string, error: string): void {
    const row = this.#row;
    if (row?.state === 'down' && row.cause === cause) return;
    const now = this.#now();
    this.#write({ state: 'down', cause, since, error, checked_at: now });
    this.#log.error({ event: 'telegram_down', cause, since, error }, 'telegram_down');
    const { title, body } = channelDownAlert(cause, since, this.#options.timeZone);
    void this.#options.alerter?.alert(title, body).catch((alertError: unknown) => {
      this.#log.error({ event: 'desktop_alert_failed', ...errorFields(alertError) }, 'desktop_alert_failed');
    });
    if (cause === 'other_poller') {
      this.#toChats(() => telegramDownNotice(since, this.#options.timeZone));
    }
  }

  #write(row: ChannelHealthRow): void {
    this.#row = row;
    this.#confirmed = true;
    this.#options.store.setSetting(CHANNEL_SETTING, JSON.stringify(row), row.checked_at);
  }

  /** One group per bound chat (distinct `projects.telegram_chat_id`). */
  #toChats(render: () => OutboxDraft[]): void {
    const chats = new Set<number>();
    for (const project of this.#options.store.listProjects()) {
      if (project.telegram_chat_id !== null) chats.add(project.telegram_chat_id);
    }
    for (const chatId of chats) this.#options.enqueue(chatId, render());
  }

  #now(): string {
    return this.#options.clock.now().toISOString();
  }
}
