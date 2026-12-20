import { afterEach, describe, expect, it } from 'vitest';
import { ChannelHealth } from '../../../src/adapters/telegram/channel.ts';
import { CHANNEL_SETTING, LOUD_KINDS, parseChannelHealth, type OutboxDraft } from '../../../src/core/domain/telegram.ts';
import { fakeClock, type FakeClock } from '../../helpers/clock.ts';
import { openTestStore, type TestStore } from '../../helpers/store.ts';
import { CHAT_ID } from '../../helpers/telegram.ts';
import { insertProject } from './fixtures.ts';

let open: TestStore[] = [];
afterEach(() => {
  for (const s of open) s.close();
  open = [];
});

const OTHER_CHAT = -100_456;
/** 14:02 UTC, so every time in the copy reads as in EXPERIENCE.md. */
const T0 = Date.UTC(2026, 11, 19, 14, 2, 0);
const MINUTE = 60_000;
const UNAUTHORIZED = '401: Unauthorized';
const CONFLICT = '409: Conflict: terminated by other getUpdates request; make sure that only one bot instance is running';

interface Harness {
  ts: TestStore;
  clock: FakeClock;
  alerts: Array<{ title: string; body: string }>;
  sent: Array<{ chatId: number; drafts: OutboxDraft[] }>;
  ups: number;
  channel: ChannelHealth;
  /** A new ChannelHealth over the same store, as a restarted daemon builds. */
  restart(): ChannelHealth;
  row(): ReturnType<typeof parseChannelHealth>;
  texts(): unknown[];
}

function harness(ts: TestStore = openTestStore()): Harness {
  open.push(ts);
  const clock = fakeClock(T0);
  const h = {
    ts,
    clock,
    alerts: [] as Harness['alerts'],
    sent: [] as Harness['sent'],
    ups: 0,
  } as Harness;
  const build = (): ChannelHealth =>
    new ChannelHealth({
      store: ts.store,
      clock,
      alerter: {
        alert: async (title, body) => {
          h.alerts.push({ title, body });
        },
      },
      enqueue: (chatId, drafts) => h.sent.push({ chatId, drafts }),
      conflictDownAfterMs: () => 5 * MINUTE,
      onUp: () => (h.ups += 1),
      timeZone: 'UTC',
    });
  h.channel = build();
  h.restart = () => (h.channel = build());
  h.row = () => parseChannelHealth(ts.store.getSetting(CHANNEL_SETTING));
  h.texts = () => h.sent.flatMap((s) => s.drafts.map((d) => d.payload.params['text']));
  return h;
}

function bindChats(h: Harness): void {
  insertProject(h.ts.store, CHAT_ID);
  insertProject(h.ts.store, OTHER_CHAT);
  insertProject(h.ts.store, null);
}

