import { execFile } from 'node:child_process';
import { z } from 'zod';
import { silentLog, type Log } from '../../core/ports/log.ts';
import type { UsageReading, WindowReader } from '../../core/ports/window-reader.ts';

/** The OAuth usage endpoint Claude Code's own `/usage` reads (config-defaults → Usage Window reading). */
export const USAGE_ENDPOINT = 'https://api.anthropic.com/api/oauth/usage';
export const USAGE_BETA = 'oauth-2025-04-20';
/** The macOS Keychain item Claude Code keeps its OAuth credentials in. */
export const KEYCHAIN_SERVICE = 'Claude Code-credentials';
/** How long the Keychain read and the request may take together before the reading is `null`. */
export const DEFAULT_TIMEOUT_MS = 10_000;

/** Runs a command and resolves its stdout; rejects on a non-zero exit. */
export type CommandRunner = (file: string, args: readonly string[], options: { timeoutMs: number; env?: NodeJS.ProcessEnv | undefined }) => Promise<string>;

export interface AnthropicUsageReaderOptions {
  /** `fetch`; the global one by default. Tests pass a fake: the endpoint is never called from a test. */
  fetch?: typeof fetch;
  /** Runs the Keychain command; `execFile` by default. Tests pass a fake. */
  run?: CommandRunner;
  /** The Keychain command; `security` on `env.PATH` by default. */
  security?: string;
  /** Environment of the Keychain command (its `PATH`); the daemon's by default. */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  log?: Log;
}

const execRunner: CommandRunner = (file, args, options) =>
  new Promise((resolve, reject) => {
    execFile(file, [...args], { timeout: options.timeoutMs, encoding: 'utf8', ...(options.env === undefined ? {} : { env: options.env }) }, (error, stdout) => {
      if (error !== null) reject(error);
      else resolve(stdout);
    });
  });

const credentialsSchema = z.object({ claudeAiOauth: z.object({ accessToken: z.string().min(1) }) });

const windowSchema = z.object({
  utilization: z.number().nonnegative(),
  resets_at: z.iso.datetime({ offset: true }),
});

/** The fields the reader maps; everything else in the response is ignored. */
const responseSchema = z.object({ five_hour: windowSchema, seven_day: windowSchema });

/** Why a reading is `null`; logged, never with the token. */
type Failure = 'keychain' | 'credentials' | 'unauthorized' | 'http' | 'timeout' | 'schema' | 'network';

class ReadFailure extends Error {
  readonly failure: Failure;
  constructor(failure: Failure, message: string) {
    super(message);
    this.failure = failure;
  }
}

function normalize(window: z.infer<typeof windowSchema>): { utilization: number; resets_at: string } {
  return { utilization: window.utilization, resets_at: new Date(window.resets_at).toISOString() };
}

/**
 * The `anthropic-usage` WindowReader (AD-12): on every call reads Claude Code's OAuth token from the
 * Keychain and asks the undocumented usage endpoint for the five-hour and seven-day windows. A missing
 * Keychain item, a 401, any other non-200, a timeout or a response it cannot map is `null`, never a throw.
 * The token never reaches a log line or an error message.
 */
export class AnthropicUsageReader implements WindowReader {
  readonly #fetch: typeof fetch;
  readonly #run: CommandRunner;
  readonly #security: string;
  readonly #env: NodeJS.ProcessEnv | undefined;
  readonly #timeoutMs: number;
  readonly #log: Log;

  constructor(options: AnthropicUsageReaderOptions = {}) {
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#run = options.run ?? execRunner;
    this.#security = options.security ?? 'security';
    this.#env = options.env;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#log = options.log ?? silentLog;
  }

  async read(): Promise<UsageReading | null> {
    try {
      return await this.#read();
    } catch (error) {
      const failure = error instanceof ReadFailure ? error.failure : 'network';
      // Only our own messages, which never carry the token; anything else is reduced to its kind.
      const detail = error instanceof ReadFailure ? error.message : 'request failed';
      this.#log.debug({ event: 'usage_read_failed', failure, detail }, 'usage_read_failed');
      return null;
    }
  }

  async #read(): Promise<UsageReading> {
    const deadline = Date.now() + this.#timeoutMs;
    const token = await this.#token();
    const remaining = Math.max(1, deadline - Date.now());
    let response: Response;
    try {
      response = await this.#fetch(USAGE_ENDPOINT, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': USAGE_BETA, Accept: 'application/json' },
        signal: AbortSignal.timeout(remaining),
      });
    } catch (error) {
      const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      throw new ReadFailure(timedOut ? 'timeout' : 'network', timedOut ? `no answer within ${this.#timeoutMs} ms` : 'request failed');
    }
    if (response.status === 401) throw new ReadFailure('unauthorized', 'HTTP 401');
    if (response.status !== 200) throw new ReadFailure('http', `HTTP ${response.status}`);
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new ReadFailure('schema', 'response is not JSON');
    }
    const parsed = responseSchema.safeParse(body);
    if (!parsed.success) throw new ReadFailure('schema', 'response does not match the expected windows');
    return { five_hour: normalize(parsed.data.five_hour), weekly: normalize(parsed.data.seven_day) };
  }

  /** `claudeAiOauth.accessToken` of the Keychain item, read afresh: Claude Code refreshes it on its own runs. */
  async #token(): Promise<string> {
    let stdout: string;
    try {
      stdout = await this.#run(this.#security, ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-w'], { timeoutMs: this.#timeoutMs, env: this.#env });
    } catch {
      throw new ReadFailure('keychain', `no readable Keychain item ${KEYCHAIN_SERVICE}`);
    }
    let json: unknown;
    try {
      json = JSON.parse(stdout.trim());
    } catch {
      throw new ReadFailure('credentials', 'the Keychain item is not JSON');
    }
    const parsed = credentialsSchema.safeParse(json);
    if (!parsed.success) throw new ReadFailure('credentials', 'the Keychain item has no claudeAiOauth.accessToken');
    return parsed.data.claudeAiOauth.accessToken;
  }
}
