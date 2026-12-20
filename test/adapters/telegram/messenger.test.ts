import { afterEach, describe, expect, it, vi } from 'vitest';
import { TelegramMessenger } from '../../../src/adapters/telegram/messenger.ts';
import type { Effect, EffectRow } from '../../../src/core/domain/effects.ts';
import { ulid } from '../../../src/core/domain/ids.ts';
import { CHANNEL_SETTING, parseChannelHealth } from '../../../src/core/domain/telegram.ts';
import { fakeClock } from '../../helpers/clock.ts';
import { OWNER_ID } from '../../helpers/home.ts';
import { openTestStore, type TestStore } from '../../helpers/store.ts';
import { CHAT_ID, fakeTelegram, type FakeTelegram } from '../../helpers/telegram.ts';
import { insertProject, insertTask, NOW } from './fixtures.ts';

/** The fake clock's start (`fakeClock`). */
const NOW_ISO = new Date(Date.UTC(2026, 10, 8, 12, 0, 0)).toISOString();

let open: TestStore[] = [];
let messengers: TelegramMessenger[] = [];
afterEach(async () => {
  for (const m of messengers) await m.stop();
  for (const s of open) s.close();
  open = [];
  messengers = [];
});

function harness(): { ts: TestStore; tg: FakeTelegram; messenger: TelegramMessenger; settle(): Promise<void> } {
  const ts = openTestStore();
  open.push(ts);
  const tg = fakeTelegram();
  const messenger = new TelegramMessenger({
    api: tg.api,
    store: ts.store,
    clock: fakeClock(),
    config: () => ({ ownerId: OWNER_ID, staleAfterMs: 300_000, outboxRetries: 2, conflictDownAfterMs: 300_000 }),
    timeZone: 'UTC',
    setTimer: () => ({ cancel() {} }),
  });
  messengers.push(messenger);
  messenger.sender.start();
  return { ts, tg, messenger, settle: () => messenger.sender.idle() };
}

function row<E extends Effect>(effect: E): EffectRow & { effect: E } {
  const taskId = 'task_id' in effect && typeof effect.task_id === 'string' ? effect.task_id : null;
  return { effect_id: ulid(), task_id: taskId, kind: effect.kind, effect, status: 'pending', error: null, created_at: NOW, finished_at: null };
}

function card(round: number, taskId: string) {
  return { kind: 'review_card', task_id: taskId, round, payload: { method: 'sendMessage' as const, params: { text: `card r${round}` } } };
}

describe('TelegramMessenger.retireCard', () => {
  it("strips the keyboard of round N's card by its message_id and leaves round N+1 alone", async () => {
    const h = harness();
    const project = insertProject(h.ts.store, CHAT_ID);
    const task = insertTask(h.ts.store, project.id, { review_round: 2 });
    h.messenger.enqueue(CHAT_ID, [card(1, task.id)], null);
    h.messenger.enqueue(CHAT_ID, [card(2, task.id)], null);
    await h.settle();
    const [r1, r2] = h.ts.store.outboxOfChat(CHAT_ID);
    expect([r1?.sent_message_id, r2?.sent_message_id]).toEqual([1000, 1001]);

    const effect = { kind: 'retire_card', task_id: task.id, round: 1 } as const;
    await h.messenger.retireCard(effect, row(effect));
    await h.settle();
    expect(h.tg.callsOf('editMessageReplyMarkup')).toEqual([{ chat_id: CHAT_ID, message_id: 1000, reply_markup: { inline_keyboard: [] } }]);
  });

  it('queues nothing when the round has no card, or its card row failed', async () => {
    const h = harness();
    const project = insertProject(h.ts.store, CHAT_ID);
    const task = insertTask(h.ts.store, project.id);
    const none = { kind: 'retire_card', task_id: task.id, round: 1 } as const;
    await h.messenger.retireCard(none, row(none));
    expect(h.ts.store.outboxOfChat(CHAT_ID)).toEqual([]);

    const [failed] = h.ts.store.enqueueOutbox(CHAT_ID, [card(3, task.id)], null, NOW);
    h.ts.store.markOutboxFailed(failed!.id, 3, '400: Bad Request');
    const effect = { kind: 'retire_card', task_id: task.id, round: 3 } as const;
    await h.messenger.retireCard(effect, row(effect));
    expect(h.ts.store.outboxOfChat(CHAT_ID)).toHaveLength(1);
  });
});

