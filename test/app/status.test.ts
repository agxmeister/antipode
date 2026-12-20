import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/adapters/sqlite/db.ts';
import { migrate } from '../../src/adapters/sqlite/migrate.ts';
import { SqliteStore } from '../../src/adapters/sqlite/store.ts';
import { main } from '../../src/app/cli.ts';
import { homePaths } from '../../src/app/home.ts';
import { statusReport, statusTime } from '../../src/app/status.ts';
import { CHANNEL_SETTING, type ChannelHealthRow } from '../../src/core/domain/telegram.ts';
import { createTempHome } from '../helpers/home.ts';

const SINCE = new Date(2026, 11, 19, 14, 2).toISOString();
const CHECKED = new Date(2026, 11, 19, 16, 30).toISOString();

interface Setup {
  token?: boolean;
  health?: ChannelHealthRow;
  /** Writes this process's pid into the lock, so the daemon reads as running. */
  running?: boolean;
  outbox?: { pending: number; failed: number; sent?: number };
}

function home(setup: Setup = {}): string {
  const root = createTempHome(null).root;
  const paths = homePaths(root);
  if (setup.token === true) {
    mkdirSync(paths.secrets, { recursive: true });
    writeFileSync(join(paths.secrets, 'antipod.env'), 'TELEGRAM_BOT_TOKEN=123:abc\n');
  }
  if (setup.running === true) {
    mkdirSync(paths.run, { recursive: true });
    writeFileSync(paths.pidFile, `${process.pid}\n`);
  }
  if (setup.health !== undefined || setup.outbox !== undefined) {
    mkdirSync(paths.data, { recursive: true });
    const db = openDatabase(paths.database);
    migrate(db);
    const store = new SqliteStore(db);
    if (setup.health !== undefined) store.setSetting(CHANNEL_SETTING, JSON.stringify(setup.health), setup.health.checked_at);
    const { pending = 0, failed = 0, sent = 0 } = setup.outbox ?? {};
    for (let i = 0; i < pending + failed + sent; i++) {
      const [row] = store.enqueueOutbox(-100_123, [{ kind: 'notice', payload: { method: 'sendMessage', params: { text: String(i) } } }], null, CHECKED);
      if (i >= pending + failed) store.markOutboxSent(row!.id, 1000 + i, CHECKED);
      else if (i >= pending) store.markOutboxFailed(row!.id, 1, '400: Bad Request');
    }
    db.close();
  }
  return root;
}

describe('antipod status', () => {
  it('formats times as YYYY-MM-DD HH:MM in the system time zone', () => {
    expect(statusTime(SINCE)).toBe('2026-12-19 14:02');
  });

  it('a fresh home: daemon not running, Telegram off without a token, exit 1', () => {
    expect(statusReport({ home: home() })).toEqual({
      lines: ['Daemon    not running', 'Telegram  off · no TELEGRAM_BOT_TOKEN in secrets/antipod.env', 'Outbox    0 waiting · 0 failed'],
      code: 1,
    });
  });

  it('a token but no health row yet reads unknown', () => {
    expect(statusReport({ home: home({ token: true }) }).lines[1]).toBe('Telegram  unknown · not polled yet');
  });

  it('running with a rejected token: the fix, the restart command and the outbox counts; exit 1', () => {
    const root = home({
      token: true,
      running: true,
      health: { state: 'down', cause: 'token_rejected', since: SINCE, error: '401: Unauthorized', checked_at: CHECKED },
      outbox: { pending: 3, failed: 0 },
    });
    expect(statusReport({ home: root, uid: 501 })).toEqual({
      lines: [
        `Daemon    running (pid ${process.pid})`,
        'Telegram  down since 2026-12-19 14:02 · bot token rejected (401)',
        `          Replace TELEGRAM_BOT_TOKEN in ${join(root, 'secrets', 'antipod.env')}, then restart:`,
        '          launchctl kickstart -k gui/501/com.agxmeister.antipod',
        'Outbox    3 waiting · 0 failed',
      ],
      code: 1,
    });
  });

  it('running with another poller: the fix; exit 1', () => {
    const root = home({ token: true, running: true, health: { state: 'down', cause: 'other_poller', since: SINCE, error: '409: Conflict', checked_at: CHECKED } });
    expect(statusReport({ home: root }).lines.slice(1, 3)).toEqual([
      'Telegram  down since 2026-12-19 14:02 · another program is polling this bot (409)',
      '          Stop the other instance or bot client using this token.',
    ]);
  });

  it('exit 0 only when the daemon runs and Telegram is up', () => {
    const up: ChannelHealthRow = { state: 'up', since: SINCE, checked_at: CHECKED };
    const running = statusReport({ home: home({ token: true, running: true, health: up, outbox: { pending: 1, failed: 2 } }) });
    expect(running).toEqual({ lines: [`Daemon    running (pid ${process.pid})`, 'Telegram  up', 'Outbox    1 waiting · 2 failed'], code: 0 });

    const stopped = statusReport({ home: home({ token: true, health: up }) });
    expect(stopped).toEqual({ lines: ['Daemon    not running', 'Telegram  up (as of 2026-12-19 16:30)', 'Outbox    0 waiting · 0 failed'], code: 1 });
  });

  it('with the daemon stopped, a down line ends with the time of the last check', () => {
    const root = home({ token: true, health: { state: 'down', cause: 'other_poller', since: SINCE, error: '409: Conflict', checked_at: CHECKED } });
    expect(statusReport({ home: root }).lines[1]).toBe('Telegram  down since 2026-12-19 14:02 · another program is polling this bot (409) (as of 2026-12-19 16:30)');
  });

  it('sent outbox rows count as neither waiting nor failed', () => {
    const root = home({ token: true, outbox: { pending: 2, failed: 1, sent: 4 } });
    expect(statusReport({ home: root }).lines[2]).toBe('Outbox    2 waiting · 1 failed');
  });

  it('a stale pid lock reads as not running', () => {
    const root = home({ token: true });
    const paths = homePaths(root);
    mkdirSync(paths.run, { recursive: true });
    writeFileSync(paths.pidFile, '999999\n');
    expect(statusReport({ home: root }).lines[0]).toBe('Daemon    not running');
  });

  it('runs as `antipod status` against ANTIPOD_HOME without creating it', async () => {
    const root = join(home(), 'not-created');
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(['status'], {
      env: { ANTIPOD_HOME: root },
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      run: async () => {
        throw new Error('status runs no commands');
      },
    });
    expect(code).toBe(1);
    expect(out).toEqual(['Daemon    not running', 'Telegram  off · no TELEGRAM_BOT_TOKEN in secrets/antipod.env', 'Outbox    0 waiting · 0 failed']);
    expect(err).toEqual([]);
    expect(existsSync(root)).toBe(false);
  });
});
