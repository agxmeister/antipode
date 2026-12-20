import { expect } from 'vitest';
import { bootDaemon, type BootOptions, type Daemon } from '../../src/app/daemon.ts';
import type { Alerter } from '../../src/core/ports/alerter.ts';
import type { StepRunner } from '../../src/core/ports/step-runner.ts';
import type { WindowReader } from '../../src/core/ports/window-reader.ts';
import { fakeClaudeDir, pathWithFakeClaude, setFakeRuns, type FakeRun } from './claude.ts';
import { fakeClock, type FakeClock } from './clock.ts';
import { createTempHome, OWNER_ID, type TempHome } from './home.ts';
import { fakeTelegram, type FakeTelegram } from './telegram.ts';

/**
 * A daemon over the AD-24 fakes: a scratch `ANTIPOD_HOME`, the fake `claude` first on `PATH` playing `runs`,
 * a grammY transformer that answers `getChat` and `getMe` as a supergroup the bot reads in full, and a fake clock.
 */
export interface DaemonHarness {
  daemon: Daemon;
  /** How the daemon was booted: a restart boots again with these. */
  boot: BootOptions;
  home: TempHome;
  clock: FakeClock;
  tg: FakeTelegram;
  /** The fake `claude`'s state directory: `setFakeRuns`, `fakeCalls`. */
  fake: string;
  /** Desktop alerts the daemon raised, as `{title, body}`; no real notification is shown (AD-24). */
  alerts: { title: string; body: string }[];
}

export interface DaemonHarnessOptions {
  runs?: FakeRun[];
  /** Extra `config.yaml` keys next to `owner`. */
  config?: Record<string, unknown>;
  /** The container step Runner (Podman has its own adapter test). */
  containerRunner?: StepRunner;
  /** The usage-window reader; without one the fake `security` on PATH finds no Keychain item (no reading). */
  windowReader?: WindowReader;
  /** The desktop alerter; by default a fake that records into `alerts`. */
  alerter?: Alerter;
}

/** Daemons to stop after each test; a test that restarts one swaps it here. */
export const running: Daemon[] = [];

/** Stops every daemon `bootFakeDaemon` started; call it from `afterEach`. */
export async function stopDaemons(): Promise<void> {
  for (const daemon of running.splice(0)) await daemon.stop('test');
}

export async function bootFakeDaemon(options: DaemonHarnessOptions = {}): Promise<DaemonHarness> {
  const home = createTempHome({ owner: { telegram_user_id: OWNER_ID }, ...options.config });
  const fake = fakeClaudeDir(home.root);
  setFakeRuns(fake, options.runs ?? [{}]);
  const tg = fakeTelegram();
  tg.respond('getChat', (payload) => ({ id: payload['chat_id'], type: 'supergroup', title: 'Antipode · Training' }));
  tg.respond('getMe', () => ({ id: 1, is_bot: true, first_name: 'Antipode', username: 'antipode_bot', can_read_all_group_messages: true }));
  const clock = fakeClock();
  const alerts: { title: string; body: string }[] = [];
  const alerter: Alerter = options.alerter ?? {
    alert: async (title, body) => {
      alerts.push({ title, body });
    },
  };
  const boot: BootOptions = {
    env: { ...home.env, PATH: pathWithFakeClaude() },
    clock,
    telegramApi: tg.api,
    timeZone: 'UTC',
    stageKillGraceMs: 300,
    alerter,
    ...(options.containerRunner === undefined ? {} : { containerRunner: options.containerRunner }),
    ...(options.windowReader === undefined ? {} : { windowReader: options.windowReader }),
  };
  const daemon = await bootDaemon(boot);
  running.push(daemon);
  return { daemon, boot, home, clock, tg, fake, alerts };
}

/**
 * Holds the bootstrap Task a registration just created, so a test about feature Tasks runs no bootstrap
 * Stage and its features stay behind the bootstrap gate (AD-11): the bootstrap is paused. Call it right
 * after `register` resolves, before anything awaits I/O: registration creates the bootstrap after its last
 * git call, so no scheduler tick can start it in between, and the check below fails loudly if one did.
 */
export async function holdBootstrap(daemon: Daemon, projectId: string): Promise<void> {
  const bootstrap = daemon.store
    .tasksInStates(['queued'])
    .find((task) => task.project_id === projectId && task.kind === 'bootstrap');
  if (bootstrap === undefined) throw new Error('the registration created no queued bootstrap');
  await daemon.coordinator.applyEvent(bootstrap.id, { type: 'pause' });
  expect(daemon.store.stageEventsOfTask(bootstrap.id).map((row) => row.event_type)).toEqual(['bootstrap_created', 'pause']);
}