describe('TelegramMessenger.notify', () => {
  const wait = (taskId: string) => ({ kind: 'notify', notice_kind: 'usage_window_wait', task_id: taskId, payload: { resets_at: '2026-11-08T14:20:00.000Z', key: 'k' } }) as const;

  it("replies to the Task's latest card in the same chat", async () => {
    const h = harness();
    const project = insertProject(h.ts.store, CHAT_ID);
    const task = insertTask(h.ts.store, project.id, { task_no: 12 });
    h.ts.store.insertTelegramMessage({ chat_id: CHAT_ID, message_id: 300, task_id: task.id, round: 1, kind: 'review_card' });
    await h.messenger.notify(wait(task.id), row(wait(task.id)));
    await h.settle();
    expect(h.tg.callsOf('sendMessage')).toEqual([
      expect.objectContaining({ chat_id: CHAT_ID, text: '⏸ #12 waiting for usage window · resumes ~14:20', reply_parameters: { message_id: 300, allow_sending_without_reply: true } }),
    ]);
  });

  it('sets no reply when the latest card is in another chat', async () => {
    const h = harness();
    const project = insertProject(h.ts.store, CHAT_ID);
    const task = insertTask(h.ts.store, project.id, { task_no: 12 });
    h.ts.store.insertTelegramMessage({ chat_id: -999, message_id: 300, task_id: task.id, round: 1, kind: 'review_card' });
    await h.messenger.notify(wait(task.id), row(wait(task.id)));
    await h.settle();
    const [sent] = h.tg.callsOf('sendMessage');
    expect(sent).toMatchObject({ chat_id: CHAT_ID });
    expect(sent?.['reply_parameters']).toBeUndefined();
  });
});

describe('TelegramMessenger.failAck', () => {
  it('still tries the 👎 reaction when refused, then sends an escaped reply to the Owner message', async () => {
    const h = harness();
    h.tg.fail('setMessageReaction', { error_code: 400, description: 'Bad Request: REACTION_INVALID' });
    await h.messenger.failAck(CHAT_ID, 42, "Couldn't process <that> — send it again.");
    await h.settle();
    expect(h.tg.callsOf('setMessageReaction')).toEqual([{ chat_id: CHAT_ID, message_id: 42, reaction: [{ type: 'emoji', emoji: '👎' }] }]);
    expect(h.tg.callsOf('sendMessage')).toEqual([
      expect.objectContaining({
        chat_id: CHAT_ID,
        text: "Couldn't process &lt;that&gt; — send it again.",
        parse_mode: 'HTML',
        reply_parameters: { message_id: 42, allow_sending_without_reply: true },
      }),
    ]);
  });
});

describe('TelegramMessenger.backOnline', () => {
  it("counts only the Project's ACTIVE Tasks", async () => {
    const h = harness();
    const project = insertProject(h.ts.store, CHAT_ID);
    const other = insertProject(h.ts.store, -2);
    insertTask(h.ts.store, project.id, { state: 'implementing', task_no: 1 });
    insertTask(h.ts.store, project.id, { state: 'in_review', task_no: 2 });
    insertTask(h.ts.store, project.id, { state: 'released', task_no: 3 });
    insertTask(h.ts.store, other.id, { state: 'implementing' });
    const effect = { kind: 'back_online', project_id: project.id, gap_ms: 7_200_000 } as const;
    await h.messenger.backOnline(effect, row(effect));
    await h.settle();
    expect(h.tg.callsOf('sendMessage')).toEqual([
      expect.objectContaining({ chat_id: CHAT_ID, text: 'Back online · 2 Tasks resumed.', disable_notification: true }),
    ]);
  });
});