describe('ChannelHealth', () => {
  it('a rejected token goes down at once with one alert, no chat notice, and holds the sender', () => {
    const h = harness();
    bindChats(h);
    h.channel.rejected(UNAUTHORIZED);
    expect(h.row()).toEqual({ state: 'down', cause: 'token_rejected', since: new Date(T0).toISOString(), error: UNAUTHORIZED, checked_at: new Date(T0).toISOString() });
    expect(h.alerts).toEqual([{ title: "Antipode can't reach Telegram", body: 'Bot token rejected. Replace TELEGRAM_BOT_TOKEN and restart; antipod status has details.' }]);
    expect(h.sent).toEqual([]);
    expect(h.channel.holding()).toBe(true);

    h.clock.advance(MINUTE);
    h.channel.rejected(UNAUTHORIZED);
    expect(h.alerts).toHaveLength(1);
    expect(h.row()?.since).toBe(new Date(T0).toISOString());
  });

  it('a restart that finds the same cause raises nothing new; the first success sends a loud back notice per bound chat', () => {
    const h = harness();
    bindChats(h);
    h.channel.rejected(UNAUTHORIZED);
    h.restart();
    expect(h.channel.holding()).toBe(true);
    h.channel.rejected(UNAUTHORIZED);
    expect(h.alerts).toHaveLength(1);

    h.clock.advance(148 * MINUTE); // 16:30
    h.channel.ok();
    expect(h.row()).toMatchObject({ state: 'up', since: new Date(T0 + 148 * MINUTE).toISOString() });
    expect(h.channel.holding()).toBe(false);
    expect(h.ups).toBe(1);
    expect(h.sent.map((s) => s.chatId).sort()).toEqual([OTHER_CHAT, CHAT_ID].sort());
    for (const { drafts } of h.sent) {
      expect(drafts).toHaveLength(1);
      expect(drafts[0]).toMatchObject({
        kind: 'telegram_back',
        payload: { params: { text: '✅ Antipode hears this group again (down 14:02–16:30: bot token rejected). Messages sent meanwhile are handled now.', disable_notification: false } },
      });
    }
    // Later successes are quiet.
    h.channel.ok();
    expect(h.sent).toHaveLength(2);
  });

  it('another poller for less than the threshold records nothing', () => {
    const h = harness();
    bindChats(h);
    h.channel.conflict(CONFLICT);
    h.clock.advance(5 * MINUTE - 1);
    h.channel.conflict(CONFLICT);
    expect(h.row()).toBeUndefined();
    expect(h.alerts).toEqual([]);
    // A success ends the streak: the next 409 starts counting again.
    h.channel.ok();
    h.clock.advance(MINUTE);
    h.channel.conflict(CONFLICT);
    expect(h.row()).toMatchObject({ state: 'up' });
    expect(h.alerts).toEqual([]);
    expect(h.sent).toEqual([]);
  });

  it('another poller past the threshold goes down since the first 409, alerts once and sends a loud notice per bound chat', () => {
    const h = harness();
    bindChats(h);
    h.channel.conflict(CONFLICT);
    h.clock.advance(5 * MINUTE);
    h.channel.conflict(CONFLICT);
    expect(h.row()).toMatchObject({ state: 'down', cause: 'other_poller', since: new Date(T0).toISOString(), error: CONFLICT });
    expect(h.alerts).toEqual([{ title: "Antipode can't hear Telegram", body: 'Another program is polling this bot since 14:02.' }]);
    expect(h.channel.holding()).toBe(false);
    expect(h.sent.map((s) => s.chatId).sort()).toEqual([OTHER_CHAT, CHAT_ID].sort());
    expect(h.texts()).toEqual(Array(2).fill("⚠️ Antipode can't hear this group since 14:02: another program is polling this bot. Messages sent now may be missed."));
    expect(h.sent[0]!.drafts[0]!.kind).toBe('telegram_down');
    expect(LOUD_KINDS.has('telegram_down')).toBe(true);

    h.clock.advance(MINUTE);
    h.channel.conflict(CONFLICT);
    h.restart();
    h.channel.conflict(CONFLICT);
    h.clock.advance(10 * MINUTE);
    h.channel.conflict(CONFLICT);
    expect(h.alerts).toHaveLength(1);
    expect(h.sent).toHaveLength(2);
  });

  it('the end of another poller sends a silent back notice', () => {
    const h = harness();
    bindChats(h);
    h.channel.conflict(CONFLICT);
    h.clock.advance(29 * MINUTE); // 14:31
    h.channel.conflict(CONFLICT);
    h.sent.length = 0;
    h.channel.ok();
    expect(h.row()).toMatchObject({ state: 'up' });
    expect(h.texts()).toEqual(
      Array(2).fill('✅ Antipode hears this group again (down 14:02–14:31: another program was polling this bot). Resend anything that got no 👀.'),
    );
    expect(h.sent[0]!.drafts[0]!.kind).toBe('telegram_back');
    expect(h.sent[0]!.drafts[0]!.payload.params).not.toHaveProperty('disable_notification');
    expect(LOUD_KINDS.has('telegram_back')).toBe(false);
  });

  it('writes the row on the first success of a boot, keeping an earlier up `since`', () => {
    const h = harness();
    h.channel.ok();
    expect(h.row()).toEqual({ state: 'up', since: new Date(T0).toISOString(), checked_at: new Date(T0).toISOString() });
    h.clock.advance(MINUTE);
    h.channel.ok();
    expect(h.row()?.checked_at).toBe(new Date(T0).toISOString());
    h.restart();
    h.channel.ok();
    expect(h.row()).toEqual({ state: 'up', since: new Date(T0).toISOString(), checked_at: new Date(T0 + MINUTE).toISOString() });
    expect(h.sent).toEqual([]);
    expect(h.ups).toBe(0);
  });
});

describe('parseChannelHealth', () => {
  const at = new Date(T0).toISOString();

  it('a down row requires a cause, and an up row has none', () => {
    expect(parseChannelHealth(JSON.stringify({ state: 'down', cause: 'other_poller', since: at, checked_at: at }))).toMatchObject({ cause: 'other_poller' });
    expect(parseChannelHealth(JSON.stringify({ state: 'down', since: at, checked_at: at }))).toBeUndefined();
    expect(parseChannelHealth(JSON.stringify({ state: 'up', since: at, checked_at: at }))).toEqual({ state: 'up', since: at, checked_at: at });
    expect(parseChannelHealth(JSON.stringify({ state: 'up', cause: 'token_rejected', since: at, checked_at: at }))).toBeUndefined();
  });
});
