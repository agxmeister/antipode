import { describe, expect, it } from 'vitest';
import { DesktopAlerter, type AlertRunner } from '../../../src/adapters/host/alerter.ts';
import type { Log } from '../../../src/core/ports/log.ts';

function recordingLog(): Log & { events: Array<{ level: string; event: unknown }> } {
  const events: Array<{ level: string; event: unknown }> = [];
  const at = (level: string) => (fields: Record<string, unknown>) => events.push({ level, event: fields['event'] });
  return { events, debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

function recordingRunner(failure?: Error): { run: AlertRunner; calls: Array<{ command: string; args: readonly string[] }> } {
  const calls: Array<{ command: string; args: readonly string[] }> = [];
  return {
    calls,
    run: async (command, args) => {
      calls.push({ command, args });
      if (failure !== undefined) throw failure;
    },
  };
}

const TITLE = "Antipode can't reach Telegram";
const BODY = `Bot token "rejected"; it's \\ fine`;

describe('DesktopAlerter', () => {
  it('on macOS runs osascript with title and body as argv, unquoted', async () => {
    const runner = recordingRunner();
    await new DesktopAlerter({ run: runner.run, platform: 'darwin' }).alert(TITLE, BODY);
    expect(runner.calls).toEqual([
      {
        command: 'osascript',
        args: ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', TITLE, BODY],
      },
    ]);
  });

  it('on Linux runs notify-send; without it, only a log line', async () => {
    const runner = recordingRunner();
    await new DesktopAlerter({ run: runner.run, platform: 'linux' }).alert(TITLE, BODY);
    expect(runner.calls).toEqual([{ command: 'notify-send', args: [TITLE, BODY] }]);

    const missing = recordingRunner(Object.assign(new Error('spawn notify-send ENOENT'), { code: 'ENOENT' }));
    const log = recordingLog();
    await expect(new DesktopAlerter({ run: missing.run, platform: 'linux', log }).alert(TITLE, BODY)).resolves.toBeUndefined();
    expect(log.events).toEqual([{ level: 'warn', event: 'desktop_alert_unavailable' }]);
  });

  it('elsewhere only logs', async () => {
    const runner = recordingRunner();
    const log = recordingLog();
    await new DesktopAlerter({ run: runner.run, platform: 'win32', log }).alert(TITLE, BODY);
    expect(runner.calls).toEqual([]);
    expect(log.events).toEqual([{ level: 'warn', event: 'desktop_alert_unavailable' }]);
  });

  it('logs a failed alert and never throws', async () => {
    const runner = recordingRunner(new Error('osascript exited 1'));
    const log = recordingLog();
    await expect(new DesktopAlerter({ run: runner.run, platform: 'darwin', log }).alert(TITLE, BODY)).resolves.toBeUndefined();
    expect(log.events).toEqual([{ level: 'error', event: 'desktop_alert_failed' }]);
  });
});
