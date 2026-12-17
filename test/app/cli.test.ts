import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { main } from '../../src/app/cli.ts';
import { migrations } from '../../src/adapters/sqlite/migrations/index.ts';
import { createTempRemote, validRecipe } from '../helpers/git.ts';
import { createTempHome } from '../helpers/home.ts';
import { CHAT_ID, fakeTelegram } from '../helpers/telegram.ts';

describe('antipod argument handling', () => {
  function capture() {
    const out: string[] = [];
    const err: string[] = [];
    const deps = {
      env: { ANTIPOD_HOME: '/nonexistent/antipod-cli-test' },
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
      run: async () => {
        throw new Error('argument handling must not run commands');
      },
    };
    return { out, err, deps };
  }

  it('prints usage and exits 0 for help, --help and -h', async () => {
    for (const argv of [['help'], ['--help'], ['-h'], ['migrate', '--help']]) {
      const c = capture();
      expect(await main(argv, c.deps)).toBe(0);
      expect(c.out[0]).toMatch(/^Usage: antipod <command>/);
      expect(c.err).toEqual([]);
    }
  });

  it('prints usage and exits 2 with no command', async () => {
    const c = capture();
    expect(await main([], c.deps)).toBe(2);
    expect(c.out[0]).toMatch(/^Usage: antipod <command>/);
  });

  it('exits 2 on an unknown command, naming it, then usage', async () => {
    const c = capture();
    expect(await main(['frobnicate'], c.deps)).toBe(2);
    expect(c.err[0]).toBe('antipod: unknown command "frobnicate"');
    expect(c.err[1]).toMatch(/^Usage: antipod <command>/);
  });

  it('exits 2 on an unknown option', async () => {
    const c = capture();
    expect(await main(['migrate', '--nope'], c.deps)).toBe(2);
    expect(c.err[0]).toMatch(/^antipod: /);
    expect(c.err[1]).toMatch(/^Usage: antipod <command>/);
  });

  it('exits 2 on extra arguments, before touching the instance', async () => {
    for (const command of ['migrate', 'backup', 'plist', 'daemon', 'upgrade']) {
      const c = capture();
      expect(await main([command, 'extra', 'more'], c.deps)).toBe(2);
      expect(c.err).toEqual([`antipod ${command}: unexpected arguments: extra more`]);
    }
  });
});

describe('antipod migrate', () => {
  it('migrates the instance database to the latest version', async () => {
    const home = createTempHome();
    const out: string[] = [];
    const code = await main(['migrate'], {
      env: home.env,
      out: (l) => out.push(l),
      err: () => {},
      run: async () => {
        throw new Error('migrate must not run commands');
      },
    });
    expect(code).toBe(0);
    expect(out).toEqual([`antipod migrate: schema version 0 → ${migrations.length}`]);
    const db = new Database(join(home.root, 'data', 'antipod.db'), { readonly: true });
    expect(db.pragma('user_version', { simple: true })).toBe(migrations.length);
    db.close();
  });
});

describe('antipod register (CLI fallback, AD-10)', () => {
  function deps(home: ReturnType<typeof createTempHome>, tg = fakeTelegram()) {
    tg.respond('getChat', (payload) => ({ id: payload['chat_id'], type: 'supergroup', title: 'Antipode · Training' }));
    tg.respond('getMe', () => ({ id: 1, is_bot: true, first_name: 'Antipode', username: 'antipode_bot', can_read_all_group_messages: true }));
    const out: string[] = [];
    const err: string[] = [];
    return {
      tg,
      out,
      err,
      deps: {
        env: home.env,
        out: (l: string) => out.push(l),
        err: (l: string) => err.push(l),
        run: async () => {
          throw new Error('register must not run commands');
        },
        telegramApi: tg.api,
      },
    };
  }

  it('registers with a negative chat id, writes the rows, prints the result and sends nothing to the group', async () => {
    const home = createTempHome();
    const remote = createTempRemote();
    remote.commit({ 'antipod.yaml': validRecipe() });
    const d = deps(home);
    expect(await main(['register', remote.dir, '--chat-id', String(CHAT_ID)], d.deps)).toBe(0);
    expect(d.out).toEqual(['antipod register: Training registered · bootstrap running']);
    expect(d.tg.callsOf('sendMessage')).toEqual([]);
    expect(d.tg.callsOf('getChat')).toEqual([{ chat_id: CHAT_ID }]);
    const db = new Database(join(home.root, 'data', 'antipod.db'), { readonly: true });
    expect(db.prepare('SELECT name, repo_url, telegram_chat_id FROM projects').all()).toEqual([{ name: 'training', repo_url: remote.dir, telegram_chat_id: CHAT_ID }]);
    // The bootstrap waits in the database; the daemon's next boot prepares its Branch and starts it (AD-13).
    expect(db.prepare('SELECT kind, task_no, state, title FROM tasks').all()).toEqual([{ kind: 'bootstrap', task_no: 1, state: 'queued', title: 'Bootstrap · Recipe check' }]);
    db.close();
  });

  it('re-registering while the bootstrap is live prints exactly `Training registered` and makes no new Task', async () => {
    const home = createTempHome();
    const remote = createTempRemote();
    remote.commit({ 'antipod.yaml': validRecipe() });
    const d = deps(home);
    expect(await main(['register', remote.dir, '--chat-id', String(CHAT_ID)], d.deps)).toBe(0);
    expect(await main(['register', remote.dir, '--chat-id', String(CHAT_ID)], d.deps)).toBe(0);
    expect(d.out).toEqual(['antipod register: Training registered · bootstrap running', 'antipod register: Training registered']);
    const db = new Database(join(home.root, 'data', 'antipod.db'), { readonly: true });
    expect(db.prepare('SELECT kind, task_no, state FROM tasks').all()).toEqual([{ kind: 'bootstrap', task_no: 1, state: 'queued' }]);
    db.close();
  });

  it('prints the refusal and exits 1', async () => {
    const home = createTempHome();
    const remote = createTempRemote();
    remote.commit({ 'README.md': 'x' });
    const d = deps(home);
    expect(await main(['register', remote.dir, `--chat-id=${CHAT_ID}`], d.deps)).toBe(1);
    expect(d.out).toEqual(["antipod register: Can't register: no Recipe at repo root"]);
  });

  it('needs a repo and a numeric --chat-id', async () => {
    const home = createTempHome();
    const d = deps(home);
    expect(await main(['register', '/tmp/x'], d.deps)).toBe(2);
    expect(await main(['register', '--chat-id', '5'], d.deps)).toBe(2);
    expect(await main(['register', '/tmp/x', '--chat-id', 'abc'], d.deps)).toBe(2);
    for (const bad of ['', '0x10', '1e3', '1.5']) {
      expect(await main(['register', '/tmp/x', `--chat-id=${bad}`], d.deps)).toBe(2);
    }
    expect(await main(['migrate', '--chat-id', '5'], d.deps)).toBe(2);
    expect(d.err.filter((l) => l.startsWith('Usage: antipod register'))).toHaveLength(7);
  });

  it('refuses without a bot token, since the chat cannot be checked', async () => {
    const home = createTempHome();
    const d = deps(home);
    const { telegramApi: _unused, ...withoutApi } = d.deps;
    expect(await main(['register', '/tmp/x', '--chat-id', '5'], withoutApi)).toBe(1);
    expect(d.err).toEqual(['antipod register: no TELEGRAM_BOT_TOKEN in secrets/antipod.env, so the chat cannot be checked']);
  });
});
