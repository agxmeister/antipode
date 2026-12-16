import { describe, expect, it } from 'vitest';
import { AnthropicUsageReader, KEYCHAIN_SERVICE, USAGE_BETA, USAGE_ENDPOINT, type CommandRunner } from '../../../src/adapters/anthropic-usage/reader.ts';
import type { Log } from '../../../src/core/ports/log.ts';

const TOKEN = 'sk-ant-oat01-SECRET-TOKEN-VALUE';
const CREDENTIALS = JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, refreshToken: 'r', subscriptionType: 'team' } });
const BODY = {
  five_hour: { utilization: 42, resets_at: '2026-11-08T19:00:00.123456+00:00' },
  seven_day: { utilization: 10, resets_at: '2026-11-12T08:00:00+00:00' },
  seven_day_opus: null,
  limits: [{ kind: 'five_hour', percent: 42, severity: 'ok', resets_at: '2026-11-08T19:00:00+00:00' }],
};

interface Captured {
  lines: string[];
  calls: Array<{ url: string; init: RequestInit | undefined }>;
  commands: Array<{ file: string; args: readonly string[] }>;
}

function capturingLog(lines: string[]): Log {
  const write = (fields: Record<string, unknown>, message: string): void => {
    lines.push(JSON.stringify({ ...fields, message }));
  };
  return { debug: write, info: write, warn: write, error: write };
}

function reader(options: { keychain?: CommandRunner; respond?: (init: RequestInit | undefined) => Promise<Response>; timeoutMs?: number } = {}) {
  const captured: Captured = { lines: [], calls: [], commands: [] };
  const keychain: CommandRunner = options.keychain ?? (async () => `${CREDENTIALS}\n`);
  const instance = new AnthropicUsageReader({
    run: async (file, args, runOptions) => {
      captured.commands.push({ file, args });
      return keychain(file, args, runOptions);
    },
    fetch: async (input, init) => {
      captured.calls.push({ url: String(input), init });
      return (options.respond ?? (async () => Response.json(BODY)))(init);
    },
    log: capturingLog(captured.lines),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  return { instance, captured };
}

describe('anthropic-usage WindowReader (AD-12, config-defaults Usage Window reading)', () => {
  it('reads the Keychain token on every call and maps five_hour and seven_day → weekly', async () => {
    const { instance, captured } = reader();
    expect(await instance.read()).toEqual({
      five_hour: { utilization: 42, resets_at: '2026-11-08T19:00:00.123Z' },
      weekly: { utilization: 10, resets_at: '2026-11-12T08:00:00.000Z' },
    });
    await instance.read();
    expect(captured.commands).toEqual([
      { file: 'security', args: ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-w'] },
      { file: 'security', args: ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-w'] },
    ]);
    expect(captured.calls).toHaveLength(2);
    expect(captured.calls[0]!.url).toBe(USAGE_ENDPOINT);
    const headers = captured.calls[0]!.init!.headers as Record<string, string>;
    expect(headers['Authorization']).toBe(`Bearer ${TOKEN}`);
    expect(headers['anthropic-beta']).toBe(USAGE_BETA);
    expect(captured.calls[0]!.init!.method).toBe('GET');
  });

  it('a missing Keychain item is null and calls no endpoint', async () => {
    const { instance, captured } = reader({
      keychain: async () => {
        throw new Error('security: The specified item could not be found in the keychain.');
      },
    });
    expect(await instance.read()).toBeNull();
    expect(captured.calls).toEqual([]);
  });

  it('a Keychain item without claudeAiOauth.accessToken is null', async () => {
    expect(await reader({ keychain: async () => '{"other":1}' }).instance.read()).toBeNull();
    expect(await reader({ keychain: async () => 'not json' }).instance.read()).toBeNull();
  });

  it.each([
    ['401', 401],
    ['500', 500],
    ['429', 429],
  ])('HTTP %s is null', async (_label, status) => {
    const { instance } = reader({ respond: async () => new Response('{"error":"x"}', { status }) });
    expect(await instance.read()).toBeNull();
  });

  it('a schema mismatch is null', async () => {
    const changed = { five_hour: { percent: 42 }, seven_day: BODY.seven_day };
    expect(await reader({ respond: async () => Response.json(changed) }).instance.read()).toBeNull();
    expect(await reader({ respond: async () => new Response('<html>', { status: 200 }) }).instance.read()).toBeNull();
  });

  it('a request with no answer before the timeout is null', async () => {
    const { instance } = reader({
      timeoutMs: 50,
      respond: (init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
        }),
    });
    expect(await instance.read()).toBeNull();
  });

  it('a network error is null', async () => {
    const { instance } = reader({
      respond: async () => {
        throw new TypeError(`fetch failed for Bearer ${TOKEN}`);
      },
    });
    expect(await instance.read()).toBeNull();
  });

  it('the token never appears in a log line, whatever fails', async () => {
    const lines: string[] = [];
    const failures: Array<(init: RequestInit | undefined) => Promise<Response>> = [
      async () => new Response(`bad token ${TOKEN}`, { status: 401 }),
      async () => new Response(`{"echo":"${TOKEN}"}`, { status: 200 }),
      async () => {
        throw new Error(`refused: Bearer ${TOKEN}`);
      },
    ];
    for (const respond of failures) {
      const { instance, captured } = reader({ respond });
      expect(await instance.read()).toBeNull();
      lines.push(...captured.lines);
    }
    const { instance: broken, captured } = reader({ keychain: async () => `{"claudeAiOauth":{"accessToken":"${TOKEN}"` });
    expect(await broken.read()).toBeNull();
    lines.push(...captured.lines);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line).not.toContain(TOKEN);
  });
});