describe('TelegramMessenger.checkChat (AD-10)', () => {
  const supergroup = (payload: Record<string, unknown>) => ({ id: payload['chat_id'], type: 'supergroup', title: 'Antipode · Training' });
  const me = (canRead: boolean) => () => ({ id: 9, is_bot: true, first_name: 'Antipode', username: 'antipode_bot', can_read_all_group_messages: canRead });

  it('accepts a supergroup when privacy mode is off', async () => {
    const h = harness();
    h.tg.respond('getChat', supergroup);
    h.tg.respond('getMe', me(true));
    expect(await h.messenger.checkChat(CHAT_ID)).toBeUndefined();
    expect(h.tg.callsOf('getChatMember')).toEqual([]);
  });

  it('accepts a supergroup in which the bot is an admin despite privacy mode', async () => {
    const h = harness();
    h.tg.respond('getChat', supergroup);
    h.tg.respond('getMe', me(false));
    h.tg.respond('getChatMember', () => ({ status: 'administrator', user: { id: 9, is_bot: true, first_name: 'Antipode' } }));
    expect(await h.messenger.checkChat(CHAT_ID)).toBeUndefined();
    expect(h.tg.callsOf('getChatMember')).toEqual([{ chat_id: CHAT_ID, user_id: 9 }]);
  });

  it("refuses a private chat or basic group, and a group the bot can't read", async () => {
    const h = harness();
    h.tg.respond('getChat', (payload) => ({ id: payload['chat_id'], type: 'group', title: 'basic' }));
    expect(await h.messenger.checkChat(CHAT_ID)).toBe('this chat is not a supergroup');
    h.tg.respond('getChat', (payload) => ({ id: payload['chat_id'], type: 'private', first_name: 'Owner' }));
    expect(await h.messenger.checkChat(CHAT_ID)).toBe('this chat is not a supergroup');
    h.tg.respond('getChat', supergroup);
    h.tg.respond('getMe', me(false));
    h.tg.respond('getChatMember', () => ({ status: 'member', user: { id: 9, is_bot: true, first_name: 'Antipode' } }));
    expect(await h.messenger.checkChat(CHAT_ID)).toBe("the bot can't read all messages here: make it an admin or turn off privacy mode");
  });
});

