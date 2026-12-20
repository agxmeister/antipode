import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { openDatabaseReadOnly } from '../adapters/sqlite/db.ts';
import { SqliteStore } from '../adapters/sqlite/store.ts';
import { CHANNEL_SETTING, parseChannelHealth, type ChannelHealthRow } from '../core/domain/telegram.ts';
import { homePaths } from './home.ts';
import { LAUNCHD_LABEL } from './ops/upgrade.ts';
import { lockHolder } from './pid-lock.ts';
import { INSTANCE_ENV, readInstanceSecrets } from './secrets.ts';

/** Continuation lines line up under the value column. */
const INDENT = '          ';

export interface StatusReport {
  lines: string[];
  /** 0 only when the daemon runs and Telegram is up (Sprint Change Proposal 2026-12-19 §4.9). */
  code: number;
}

export interface StatusOptions {
  /** `$ANTIPOD_HOME`, resolved. */
  home: string;
  /** The launchd user id for the restart hint; `process.getuid()` by default. */
  uid?: number | undefined;
}

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

/** `YYYY-MM-DD HH:MM` in the system time zone. */
export function statusTime(iso: string): string {
  const date = new Date(iso);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** `/Users/me/.antipod/x` → `~/.antipod/x`. */
function tilde(path: string): string {
  const home = homedir();
  return path === home || path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}

interface Recorded {
  health: ChannelHealthRow | undefined;
  outbox: { pending: number; failed: number };
}

/** The health row and outbox counts, read-only; nothing when the database does not exist yet. */
function readRecorded(database: string): Recorded {
  if (!existsSync(database)) return { health: undefined, outbox: { pending: 0, failed: 0 } };
  const db = openDatabaseReadOnly(database);
  try {
    const store = new SqliteStore(db);
    return { health: parseChannelHealth(store.getSetting(CHANNEL_SETTING)), outbox: store.outboxCounts() };
  } finally {
    db.close();
  }
}

/**
 * `antipod status` (AD-23): whether the daemon runs (pid lock), the `telegram.channel` health with its
 * fix, and the outbox counts. Reads the database read-only and never creates the home.
 */
export function statusReport(options: StatusOptions): StatusReport {
  const paths = homePaths(options.home);
  const pid = lockHolder(paths.pidFile);
  const recorded = readRecorded(paths.database);
  const token = readInstanceSecrets(paths.secrets)['TELEGRAM_BOT_TOKEN'];
  const lines = [pid === undefined ? 'Daemon    not running' : `Daemon    running (pid ${pid})`];
  let up = false;
  const health = recorded.health;
  if (token === undefined || token === '') {
    lines.push(`Telegram  off · no TELEGRAM_BOT_TOKEN in secrets/${INSTANCE_ENV}`);
  } else if (health === undefined) {
    lines.push('Telegram  unknown · not polled yet');
  } else {
    const asOf = pid === undefined ? ` (as of ${statusTime(health.checked_at)})` : '';
    if (health.state === 'up') {
      up = true;
      lines.push(`Telegram  up${asOf}`);
    } else if (health.cause === 'other_poller') {
      lines.push(`Telegram  down since ${statusTime(health.since)} · another program is polling this bot (409)${asOf}`);
      lines.push(`${INDENT}Stop the other instance or bot client using this token.`);
    } else {
      const uid = options.uid ?? process.getuid?.() ?? '<uid>';
      lines.push(`Telegram  down since ${statusTime(health.since)} · bot token rejected (401)${asOf}`);
      lines.push(`${INDENT}Replace TELEGRAM_BOT_TOKEN in ${tilde(join(paths.secrets, INSTANCE_ENV))}, then restart:`);
      lines.push(`${INDENT}launchctl kickstart -k gui/${uid}/${LAUNCHD_LABEL}`);
    }
  }
  lines.push(`Outbox    ${recorded.outbox.pending} waiting · ${recorded.outbox.failed} failed`);
  return { lines, code: pid !== undefined && up ? 0 : 1 };
}
