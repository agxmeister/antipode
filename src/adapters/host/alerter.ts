import { execFile } from 'node:child_process';
import type { Alerter } from '../../core/ports/alerter.ts';
import { silentLog, type Log } from '../../core/ports/log.ts';

/** How long one alert command may take before it is killed. */
const ALERT_TIMEOUT_MS = 10_000;

/** Runs `command` with `args` (no shell); rejects with the spawn or exit error. */
export type AlertRunner = (command: string, args: readonly string[]) => Promise<void>;

export const execAlert: AlertRunner = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(command, [...args], { timeout: ALERT_TIMEOUT_MS, killSignal: 'SIGKILL' }, (error) => (error === null ? resolve() : reject(error)));
  });

/** The AppleScript that shows `item 1 of argv` as the title and `item 2` as the body; argv needs no quoting. */
export const OSASCRIPT_ARGS = ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run'] as const;

export interface DesktopAlerterOptions {
  /** Defaults to `execAlert`; tests pass a fake. */
  run?: AlertRunner;
  /** Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  log?: Log;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The host `Alerter` (AD-19): a desktop notification, `osascript` on macOS and `notify-send` on Linux.
 * Where neither works (no `notify-send`, another platform) the alert is only a log line. Failures are
 * logged, never thrown.
 */
export class DesktopAlerter implements Alerter {
  readonly #run: AlertRunner;
  readonly #platform: NodeJS.Platform;
  readonly #log: Log;

  constructor(options: DesktopAlerterOptions = {}) {
    this.#run = options.run ?? execAlert;
    this.#platform = options.platform ?? process.platform;
    this.#log = options.log ?? silentLog;
  }

  async alert(title: string, body: string): Promise<void> {
    const fields = { title, body, platform: this.#platform };
    let command: { name: string; args: string[] };
    if (this.#platform === 'darwin') {
      command = { name: 'osascript', args: [...OSASCRIPT_ARGS, title, body] };
    } else if (this.#platform === 'linux') {
      command = { name: 'notify-send', args: [title, body] };
    } else {
      this.#log.warn({ event: 'desktop_alert_unavailable', ...fields }, 'desktop_alert_unavailable');
      return;
    }
    try {
      await this.#run(command.name, command.args);
      this.#log.info({ event: 'desktop_alert', ...fields }, 'desktop_alert');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.#log.warn({ event: 'desktop_alert_unavailable', ...fields, command: command.name }, 'desktop_alert_unavailable');
        return;
      }
      this.#log.error({ event: 'desktop_alert_failed', ...fields, command: command.name, error: errorText(error) }, 'desktop_alert_failed');
    }
  }
}