describe('TelegramMessenger.checkChat when getChat fails', () => {
  it("refuses with can't open this chat and the error", async () => {
    const h = harness();
    h.tg.fail('getChat', { error_code: 400, description: 'Bad Request: chat not found' });
    expect(await h.messenger.checkChat(CHAT_ID)).toMatch(/^can't open this chat: .*chat not found/);
  });
});

describe('TelegramMessenger.replyRegistration', () => {
  it('replies silently on success and loudly on failure, to the /register message', async () => {
    const h = harness();
    h.messenger.replyRegistration(CHAT_ID, 5, { ok: true, name: 'Training' });
    h.messenger.replyRegistration(CHAT_ID, 6, { ok: false, reason: 'Recipe contains a secret value (line 14)' });
    await h.settle();
    expect(h.ts.store.outboxOfChat(CHAT_ID).map((r) => r.kind)).toEqual(['registration_reply', 'registration_failed']);
    expect(h.tg.callsOf('sendMessage')).toEqual([
      expect.objectContaining({ text: 'Training registered', disable_notification: true, reply_parameters: { message_id: 5, allow_sending_without_reply: true } }),
      expect.objectContaining({
        text: "❌ Can't register: Recipe contains a secret value (line 14)",
        disable_notification: false,
        reply_parameters: { message_id: 6, allow_sending_without_reply: true },
      }),
    ]);
  });
});

describe('TelegramMessenger: channel health (AD-10)', () => {
  it('a 401 from the sender and then from getUpdates raises exactly one alert; a fixed token drains held rows after one poll', async () => {
    const ts = openTestStore();
    open.push(ts);
    insertProject(ts.store, CHAT_ID);
    const tg = fakeTelegram();
    const alerts: string[] = [];
    const options = {
      store: ts.store,
      clock: fakeClock(),
      config: () => ({ ownerId: OWNER_ID, staleAfterMs: 300_000, outboxRetries: 2, conflictDownAfterMs: 300_000 }),
      timeZone: 'UTC',
      setTimer: () => ({ cancel() {} }),
      sleep: async () => {},
      alerter: { alert: async (title: string) => void alerts.push(title) },
    };
    const messenger = new TelegramMessenger({ api: tg.api, ...options });
    messengers.push(messenger);
    tg.fail('sendMessage', { error_code: 401, description: 'Unauthorized' });
    tg.fail('getUpdates', { error_code: 401, description: 'Unauthorized' });
    messenger.enqueue(CHAT_ID, [{ kind: 'notice', payload: { method: 'sendMessage', params: { text: 'held' } } }], null);
    await messenger.start();
    await messenger.sender.idle();
    await messenger.poller.stop();
    expect(alerts).toEqual(["Antipode can't reach Telegram"]);
    expect(tg.callsOf('getUpdates')).toHaveLength(1);
    expect(ts.store.outboxOfChat(CHAT_ID)).toMatchObject([{ status: 'pending', attempts: 0 }]);
    await messenger.stop();

    // The Owner replaces the token and restarts.
    const fixed = fakeTelegram();
    const restarted = new TelegramMessenger({ api: fixed.api, ...options });
    messengers.push(restarted);
    fixed.pushUpdates();
    await restarted.start();
    await vi.waitFor(() => expect(fixed.callsOf('sendMessage')).toHaveLength(2));
    expect(fixed.callsOf('sendMessage').map((p) => p['text'])).toEqual([
      'held',
      '✅ Antipode hears this group again (down 12:00–12:00: bot token rejected). Messages sent meanwhile are handled now.',
    ]);
    expect(alerts).toHaveLength(1);
  });

  it('the configured telegram.conflict_down_after_ms reaches the channel health', async () => {
    const ts = openTestStore();
    open.push(ts);
    insertProject(ts.store, CHAT_ID);
    const tg = fakeTelegram();
    const clock = fakeClock();
    const alerts: string[] = [];
    const messenger = new TelegramMessenger({
      api: tg.api,
      store: ts.store,
      clock,
      config: () => ({ ownerId: OWNER_ID, staleAfterMs: 300_000, outboxRetries: 2, conflictDownAfterMs: 60_000 }),
      timeZone: 'UTC',
      setTimer: () => ({ cancel() {} }),
      // Backoff passes on the fake clock.
      sleep: async (ms: number) => clock.advance(ms),
      alerter: { alert: async (title: string) => void alerts.push(title) },
    });
    messengers.push(messenger);
    // 409s at 0, 1, 3, 7, 15, 31 and 63 s: only the 7th is past 60 s.
    tg.fail('getUpdates', { error_code: 409, description: 'Conflict: terminated by other getUpdates request' }, 7);
    await messenger.start();
    await vi.waitFor(() => expect(ts.store.getSetting(CHANNEL_SETTING)).toBeDefined());
    // Down at the 7th 409, 63 s after the first: the 60 s threshold, not the 300 s default.
    expect(parseChannelHealth(ts.store.getSetting(CHANNEL_SETTING))).toMatchObject({
      state: 'down',
      cause: 'other_poller',
      since: NOW_ISO,
      checked_at: new Date(Date.UTC(2026, 10, 8, 12, 1, 3)).toISOString(),
    });
    expect(alerts).toEqual(["Antipode can't hear Telegram"]);
  });

  it('the sender shares the channel: a recorded token_rejected holds every send until the first good poll', async () => {
    const ts = openTestStore();
    open.push(ts);
    insertProject(ts.store, CHAT_ID);
    ts.store.setSetting(
      CHANNEL_SETTING,
      JSON.stringify({ state: 'down', cause: 'token_rejected', since: NOW_ISO, error: '401: Unauthorized', checked_at: NOW_ISO }),
      NOW_ISO,
    );
    const tg = fakeTelegram();
    const messenger = new TelegramMessenger({
      api: tg.api,
      store: ts.store,
      clock: fakeClock(),
      config: () => ({ ownerId: OWNER_ID, staleAfterMs: 300_000, outboxRetries: 2, conflictDownAfterMs: 300_000 }),
      timeZone: 'UTC',
      setTimer: () => ({ cancel() {} }),
      alerter: { alert: async () => {} },
    });
    messengers.push(messenger);
    messenger.enqueue(CHAT_ID, [{ kind: 'notice', payload: { method: 'sendMessage', params: { text: 'held' } } }], null);
    await messenger.start();
    await messenger.sender.idle();
    await vi.waitFor(() => expect(tg.callsOf('getUpdates')).toHaveLength(1));
    expect(tg.callsOf('sendMessage')).toEqual([]);
    expect(ts.store.outboxOfChat(CHAT_ID)).toMatchObject([{ status: 'pending', attempts: 0 }]);

    tg.pushUpdates();
    await vi.waitFor(() => expect(tg.callsOf('sendMessage')).toHaveLength(2));
    expect(tg.callsOf('sendMessage')[0]).toMatchObject({ text: 'held' });
  });
});
