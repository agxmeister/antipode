import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STUCK_FOOTER } from '../../src/adapters/telegram/cards/stuck-card.ts';
import { bootDaemon, type BootOptions, type Daemon } from '../../src/app/daemon.ts';
import { STUCK_TOAST } from '../../src/app/stuck.ts';
import type { Task } from '../../src/core/domain/task.ts';
import type { StepResult, StepRunner, StepSpec } from '../../src/core/ports/step-runner.ts';
import type { WindowReader } from '../../src/core/ports/window-reader.ts';
import { fakeCalls, setFakeRuns, type FakeRun } from '../helpers/claude.ts';
import type { FakeClock } from '../helpers/clock.ts';
import { createTempRemote, git, validRecipe, type TempRemote } from '../helpers/git.ts';
import { mp4Bytes } from '../helpers/evidence.ts';
import { bootFakeDaemon, holdBootstrap, running, stopDaemons } from '../helpers/daemon.ts';
import { CHAT_ID, tapUpdate, textUpdate, type FakeTelegram } from '../helpers/telegram.ts';
import { ACCEPTED_LINE } from '../../src/adapters/telegram/cards/review.ts';
import { STALE_TAP_TOAST } from '../../src/adapters/telegram/poller.ts';
import { REVIEW_TOAST } from '../../src/app/review.ts';
import { correctionTarget } from '../../src/app/intake.ts';
import type { OutboxRow } from '../../src/core/domain/telegram.ts';

afterEach(stopDaemons);

const done = (summary: string): FakeRun => ({ structured_output: { status: 'done', summary } });
const verdict = (value: 'pass' | 'blocking' | 'nonblocking', findings: Array<{ criterion_id: string; blocking: boolean; note: string }> = []): FakeRun => ({
  structured_output: { verdict: value, findings },
});
const triage = (decision: 'rerun' | 'park' | 'stuck', reason: string): FakeRun => ({ structured_output: { decision, reason } });
/** A Stage that stays running, so the Task rests in the state that launched it. */
const HOLD: FakeRun = { structured_output: { status: 'done', summary: 'held' }, sleepMs: 60_000 };

/** A container step Runner that runs until its signal aborts, recording the abort. */
function hangingRunner(): { runner: StepRunner; specs: StepSpec[]; aborted: () => boolean } {
  const specs: StepSpec[] = [];
  let aborted = false;
  return {
    specs,
    aborted: () => aborted,
    runner: {
      refusal: () => undefined,
      run: (spec, signal) => {
        specs.push(spec);
        return new Promise((resolve) => {
          signal?.addEventListener('abort', () => {
            aborted = true;
            resolve({ outcome: 'timeout', exit_code: null });
          });
        });
      },
    },
  };
}

/** The `cmd` of the fake `evidence` step: it writes `evidence` files into its `ANTIPOD_OUT`. */
const EVIDENCE_CMD = 'make-evidence';
/** A Recipe whose `evidence` step is a container step the scripted Runner plays. */
const EVIDENCE_RECIPE = `name: training
evidence_kinds: [screenshot, screencast, file]
steps:
  test:     { runner: container, image: busybox, cmd: run-tests, timeout: 1m }
  evidence: { runner: container, image: busybox, cmd: ${EVIDENCE_CMD}, timeout: 1m }
`;

/**
 * A container step Runner (AD-24 fake) that plays `results` in order, the last repeating, and writes each
 * log. The `evidence` step instead writes `evidence` (name → content) into its `ANTIPOD_OUT` and exits 0.
 */
type EvidenceScript = Record<string, Buffer | string> | ((out: string, run: number) => void);

/** The `cmd` of the fake `release` step. */
const RELEASE_CMD = 'do-release';
/**
 * One run of the fake `release` step: its result and log, the `release.txt` it writes into `ANTIPOD_OUT`,
 * or `hang` to run until its signal aborts.
 */
type ReleaseRun = (StepResult & { log?: string; label?: string }) | { hang: true };

/** A run of a scripted step: its result and log, or `hang` to run until its signal aborts. */
type ScriptedRun = (StepResult & { log?: string }) | { hang: true; /** How long the step takes to stop once aborted. */ stopMs?: number };

function scriptedRunner(
  results: ScriptedRun[],
  evidence: EvidenceScript = {},
  releases: ReleaseRun[] = [{ outcome: 'exited', exit_code: 0 }],
): { runner: StepRunner; specs: StepSpec[]; releaseSpecs: StepSpec[] } {
  const specs: StepSpec[] = [];
  const releaseSpecs: StepSpec[] = [];
  let evidenceRuns = 0;
  return {
    specs,
    releaseSpecs,
    runner: {
      refusal: () => undefined,
      run: async (spec, signal) => {
        if (spec.cmd === RELEASE_CMD) {
          const release = releases[Math.min(releaseSpecs.length, releases.length - 1)]!;
          releaseSpecs.push(spec);
          if ('hang' in release) {
            return new Promise((resolve) => signal?.addEventListener('abort', () => resolve({ outcome: 'timeout', exit_code: null })));
          }
          mkdirSync(dirname(spec.logPath), { recursive: true });
          appendFileSync(spec.logPath, release.log ?? 'released\n');
          if (release.label !== undefined) writeFileSync(join(spec.env['ANTIPOD_OUT']!, 'release.txt'), release.label);
          return { outcome: release.outcome, exit_code: release.exit_code };
        }
        if (spec.cmd === EVIDENCE_CMD) {
          evidenceRuns += 1;
          if (typeof evidence === 'function') {
            evidence(spec.env['ANTIPOD_OUT']!, evidenceRuns);
            return { outcome: 'exited', exit_code: 0 };
          }
          for (const [name, data] of Object.entries(evidence)) {
            const file = join(spec.env['ANTIPOD_OUT']!, name);
            mkdirSync(dirname(file), { recursive: true });
            writeFileSync(file, data);
          }
          return { outcome: 'exited', exit_code: 0 };
        }
        const result = results[Math.min(specs.length, results.length - 1)]!;
        specs.push(spec);
        if ('hang' in result) {
          return new Promise((resolve) => signal?.addEventListener('abort', () => setTimeout(() => resolve({ outcome: 'timeout', exit_code: null }), result.stopMs ?? 0)));
        }
        mkdirSync(dirname(spec.logPath), { recursive: true });
        appendFileSync(spec.logPath, result.log ?? 'ok\n');
        return { outcome: result.outcome, exit_code: result.exit_code };
      },
    },
  };
}

function contract(budget?: number): string {
  return `title: Rest timer
goal: Add a rest timer after each set.
criteria:
  - text: timer starts after a set
    required_evidence: screencast
  - text: default is 90 s
    required_evidence: screenshot
${budget === undefined ? '' : `iteration_budget: ${budget}\n`}`;
}

interface Harness {
  daemon: Daemon;
  /** How the daemon was booted: a restart boots again with these. */
  boot: BootOptions;
  /** The fake `release` step's runs so far. */
  releaseSpecs: StepSpec[];
  clock: FakeClock;
  tg: FakeTelegram;
  remote: TempRemote;
  fake: string;
  task: Task;
  specs: StepSpec[];
  worktree: string;
  /** Applies `scheduler_start` to the approved Task. */
  start(): Promise<void>;
  stateOf(): string | undefined;
  /** Sends of the Stuck card. */
  stuckSends(): Array<Record<string, unknown>>;
  /** The newest rendering of the newest Stuck card: its last edit, else its send. */
  stuckCard(): Record<string, unknown>;
  buttons(): string[];
  tap(text: string): void;
  toasts(): unknown[];
  briefs(): string[];
}

let updateId = 0;

async function harness(
  runs: FakeRun[],
  options: { budget?: number; tests?: ScriptedRun[]; recipe?: string; runner?: StepRunner; evidence?: EvidenceScript; releases?: ReleaseRun[]; windowReader?: WindowReader } = {},
): Promise<Harness> {
  const remote = createTempRemote();
  remote.commit({ 'antipod.yaml': options.recipe ?? validRecipe(), '.antipod/inbox/timer.yaml': contract(options.budget) });
  const { runner, specs, releaseSpecs } = scriptedRunner(options.tests ?? [{ outcome: 'exited', exit_code: 0 }], options.evidence, options.releases);
  const { daemon, boot, clock, tg, fake } = await bootFakeDaemon({
    runs,
    containerRunner: options.runner ?? runner,
    ...(options.windowReader === undefined ? {} : { windowReader: options.windowReader }),
  });
  const registered = await daemon.registration.register({ repo: remote.dir, chatId: CHAT_ID });
  if (!registered.ok) throw new Error(registered.reason);
  await holdBootstrap(daemon, registered.project.id);
  await daemon.tick();
  await vi.waitFor(() => expect(daemon.store.tasksInStates(['awaiting_approval'])).toHaveLength(1), { timeout: 10_000 });
  const draft = daemon.store.tasksInStates(['awaiting_approval'])[0]!;
  const approved = await daemon.coordinator.approveDraft(draft.id, { config_sha: remote.sha('main'), evidence_kinds: ['screenshot', 'screencast', 'file'] });
  if (!approved.ok) throw new Error(approved.reason);
  await vi.waitFor(() => expect(daemon.store.effectsOfTask(draft.id).find((row) => row.kind === 'prepare_branch')?.status).toBe('done'));
  const task = daemon.store.getTask(draft.id)!;
  const sends = () => daemon.store.outboxOfChat(CHAT_ID).filter((row) => row.kind === 'stuck_card' && row.payload.method === 'sendMessage');
  const h: Harness = {
    daemon,
    boot,
    releaseSpecs,
    clock,
    tg,
    remote,
    fake,
    task,
    specs,
    worktree: join(daemon.paths.data, 'worktrees', 'training', String(task.task_no)),
    async start() {
      await daemon.coordinator.applyEvent(task.id, { type: 'scheduler_start' });
    },
    stateOf: () => daemon.store.getTask(task.id)?.state,
    stuckSends: () => tg.callsOf('sendMessage').filter((call) => String(call['text']).includes('· Stuck')),
    stuckCard() {
      const latest = sends().at(-1);
      const edits = daemon.store
        .outboxOfChat(CHAT_ID)
        .filter((row) => row.kind === 'stuck_card' && row.payload.method === 'editMessageText' && row.target_outbox_id === latest?.id && row.status === 'sent');
      return (edits.at(-1)?.payload.params ?? latest?.payload.params ?? {}) as Record<string, unknown>;
    },
    buttons() {
      const markup = h.stuckCard()['reply_markup'] as { inline_keyboard: Array<Array<{ text: string }>> } | undefined;
      return markup?.inline_keyboard.flat().map((button) => button.text) ?? [];
    },
    tap(text) {
      const markup = h.stuckCard()['reply_markup'] as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
      const button = markup.inline_keyboard.flat().find((b) => b.text === text);
      if (button === undefined) throw new Error(`no button ${text}`);
      updateId += 1;
      tg.pushUpdates(tapUpdate(updateId, button.callback_data, { messageId: sends().at(-1)!.sent_message_id! }));
    },
    toasts: () => tg.callsOf('answerCallbackQuery').map((call) => call['text']),
    briefs: () => fakeCalls(fake).map((call) => call.stdin),
  };
  return h;
}

function appliedTypes(h: Harness): string[] {
  return h.daemon.store
    .stageEventsOfTask(h.task.id)
    .filter((row) => row.status === 'applied')
    .map((row) => row.event_type);
}

describe('the implement, validate and triage loop (CAP-13, CAP-19, CAP-20)', () => {
  it('blocking then pass: evidencing with budget_used 2, the Branch pushed to origin, the blocking note in the second brief (AC 1)', async () => {
    const note = 'the timer never starts after the last set';
    const h = await harness([done('added the timer'), verdict('blocking', [{ criterion_id: 'AC1', blocking: true, note }]), done('started it after the last set too'), verdict('pass'), HOLD]);
    await h.start();
    await vi.waitFor(() => expect(h.stateOf()).toBe('evidencing'), { timeout: 15_000 });
    expect(h.daemon.store.getTask(h.task.id)).toMatchObject({ budget_used: 2 });
    expect(appliedTypes(h)).toEqual(expect.arrayContaining(['implementer_done', 'test_passed', 'blocking_findings', 'pass']));
    // Pushed after every done Implementer: origin's Branch head is the worktree head.
    const branch = `antipod/${h.task.task_no}-rest-timer`;
    expect(git(h.remote.dir, 'rev-parse', `refs/heads/${branch}`)).toBe(git(h.worktree, 'rev-parse', 'HEAD'));
    expect(h.specs).toHaveLength(2);
    const [first, , second, validator] = h.briefs();
    expect(first).toContain('AC1 [screencast]: timer starts after a set');
    expect(first).not.toContain('What the last lap left');
    expect(second).toContain('Blocking findings of the Validator:');
    expect(second).toContain(`- AC1: ${note}`);
    // The Validator judges the Branch, never the Implementer's summary (CAP-19).
    expect(validator).toContain(`Branch: \`${branch}\``);
    expect(validator).not.toContain('started it after the last set too');
    // The outputs are on the Stage rows the briefs were rendered from (AD-21).
    expect(h.daemon.store.stagesOfTask(h.task.id, 'test').map((stage) => stage.output)).toEqual([
      expect.objectContaining({ exit_code: 0, outcome: 'exited' }),
      expect.objectContaining({ exit_code: 0, outcome: 'exited' }),
    ]);
  });

  it('a failing test sends the Task back with a budget unit and the log tail in the brief', async () => {
    const h = await harness([done('added the timer'), done('fixed the test'), HOLD], {
      tests: [{ outcome: 'exited', exit_code: 1, log: 'compiling\nFAILED TimerTest > startsAfterSet\n' }, { outcome: 'exited', exit_code: 0 }],
    });
    await h.start();
    await vi.waitFor(() => expect(appliedTypes(h)).toContain('test_passed'), { timeout: 15_000 });
    expect(appliedTypes(h)).toContain('test_failed');
    expect(h.daemon.store.getTask(h.task.id)?.budget_used).toBe(2);
    const second = h.briefs()[1]!;
    expect(second).toContain('The Recipe `test` step exited 1');
    expect(second).toContain('FAILED TimerTest > startsAfterSet');
  });

  it('a Recipe without a test step passes testing right after the push', async () => {
    const recipe = 'name: training\nevidence_kinds: [screenshot, screencast, file]\nsteps:\n  build: { runner: container, image: busybox, cmd: "true", timeout: 1m }\n';
    const h = await harness([done('added the timer'), HOLD], { recipe });
    await h.start();
    await vi.waitFor(() => expect(h.stateOf()).toBe('validating'), { timeout: 15_000 });
    expect(h.specs).toEqual([]);
    expect(git(h.remote.dir, 'rev-parse', `refs/heads/antipod/${h.task.task_no}-rest-timer`)).toBe(git(h.worktree, 'rev-parse', 'HEAD'));
  });

  it('non-blocking findings parked by Triage become P1..Pn and the Task goes on to evidencing', async () => {
    const findings = [
      { criterion_id: 'AC1', blocking: false, note: 'the beep is quiet' },
      { criterion_id: 'AC2', blocking: false, note: 'the label says secs' },
    ];
    const h = await harness([done('added the timer'), verdict('nonblocking', findings), triage('park', 'cosmetic only'), HOLD]);
    await h.start();
    await vi.waitFor(() => expect(h.stateOf()).toBe('evidencing'), { timeout: 15_000 });
    const triageStage = h.daemon.store.stagesOfTask(h.task.id, 'triage')[0]!;
    expect(h.daemon.store.parkedFindings(h.task.id)).toEqual([
      expect.objectContaining({ p_no: 1, criterion_id: 'AC1', note: 'the beep is quiet', status: 'open', source_stage_id: triageStage.id }),
      expect.objectContaining({ p_no: 2, criterion_id: 'AC2', note: 'the label says secs', status: 'open', source_stage_id: triageStage.id }),
    ]);
    expect(h.briefs()[2]).toContain("### The Validator's non-blocking findings");
    expect(h.briefs()[2]).toContain('- AC2: the label says secs');
    expect(h.daemon.store.getTask(h.task.id)?.budget_used).toBe(1);
  });

  it('budget 1, blocking, Triage rerun: one loud Stuck card with the reason; Raise budget +2 resumes with limit 3 (AC 2)', async () => {
    const h = await harness(
      [done('added the timer'), verdict('blocking', [{ criterion_id: 'AC1', blocking: true, note: 'never starts' }]), triage('rerun', 'AC1 needs a different approach'), HOLD],
      { budget: 1 },
    );
    await h.start();
    await vi.waitFor(() => expect(h.stuckSends()).toHaveLength(1), { timeout: 15_000 });
    expect(h.daemon.store.getTask(h.task.id)).toMatchObject({ state: 'stuck', stuck_reason: 'AC1 needs a different approach', budget_used: 1, budget_limit: 1 });
    expect(appliedTypes(h)).toEqual(expect.arrayContaining(['blocking_findings', 'budget_spent', 'rerun']));
    // The Triage was told the budget is spent.
    expect(h.briefs()[2]).toContain('The Iteration Budget is spent');
    expect(h.briefs()[2]).toContain('Iteration Budget: 1/1 used.');
    const [card] = h.stuckSends();
    expect(card!['disable_notification']).toBe(false);
    expect(card!['text']).toBe(
      [`🧱 <b>#${h.task.task_no} · Rest timer</b> · Stuck`, 'AC1 needs a different approach', '', 'Lap 1: added the timer', '', STUCK_FOOTER].join('\n'),
    );
    expect(h.buttons()).toEqual(['Raise budget +2', 'Cancel Task']);

    h.tap('Raise budget +2');
    await vi.waitFor(() => expect(h.daemon.store.getTask(h.task.id)?.state).toBe('implementing'));
    expect(h.daemon.store.getTask(h.task.id)).toMatchObject({ budget_limit: 3, budget_used: 2, stuck_reason: null });
    await vi.waitFor(() => expect(h.toasts()).toEqual([STUCK_TOAST.raised(2)]));
    await vi.waitFor(() => expect(h.buttons()).toEqual([]));
    expect(String(h.stuckCard()['text']).endsWith('Lap 1: added the timer\n\n⏳ Budget +2 · resuming')).toBe(true);
    expect(h.stuckSends()).toHaveLength(1);
  });

  it('a park that a spent budget turns into stuck parks nothing', async () => {
    const findings = [
      { criterion_id: 'AC1', blocking: true, note: 'never starts' },
      { criterion_id: 'AC2', blocking: false, note: 'label says secs' },
    ];
    const h = await harness([done('added the timer'), verdict('blocking', findings), triage('park', 'cosmetic left, AC1 open'), HOLD], { budget: 1 });
    await h.start();
    await vi.waitFor(() => expect(h.stuckSends()).toHaveLength(1), { timeout: 15_000 });
    expect(h.daemon.store.getTask(h.task.id)).toMatchObject({ state: 'stuck', stuck_reason: 'cosmetic left, AC1 open' });
    expect(h.daemon.store.parkedFindings(h.task.id)).toEqual([]);
  });

  it('resume right after a pause launches the new Implementer only once the old process has exited (retro R10)', async () => {
    const h = await harness([{ ...HOLD, ignoreSigint: true }, HOLD]);
    await h.start();
    await vi.waitFor(() => expect(fakeCalls(h.fake)).toHaveLength(1), { timeout: 10_000 });
    const first = fakeCalls(h.fake)[0]!.pid;
    await h.daemon.coordinator.pauseTask(h.task.id);
    await h.daemon.coordinator.resumeTask(h.task.id);
    await h.daemon.coordinator.idle();
    // The queue did not wait for the old process: other effects still run.
    await h.daemon.executor.drain();
    expect(() => process.kill(first, 0)).not.toThrow();
    expect(fakeCalls(h.fake)).toHaveLength(1);
    await vi.waitFor(() => expect(fakeCalls(h.fake)).toHaveLength(2), { timeout: 10_000 });
    expect(() => process.kill(first, 0)).toThrow();
    expect(h.stateOf()).toBe('implementing');
  });

  it('pausing during testing aborts the test step through cancel_stage and applies no test result', async () => {
    const hanging = hangingRunner();
    const h = await harness([done('added the timer')], { runner: hanging.runner });
    await h.start();
    await vi.waitFor(() => expect(hanging.specs).toHaveLength(1), { timeout: 15_000 });
    expect(h.stateOf()).toBe('testing');
    await h.daemon.coordinator.applyEvent(h.task.id, { type: 'pause' });
    await vi.waitFor(() => expect(hanging.aborted()).toBe(true));
    await vi.waitFor(() => expect(h.daemon.testStep.running()).toEqual([]));
    expect(h.stateOf()).toBe('paused');
    expect(appliedTypes(h)).not.toContain('test_passed');
    expect(appliedTypes(h)).not.toContain('test_failed');
    expect(h.daemon.store.stagesOfTask(h.task.id, 'test')[0]).toMatchObject({ status: 'cancelled', reason: 'pause' });
  });

  it('Cancel Task asks to confirm; Keep restores; Confirm cancels with the Branch kept; a later tap is stale', async () => {
    const h = await harness([done('added the timer'), verdict('nonblocking', [{ criterion_id: 'AC2', blocking: false, note: 'shows 60 s' }]), triage('stuck', 'the Owner must pick the default')]);
    await h.start();
    await vi.waitFor(() => expect(h.stuckSends()).toHaveLength(1), { timeout: 15_000 });
    expect(h.daemon.store.getTask(h.task.id)?.stuck_reason).toBe('the Owner must pick the default');

    h.tap('Cancel Task');
    await vi.waitFor(() => expect(h.buttons()).toEqual([`Confirm cancel #${h.task.task_no}`, 'Keep']));
    h.tap('Keep');
    await vi.waitFor(() => expect(h.buttons()).toEqual(['Raise budget +2', 'Cancel Task']));
    expect(h.stateOf()).toBe('stuck');
    h.tap('Cancel Task');
    await vi.waitFor(() => expect(h.buttons()).toEqual([`Confirm cancel #${h.task.task_no}`, 'Keep']));
    const keep = (h.stuckCard()['reply_markup'] as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }).inline_keyboard[0]![1]!;
    h.tap(`Confirm cancel #${h.task.task_no}`);
    await vi.waitFor(() => expect(h.stateOf()).toBe('cancelled'));
    await vi.waitFor(() => expect(h.buttons()).toEqual([]));
    expect(String(h.stuckCard()['text']).endsWith('\n\nCancelled')).toBe(true);
    expect(String(h.stuckCard()['text'])).not.toContain(STUCK_FOOTER);
    expect(git(h.remote.dir, 'branch', '--list', `antipod/${h.task.task_no}-rest-timer`)).not.toBe('');

    updateId += 1;
    h.tg.pushUpdates(tapUpdate(updateId, keep.callback_data, { messageId: 1 }));
    await vi.waitFor(() => expect(h.toasts().at(-1)).toBe(`#${h.task.task_no} is cancelled now.`));
    expect(h.toasts().filter((toast) => toast === STUCK_TOAST.cancelled)).toHaveLength(1);
  });

  it('pause closes the Stuck card; resume sends a new one, and the old card no longer acts', async () => {
    const h = await harness([done('added the timer'), verdict('nonblocking', [{ criterion_id: 'AC2', blocking: false, note: 'shows 60 s' }]), triage('stuck', 'the Owner must pick the default')]);
    await h.start();
    await vi.waitFor(() => expect(h.stuckSends()).toHaveLength(1), { timeout: 15_000 });
    await vi.waitFor(() => expect(h.buttons()).toEqual(['Raise budget +2', 'Cancel Task']));
    const raise = (h.stuckCard()['reply_markup'] as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }).inline_keyboard[0]![0]!;
    const oldCard = h.daemon.store.outboxOfChat(CHAT_ID).filter((row) => row.kind === 'stuck_card' && row.payload.method === 'sendMessage')[0]!;

    await h.daemon.coordinator.applyEvent(h.task.id, { type: 'pause' });
    await vi.waitFor(() => expect(h.buttons()).toEqual([]));
    expect(String(h.stuckCard()['text']).endsWith('\n\n⏸ Paused by you')).toBe(true);
    expect(String(h.stuckCard()['text'])).not.toContain(STUCK_FOOTER);

    await h.daemon.coordinator.applyEvent(h.task.id, { type: 'resume' });
    await vi.waitFor(() => expect(h.stuckSends()).toHaveLength(2));
    await vi.waitFor(() => expect(h.buttons()).toEqual(['Raise budget +2', 'Cancel Task']));
    const budget = h.daemon.store.getTask(h.task.id)!.budget_limit;

    // The old card's button (as if its close never reached Telegram) acts on nothing; the card is redrawn closed.
    updateId += 1;
    h.tg.pushUpdates(tapUpdate(updateId, raise.callback_data, { messageId: oldCard.sent_message_id! }));
    await vi.waitFor(() => expect(h.toasts().at(-1)).toBe(`#${h.task.task_no} is stuck now.`));
    expect(h.stateOf()).toBe('stuck');
    expect(h.daemon.store.getTask(h.task.id)!.budget_limit).toBe(budget);
    await vi.waitFor(() =>
      expect(h.daemon.store.outboxOfChat(CHAT_ID).filter((row) => row.kind === 'stale_tap_retire')).toEqual([
        expect.objectContaining({
          target_message_id: oldCard.sent_message_id,
          payload: { method: 'editMessageText', params: { text: expect.stringMatching(/\n\n⏸ Paused by you$/), reply_markup: { inline_keyboard: [] } } },
        }),
      ]),
    );
    expect(h.buttons()).toEqual(['Raise budget +2', 'Cancel Task']);
  });

  it('a push the remote rejects fails testing without budget, is retried, then the Stuck card names the cause', async () => {
    const h = await harness([done('added the timer')]);
    // The remote refuses every push.
    const hook = join(h.remote.dir, '.git', 'hooks', 'pre-receive');
    mkdirSync(dirname(hook), { recursive: true });
    appendFileSync(hook, '#!/bin/sh\necho "pushes are closed" >&2\nexit 1\n', { mode: 0o755 });
    await h.start();
    await vi.waitFor(() => expect(h.stuckSends()).toHaveLength(1), { timeout: 15_000 });
    const testStages = h.daemon.store.stagesOfTask(h.task.id, 'test');
    expect(testStages.map((stage) => stage.status)).toEqual(['failed', 'failed', 'failed']);
    expect(testStages.map((stage) => stage.reason)).toEqual(['launch', 'launch', 'launch']);
    expect(testStages[0]!.detail).toMatch(/^push: /);
    expect(testStages[0]!.detail!.length).toBeLessThanOrEqual(200);
    expect(h.daemon.store.getTask(h.task.id)).toMatchObject({ state: 'stuck', budget_used: 1 });
    expect(h.daemon.store.getTask(h.task.id)?.stuck_reason).toMatch(/^test Stage failed 3 times; last failure: launch \(push: .*\)$/);
    expect(String(h.stuckSends()[0]!['text'])).toContain('test Stage failed 3 times; last failure: launch (push: ');
    expect(h.specs).toEqual([]);
  });
});

const AC1_VIDEO = mp4Bytes(8);
const AC2_SHOT = Buffer.from('fake png: default is 90 s');
const EVIDENCE_FILES = { 'timer.mp4': AC1_VIDEO, 'shots/default.png': AC2_SHOT };
const artifacts = (extra: Array<Record<string, unknown>> = []) => [
  { name: 'timer.mp4', criterion_id: 'AC1', kind: 'screencast', degraded: null, caption: 'the timer starts after a set' },
  { name: 'shots/default.png', criterion_id: 'AC2', kind: 'screenshot', degraded: 'emulator only', caption: 'the default is 90 s' },
  ...extra,
];
/** The Evidence Producer: runs the fake `evidence` step, then lists `list`. */
const produce = (list: Array<Record<string, unknown>> = artifacts()): FakeRun => ({ steps: ['evidence'], structured_output: { artifacts: list } });
const verify = (spec: FakeRun['verifyEvidence'] = {}): FakeRun => ({ verifyEvidence: spec });

describe('Evidence production, ingest and verification (CAP-21, CAP-22, CAP-23, CAP-25; AD-7, AD-8)', () => {
  function rows(h: Harness, round = 1) {
    return h.daemon.evidenceStore.evidenceOf(h.task.id, round);
  }

  it('happy: one artifact per criterion is ingested under r1, verified, and the Task reaches in_review with review_round 1 (AC 1)', async () => {
    const h = await harness([done('added the timer'), verdict('pass'), produce(), verify()], { recipe: EVIDENCE_RECIPE, evidence: EVIDENCE_FILES });
    await h.start();
    await vi.waitFor(() => expect(h.stateOf()).toBe('in_review'), { timeout: 20_000 });
    expect(h.daemon.store.getTask(h.task.id)).toMatchObject({ review_round: 1, budget_used: 1 });
    expect(appliedTypes(h)).toEqual(expect.arrayContaining(['evidence_produced', 'evidence_verified']));
    const evidence = rows(h);
    expect(evidence).toHaveLength(2);
    expect(evidence.every((row) => !row.superseded)).toBe(true);
    const dir = join(h.daemon.paths.data, 'evidence', 'training', String(h.task.task_no), 'r1');
    expect(readdirSync(dir).sort()).toEqual(evidence.map((row) => `${row.id}.${row.kind === 'screencast' ? 'mp4' : 'png'}`).sort());
    // Byte-identical to the step output.
    const run = h.daemon.store.stepRunsOfStage(h.daemon.store.stagesOfTask(h.task.id, 'evidence-producer')[0]!.id)[0]!;
    const out = join(h.daemon.paths.data, 'steps', run.id, 'out');
    const byCriterion = Object.fromEntries(evidence.map((row) => [row.criterion_id, row]));
    expect(readFileSync(join(h.daemon.paths.data, byCriterion['AC1']!.path))).toEqual(readFileSync(join(out, 'timer.mp4')));
    expect(readFileSync(join(h.daemon.paths.data, byCriterion['AC2']!.path))).toEqual(AC2_SHOT);
    expect(byCriterion['AC2']).toMatchObject({ kind: 'screenshot', degraded: 'emulator only', caption: 'the default is 90 s', round: 1, bytes: AC2_SHOT.length });
    // The Evidence-mode brief lists every row with its criterion, kind, caption, degraded reason and file.
    const brief = h.briefs()[3]!;
    expect(brief).toContain('### Evidence to judge');
    expect(brief).toContain(`- ${byCriterion['AC2']!.id} · AC2 · screenshot · the default is 90 s · degraded: emulator only · `);
    expect(brief).toMatch(new RegExp(`${byCriterion['AC1']!.id}\\.mp4$`, 'm'));
    // The Producer's brief says where names are relative to; round 1 has no prior Evidence.
    expect(h.briefs()[2]).toContain('`ANTIPOD_PRIOR` is empty');
    // The Validator may read the Task's Evidence directory.
    const verifier = h.daemon.store.stagesOfTask(h.task.id, 'validator').at(-1)!;
    const permissions = readFileSync(join(h.daemon.paths.data, 'stages', verifier.id, 'role', 'permissions.json'), 'utf8');
    expect(permissions).toContain(`/evidence/training/${h.task.task_no}/**)`);
  });

  it('missing AC: evidence_missing "no Evidence for AC2" costs a unit, copies nothing, and the next Implementer reads the reason', async () => {
    const h = await harness([done('added the timer'), verdict('pass'), produce(artifacts().slice(0, 1)), done('added AC2 evidence'), HOLD], {
      recipe: EVIDENCE_RECIPE,
      evidence: EVIDENCE_FILES,
    });
    await h.start();
    await vi.waitFor(() => expect(h.briefs()).toHaveLength(4), { timeout: 20_000 });
    expect(h.daemon.store.getTask(h.task.id)?.budget_used).toBe(2);
    const missing = h.daemon.store.stageEventsOfTask(h.task.id).find((row) => row.event_type === 'evidence_missing');
    expect(JSON.parse(missing!.payload)).toMatchObject({ reason: 'no Evidence for AC2' });
    expect(rows(h)).toEqual([]);
    expect(existsSync(join(h.daemon.paths.data, 'evidence', 'training', String(h.task.task_no)))).toBe(false);
    expect(h.briefs()[3]).toContain("The Evidence Producer's output was refused: no Evidence for AC2");
  });

  it('lap 2 re-reporting a parked finding parks no new row; criterion_id is normalized; the lap-2 Validator reads it as already parked (spec 1-17)', async () => {
    const lap1 = [{ criterion_id: 'ac 1', blocking: false, note: 'the beep is quiet' }];
    const lap2 = [
      { criterion_id: 'AC1:', blocking: false, note: '  The beep   is QUIET ' },
      { criterion_id: 'ac-2', blocking: false, note: 'the label says secs' },
      { criterion_id: 'AC9', blocking: false, note: 'no such criterion' },
    ];
    const h = await harness(
      [done('added the timer'), verdict('nonblocking', lap1), triage('park', 'cosmetic'), produce(artifacts().slice(0, 1)), done('added AC2 evidence'), verdict('nonblocking', lap2), triage('park', 'cosmetic'), HOLD],
      { recipe: EVIDENCE_RECIPE, evidence: EVIDENCE_FILES },
    );
    await h.start();
    await vi.waitFor(() => expect(h.briefs()).toHaveLength(8), { timeout: 20_000 });
    await vi.waitFor(() => expect(h.daemon.store.parkedFindings(h.task.id)).toHaveLength(3), { timeout: 10_000 });
    expect(h.daemon.store.parkedFindings(h.task.id).map((f) => [f.p_no, f.criterion_id, f.note])).toEqual([
      [1, 'AC1', 'the beep is quiet'],
      [2, 'AC2', 'the label says secs'],
      [3, 'AC9', 'no such criterion'],
    ]);
    expect(h.briefs()[5]).toContain('### Already parked');
    expect(h.briefs()[5]).toContain('- P1 AC1: the beep is quiet');
  });

  it('rejected, then repeat: a false verdict sends the Task back with a unit and the note; the second ingest supersedes the first', async () => {
    const h = await harness(
      [done('added the timer'), verdict('pass'), produce(), verify({ shows: [true, false], note: 'the label is cut off' }), done('fixed the label'), verdict('pass'), produce(), verify({ skip: 1 }), HOLD],
      { recipe: EVIDENCE_RECIPE, evidence: EVIDENCE_FILES },
    );
    await h.start();
    await vi.waitFor(() => expect(appliedTypes(h).filter((type) => type === 'evidence_rejected')).toHaveLength(2), { timeout: 30_000 });
    const all = rows(h);
    expect(all).toHaveLength(4);
    expect(all.filter((row) => row.superseded)).toHaveLength(2);
    expect(all.slice(0, 2).every((row) => row.superseded)).toBe(true);
    // Two rejections and the first lap: three units.
    expect(h.daemon.store.getTask(h.task.id)).toMatchObject({ budget_used: 3, review_round: 0 });
    const second = h.briefs()[4]!;
    expect(second).toContain('The Validator rejected the Evidence:');
    const rejectedId = all.slice(0, 2).find((row) => row.criterion_id === 'AC2')!.id;
    expect(second).toContain(`- ${rejectedId} (AC2): the label is cut off`);
    // The second verifier left one row without a verdict: rejected, and the next brief names it.
    await vi.waitFor(() => expect(h.briefs()).toHaveLength(9), { timeout: 20_000 });
    const third = h.briefs()[8]!;
    expect(third).toContain('the Validator gave no verdict for it');
  });

  it('round 2 prior: ANTIPOD_PRIOR holds the round-1 files and index; the Producer brief lists them and a before_of naming one is stored', async () => {
    const round1Runs = [done('added the timer'), verdict('pass'), produce(), verify()];
    const h = await harness([...round1Runs, HOLD], { recipe: EVIDENCE_RECIPE, evidence: EVIDENCE_FILES });
    const prior = join(h.daemon.paths.data, 'prior', 'training', String(h.task.task_no));
    await h.start();
    await vi.waitFor(() => expect(h.stateOf()).toBe('in_review'), { timeout: 20_000 });
    // Round 1: empty.
    expect(readdirSync(prior)).toEqual([]);
    const round1 = rows(h, 1);
    const before = round1.find((row) => row.criterion_id === 'AC1')!;
    // Round 2: the after video names the round-1 one as its before.
    setFakeRuns(h.fake, [...round1Runs, done('changed the timer'), verdict('pass'), produce(artifacts().map((a) => (a['criterion_id'] === 'AC1' ? { ...a, before_of: before.id } : a))), HOLD]);
    await h.daemon.coordinator.applyEvent(h.task.id, { type: 'correction', note: 'change the timer' });
    await vi.waitFor(() => expect(h.stateOf()).toBe('verifying'), { timeout: 20_000 });
    // The `verifying` Stage's launch rebuilds ANTIPOD_PRIOR (rm, an empty mkdir, the copies, then index.json), after
    // the state change: read it once that Stage's claude run has started, i.e. after the rebuild.
    const verifyingStage = h.daemon.store.getTask(h.task.id)!.current_stage_id;
    await vi.waitFor(() => expect(fakeCalls(h.fake).at(-1)?.env['ANTIPOD_STAGE_ID']).toBe(verifyingStage), { timeout: 20_000 });
    expect(readdirSync(prior).sort()).toEqual([...round1.map((row) => `${row.id}.${row.kind === 'screencast' ? 'mp4' : 'png'}`), 'index.json'].sort());
    expect(JSON.parse(readFileSync(join(prior, 'index.json'), 'utf8'))).toEqual(round1.map((row) => ({ evidence_id: row.id, criterion_id: row.criterion_id, kind: row.kind })));
    expect(readFileSync(join(prior, `${before.id}.mp4`))).toEqual(AC1_VIDEO);
    const producer = h.briefs()[6]!;
    expect(producer).toContain(`- ${before.id} · AC1 · screencast`);
    expect(producer).toContain(realpathSync(prior));
    const round2 = rows(h, 2);
    expect(round2).toHaveLength(2);
    expect(round2.find((row) => row.criterion_id === 'AC1')?.before_of).toBe(before.id);
  }, 60_000);

  it('a Correction reaches every Stage until the next Review, also after its Evidence was rejected for lacking before/after (CAP-22, CAP-28, retro A14)', async () => {
    const note = 'make the timer bigger';
    const h = await harness([done('added the timer'), verdict('pass'), produce(), verify(), HOLD], { recipe: EVIDENCE_RECIPE, evidence: EVIDENCE_FILES });
    await h.start();
    await vi.waitFor(() => expect(h.stateOf()).toBe('in_review'), { timeout: 20_000 });
    const before = rows(h).find((row) => row.criterion_id === 'AC2')!;
    const linked = artifacts().map((item) => (item.criterion_id === 'AC2' ? { ...item, before_of: before.id } : item));
    const missing = { criterion_id: 'AC2', blocking: true, note: 'nothing shows the timer before and after' };
    setFakeRuns(h.fake, [
      ...[done('added the timer'), verdict('pass'), produce(), verify()],
      ...[done('timer enlarged'), verdict('pass'), produce(), verdict('blocking', [missing])],
      // It also judges the previous image, which the brief lists only to compare with: that verdict is dropped.
      ...[done('kept it'), verdict('pass'), produce(linked), { verifyEvidence: { extra: [{ evidence_id: before.id, shows_criterion: false, note: 'too small' }] } }, HOLD],
    ]);
    await h.daemon.coordinator.applyEvent(h.task.id, { type: 'correction', note });
    await vi.waitFor(() => expect(h.daemon.store.getTask(h.task.id)).toMatchObject({ state: 'in_review', review_round: 2 }), { timeout: 20_000 });
    expect(appliedTypes(h)).toContain('evidence_rejected');

    const priorFile = join(realpathSync(join(h.daemon.paths.data, 'prior', 'training', String(h.task.task_no))), `${before.id}.png`);
    const priorLine = `- ${before.id} · AC2 · screenshot · the default is 90 s · degraded: emulator only · ${priorFile}`;
    const briefs = h.briefs();
    // Implementer, Branch Validator, Evidence Producer, Evidence Validator: the first lap after the Correction, then the second.
    for (const lap of [4, 8]) {
      expect(briefs[lap]).toContain(`Correction from the Owner: ${note}`);
      expect(briefs[lap]).toContain(priorLine);
      expect(briefs[lap + 1]).not.toContain(note);
      for (const stage of [lap + 2, lap + 3]) {
        expect(briefs[stage]).toContain(`This round answers a Correction from the Owner: ${note}`);
        expect(briefs[stage]).toContain(priorLine);
      }
    }
    expect(briefs[8]).toContain('- AC2: nothing shows the timer before and after');
    // The Producer learns what was wrong, though an Implementer ran in between.
    expect(briefs[6]).not.toContain('Why the last Evidence was refused');
    expect(briefs[10]).toContain('### Why the last Evidence was refused');
    expect(briefs[10]).toContain('- AC2: nothing shows the timer before and after');
    expect(briefs[11]).toContain(`before_of: ${before.id}`);
  }, 60_000);

  it('unmarked Evidence of another kind sends the Task back with the approved kind named (CAP-21, retro A14)', async () => {
    const wrong = artifacts().map((item) => (item.criterion_id === 'AC1' ? { ...item, name: 'shots/default.png', kind: 'screenshot' } : item));
    const h = await harness([done('added the timer'), verdict('pass'), produce(wrong), done('nothing to change'), verdict('pass'), HOLD], { recipe: EVIDENCE_RECIPE, evidence: EVIDENCE_FILES });
    await h.start();
    await vi.waitFor(() => expect(h.briefs()).toHaveLength(6), { timeout: 20_000 });
    expect(appliedTypes(h)).toContain('evidence_missing');
    expect(rows(h)).toEqual([]);
    expect(h.briefs()[5]).toContain('AC1 needs a screencast, got screenshot');
    expect(h.briefs()[3]).toContain('AC1 needs a screencast, got screenshot');
  });

  it('a listed name that is a symlink out of ANTIPOD_OUT is refused and nothing is copied', async () => {
    const outside = join(mkdtempSync(join(tmpdir(), 'antipod-outside-')), 'secret.png');
    writeFileSync(outside, 'not step output');
    const h = await harness([done('added the timer'), verdict('pass'), produce(), HOLD], {
      recipe: EVIDENCE_RECIPE,
      evidence: (out) => {
        writeFileSync(join(out, 'timer.mp4'), AC1_VIDEO);
        mkdirSync(join(out, 'shots'), { recursive: true });
        symlinkSync(outside, join(out, 'shots', 'default.png'));
      },
    });
    await h.start();
    await vi.waitFor(() => expect(appliedTypes(h)).toContain('evidence_missing'), { timeout: 20_000 });
    const missing = h.daemon.store.stageEventsOfTask(h.task.id).find((row) => row.event_type === 'evidence_missing');
    expect(JSON.parse(missing!.payload)).toMatchObject({ reason: 'shots/default.png is not a file in the output of any step this Stage ran' });
    expect(rows(h)).toEqual([]);
    expect(existsSync(join(h.daemon.paths.data, 'evidence', 'training', String(h.task.task_no)))).toBe(false);
  });

  it('two step runs of one Stage writing the same name: the newer content is ingested', async () => {
    const h = await harness([done('added the timer'), verdict('pass'), { steps: ['evidence', 'evidence'], structured_output: { artifacts: artifacts() } }, HOLD], {
      recipe: EVIDENCE_RECIPE,
      evidence: (out, run) => {
        writeFileSync(join(out, 'timer.mp4'), AC1_VIDEO);
        mkdirSync(join(out, 'shots'), { recursive: true });
        writeFileSync(join(out, 'shots', 'default.png'), `shot from run ${run}`);
      },
    });
    await h.start();
    await vi.waitFor(() => expect(h.stateOf()).toBe('verifying'), { timeout: 20_000 });
    expect(h.daemon.store.stepRunsOfStage(h.daemon.store.stagesOfTask(h.task.id, 'evidence-producer')[0]!.id)).toHaveLength(2);
    const shot = rows(h).find((row) => row.criterion_id === 'AC2')!;
    expect(readFileSync(join(h.daemon.paths.data, shot.path), 'utf8')).toBe('shot from run 2');
  });
});

/** A Recipe whose `evidence` step also writes the Demo, and which declares a `demo` step. */
const DEMO_RECIPE = `name: training
evidence_kinds: [screenshot, screencast, file]
demo: { kind: file, step: demo }
steps:
  test:     { runner: container, image: busybox, cmd: run-tests, timeout: 1m }
  evidence: { runner: container, image: busybox, cmd: ${EVIDENCE_CMD}, timeout: 1m }
  demo:     { runner: container, image: busybox, cmd: make-demo, timeout: 1m }
`;
const ROUND = [done('added the timer'), verdict('pass'), produce(), verify()];
/** Intake reading a Correction reply. */
const correction = (task: number, note: string): FakeRun => ({ structured_output: { instructions: [{ kind: 'correction', task, note }] } });
const MEDIA = ['sendPhoto', 'sendVideo', 'sendDocument', 'sendMessage'];

describe('the Review sequence, Accept and Correction (CAP-24, CAP-26, CAP-27, CAP-28; AD-10)', () => {
  /** Review card sends, oldest first. */
  function cards(h: Harness): OutboxRow[] {
    return h.daemon.store.outboxOfChat(CHAT_ID).filter((row) => row.kind === 'review_card' && row.payload.method === 'sendMessage' && row.status === 'sent');
  }
  /** The newest sent rendering of a round's Review card: its latest text and its latest keyboard. */
  function card(h: Harness, round: number): Record<string, unknown> {
    const send = cards(h).find((row) => row.round === round)!;
    let text: unknown;
    let markup: unknown;
    for (const row of h.daemon.store.rendersOfMessage(CHAT_ID, send.sent_message_id!)) {
      if (row.status !== 'sent') continue;
      if (row.payload.method !== 'editMessageReplyMarkup') text = row.payload.params['text'];
      markup = row.payload.params['reply_markup'];
    }
    return { text, reply_markup: markup };
  }
  function cardButtons(h: Harness, round: number): string[] {
    const markup = card(h, round)['reply_markup'] as { inline_keyboard: Array<Array<{ text: string }>> } | undefined;
    return markup?.inline_keyboard.flat().map((button) => button.text) ?? [];
  }
  function callbackOf(h: Harness, round: number, text: string): string {
    const markup = card(h, round)['reply_markup'] as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
    const button = markup.inline_keyboard.flat().find((b) => b.text === text);
    if (button === undefined) throw new Error(`no button ${text}`);
    return button.callback_data;
  }
  function tapCard(h: Harness, round: number, data: string): void {
    updateId += 1;
    h.tg.pushUpdates(tapUpdate(updateId, data, { messageId: cards(h).find((row) => row.round === round)!.sent_message_id! }));
  }
  function prompts(h: Harness): OutboxRow[] {
    return h.daemon.store.outboxOfChat(CHAT_ID).filter((row) => row.kind === 'correction_prompt' && row.status === 'sent');
  }
  function reply(h: Harness, text: string, to: number, messageId: number): void {
    updateId += 1;
    h.tg.pushUpdates(textUpdate(updateId, text, { replyTo: to, messageId }));
  }

  it('with a window reader, the Review card ends with the cost line of the Task samples and their window share (spec 1-16)', async () => {
    // Every read finds one more percent used in the same five-hour window: each Stage's share is known.
    let used = 10;
    const resets_at = '2026-11-08T17:00:00.000Z';
    const windowReader: WindowReader = { read: async () => ({ five_hour: { utilization: used++, resets_at }, weekly: { utilization: 1, resets_at: '2026-11-12T00:00:00.000Z' } }) };
    const h = await harness([...ROUND, HOLD], { recipe: EVIDENCE_RECIPE, evidence: EVIDENCE_FILES, windowReader });
    await h.start();
    await vi.waitFor(() => expect(cards(h)).toHaveLength(1), { timeout: 20_000 });
    const samples = h.daemon.store.costSamplesOfTask(h.task.id);
    expect(samples.map((sample) => sample.role)).toEqual(['implementer', 'validator', 'evidence-producer', 'validator']);
    for (const sample of samples) expect(sample.share).toBeGreaterThan(0);
    const share = samples.reduce((sum, sample) => sum + (sample.share ?? 0), 0);
    const text = String(cards(h)[0]!.payload.params['text']);
    expect(text.split('\n').at(-1)).toBe(`~620 tok · <1 min · ${share}% window`);
  });

  it('in_review sends one silent media per row, then the loud card; Request changes and a Correction reply re-enter implementing with no budget unit (AC 1, AC 2)', async () => {
    const h = await harness([...ROUND, HOLD], { recipe: EVIDENCE_RECIPE, evidence: EVIDENCE_FILES });
    const n = h.task.task_no!;
    await h.start();
    await vi.waitFor(() => expect(cards(h)).toHaveLength(1), { timeout: 20_000 });
    expect(h.daemon.store.getTask(h.task.id)).toMatchObject({ state: 'in_review', review_round: 1, budget_used: 1 });
    // The transformer saw, in order: one silent media call per Evidence row, then the loud card.
    const calls = h.tg.effective().filter((call) => MEDIA.includes(call.method));
    const first = calls.findIndex((call) => call.method === 'sendVideo');
    const review = calls.slice(first);
    expect(review.map((call) => call.method)).toEqual(['sendVideo', 'sendPhoto', 'sendMessage']);
    expect(review.map((call) => call.payload['disable_notification'])).toEqual([true, true, false]);
    expect(review[0]!.payload['caption']).toBe(`<b>#${n} · AC1</b> ✅ the timer starts after a set`);
    expect(review[1]!.payload['caption']).toBe(`<b>#${n} · AC2</b> ⚠️ the default is 90 s · degraded: emulator only`);
    // The cost line closes the card (spec 1-16): four agent Stages of the fake's 100 + 50 + 5 counted tokens,
    // 1234 ms each; no reading (the fake Keychain has no item) and no calibration, so no share.
    expect(review[2]!.payload['text']).toBe(
      [`<b>#${n} · Rest timer</b>`, '', 'Add a rest timer after each set.', '', 'AC1 ✅ AC2 ⚠️', '', '~620 tok · <1 min · — window'].join('\n'),
    );
    expect(h.daemon.store.costSamplesOfTask(h.task.id)).toHaveLength(4);
    expect(cardButtons(h, 1)).toEqual(['Accept', 'Request changes']);
    const oldAccept = callbackOf(h, 1, 'Accept');

    // Request changes: keyboard gone, force-reply sent, still in review.
    setFakeRuns(h.fake, [...ROUND, correction(n, 'make the timer bigger and centered'), done('timer enlarged and centered\nalso moved it'), verdict('pass'), produce(), verify(), HOLD]);
    const change = callbackOf(h, 1, 'Request changes');
    tapCard(h, 1, change);
    // A double tap: the second is answered without text and asks nothing again (retro R7).
    tapCard(h, 1, change);
    await vi.waitFor(() => expect(prompts(h)).toHaveLength(1));
    await vi.waitFor(() => expect(h.toasts()).toEqual([undefined, undefined]));
    await h.daemon.executor.drain();
    expect(prompts(h)).toHaveLength(1);
    expect(h.tg.callsOf('sendMessage').at(-1)).toMatchObject({ text: `What should change on #${n}?`, reply_markup: { force_reply: true } });
    await vi.waitFor(() => expect(cardButtons(h, 1)).toEqual([]));
    expect(h.stateOf()).toBe('in_review');

    // The Owner's reply goes through Intake, which returns `correction`.
    reply(h, 'timer should be big, center of screen', prompts(h)[0]!.sent_message_id!, 700);
    await vi.waitFor(() => expect(cards(h)).toHaveLength(2), { timeout: 20_000 });
    expect(h.daemon.store.getTask(h.task.id)).toMatchObject({ state: 'in_review', review_round: 2, budget_used: 1 });
    expect(appliedTypes(h)).toContain('correction');
    const [intakeBrief, implementerBrief] = h.briefs().slice(4, 6);
    expect(intakeBrief).toContain(`### Target Task #${n}`);
    expect(intakeBrief).toContain('timer should be big, center of screen');
    expect(implementerBrief).toContain('Correction from the Owner: make the timer bigger and centered');
    // The scratch draft is cancelled silently; the Owner message gets `Sent back to #n.`
    await vi.waitFor(() => expect(h.tg.callsOf('sendMessage').find((call) => call['text'] === `Sent back to #${n}.`)).toMatchObject({ reply_parameters: { message_id: 700 } }));
    const scratch = h.daemon.store.tasksInStates(['cancelled']);
    expect(scratch).toHaveLength(1);
    // A first run that is a Correction never applies draft_ready, so the scratch draft takes no number (spec 1-14b).
    expect(scratch[0]!.task_no).toBeNull();
    expect(h.daemon.store.outboxOfChat(CHAT_ID).filter((row) => row.task_id === scratch[0]!.id && row.kind === 'draft_card')).toEqual([]);

    // The second Review: Changed: line; the round-1 card has no buttons; a tap on it is replaced.
    expect(String(card(h, 2)['text'])).toContain('\nChanged: timer enlarged and centered\n');
    expect(cardButtons(h, 2)).toEqual(['Accept', 'Request changes']);
    expect(cardButtons(h, 1)).toEqual([]);
    tapCard(h, 1, oldAccept);
    await vi.waitFor(() => expect(h.toasts().at(-1)).toBe(STALE_TAP_TOAST));
    expect(h.stateOf()).toBe('in_review');
  });

  it('a Correction sent as a text reply to the Review card strips its buttons while the Task is back in implementing (retro R3)', async () => {
    const h = await harness([...ROUND, HOLD], { recipe: EVIDENCE_RECIPE, evidence: EVIDENCE_FILES });
    const n = h.task.task_no!;
    await h.start();
    await vi.waitFor(() => expect(cards(h)).toHaveLength(1), { timeout: 20_000 });
    const text = String(card(h, 1)['text']);
    const oldAccept = callbackOf(h, 1, 'Accept');

    // No `Request changes` tap: the reply goes to the card itself, and the next Implementer run holds.
    setFakeRuns(h.fake, [...ROUND, correction(n, 'make the timer bigger'), HOLD]);
    reply(h, 'make the timer bigger', cards(h)[0]!.sent_message_id!, 720);
    await vi.waitFor(() => expect(h.stateOf()).toBe('implementing'), { timeout: 20_000 });
    expect(appliedTypes(h)).toContain('correction');
    await vi.waitFor(() => expect(cardButtons(h, 1)).toEqual([]));
    expect(card(h, 1)['text']).toBe(text);
    expect(prompts(h)).toEqual([]);
    // Still the Task's newest card, so not "replaced" (retro R11).
    tapCard(h, 1, oldAccept);
    await vi.waitFor(() => expect(h.toasts().at(-1)).toBe(`#${n} is being implemented now.`));
    expect(h.stateOf()).toBe('implementing');
  });

  it('Accept shows [Undo]; Undo restores the same round; a late Correction reply names the state; the window expires into integrating', async () => {
    const h = await harness([...ROUND, HOLD], { recipe: EVIDENCE_RECIPE, evidence: EVIDENCE_FILES });
    const n = h.task.task_no!;
    await h.start();
    await vi.waitFor(() => expect(cards(h)).toHaveLength(1), { timeout: 20_000 });
    const text = String(card(h, 1)['text']);

    // A Correction prompt answered only after Accept: the draft is cancelled and the reply says where #n is.
    setFakeRuns(h.fake, [...ROUND, correction(n, 'bigger')]);
    tapCard(h, 1, callbackOf(h, 1, 'Request changes'));
    await vi.waitFor(() => expect(prompts(h)).toHaveLength(1));
    await h.daemon.coordinator.accept(h.task.id);
    await vi.waitFor(() => expect(cardButtons(h, 1)).toEqual(['Undo']));
    expect(card(h, 1)['text']).toBe(`${text}\n\n${ACCEPTED_LINE}`);
    reply(h, 'bigger please', prompts(h)[0]!.sent_message_id!, 710);
    await vi.waitFor(() => expect(h.tg.callsOf('sendMessage').find((call) => call['text'] === `#${n} is accepted · undo open now.`)).toMatchObject({ reply_parameters: { message_id: 710 } }), {
      timeout: 15_000,
    });
    expect(h.stateOf()).toBe('accept_pending');
    expect(appliedTypes(h)).not.toContain('correction');

    // Undo within the window: same round, Review keyboard back.
    tapCard(h, 1, callbackOf(h, 1, 'Undo'));
    await vi.waitFor(() => expect(h.toasts().at(-1)).toBe(REVIEW_TOAST.undone));
    expect(h.daemon.store.getTask(h.task.id)).toMatchObject({ state: 'in_review', review_round: 1 });
    await vi.waitFor(() => expect(cardButtons(h, 1)).toEqual(['Accept', 'Request changes']));
    expect(card(h, 1)['text']).toBe(text);

    // Accept again; 10 s pass: integrating, the state line stays, no keyboard.
    tapCard(h, 1, callbackOf(h, 1, 'Accept'));
    await vi.waitFor(() => expect(h.toasts().at(-1)).toBe(REVIEW_TOAST.accepted));
    await vi.waitFor(() => expect(cardButtons(h, 1)).toEqual(['Undo']));
    const undo = callbackOf(h, 1, 'Undo');
    h.clock.advance(10_001);
    await h.daemon.tick();
    await vi.waitFor(() => expect(h.stateOf()).toBe('integrating'));
    await vi.waitFor(() => expect(cardButtons(h, 1)).toEqual([]));
    expect(card(h, 1)['text']).toBe(`${text}\n\n${ACCEPTED_LINE}`);
    // An expired Undo names the state; the card keeps its text and no reply points at it (retro R11).
    tapCard(h, 1, undo);
    await vi.waitFor(() => expect(h.toasts().at(-1)).toBe(`#${n} is being merged now.`));
    expect(card(h, 1)['text']).toBe(`${text}\n\n${ACCEPTED_LINE}`);
    expect(h.daemon.store.outboxOfChat(CHAT_ID).filter((row) => row.kind === 'stale_tap')).toEqual([]);
    expect(h.stateOf()).toBe('integrating');
  });

  it('stuck after a rejected round 2: the round-2 Evidence goes first as silent media, then the Stuck card', async () => {
    const h = await harness([...ROUND, done('changed the timer'), verdict('pass'), produce(), verify({ shows: [true, false], note: 'cut off' }), triage('rerun', 'AC2 still cut off'), HOLD], {
      recipe: EVIDENCE_RECIPE,
      evidence: EVIDENCE_FILES,
      budget: 1,
    });
    await h.start();
    await vi.waitFor(() => expect(cards(h)).toHaveLength(1), { timeout: 20_000 });
    await h.daemon.coordinator.correct(h.task.id, 'change the timer');
    await vi.waitFor(() => expect(h.stuckSends()).toHaveLength(1), { timeout: 20_000 });
    expect(h.daemon.store.getTask(h.task.id)).toMatchObject({ state: 'stuck', review_round: 1 });
    const round2 = h.daemon.evidenceStore.evidenceOf(h.task.id, 2);
    expect(round2).toHaveLength(2);
    const group = h.daemon.store.outboxOfChat(CHAT_ID).filter((row) => row.effect_id === h.daemon.store.outboxOfChat(CHAT_ID).find((r) => r.kind === 'stuck_card')!.effect_id);
    expect(group.map((row) => row.kind)).toEqual(['evidence', 'evidence', 'stuck_card']);
    const files = group.slice(0, 2).map((row) => Object.values(row.payload.params).find((value) => typeof value === 'object' && value !== null && 'file_path' in value));
    expect(files).toEqual(byAc(round2).map((row) => ({ file_path: join(h.daemon.paths.data, row.path) })));
    const calls = h.tg.effective().filter((call) => MEDIA.includes(call.method));
    const stuck = calls.findIndex((call) => String(call.payload['text']).includes('· Stuck'));
    expect(calls.slice(stuck - 2, stuck + 1).map((call) => [call.method, call.payload['disable_notification']])).toEqual([
      ['sendVideo', true],
      ['sendPhoto', true],
      ['sendMessage', false],
    ]);
  });

  it('a repeat ingest in the same round supersedes the earlier Demo: a rerun with demo null sends no Demo', async () => {
    const withDemo = { steps: ['evidence'], structured_output: { artifacts: artifacts(), demo: { name: 'app.apk', what_to_try: 'install it' } } };
    const h = await harness(
      [done('added the timer'), verdict('pass'), withDemo, verify({ shows: [true, false], note: 'cut off' }), done('fixed the label'), verdict('pass'), { steps: ['evidence'], structured_output: { artifacts: artifacts(), demo: null } }, verify(), HOLD],
      { recipe: DEMO_RECIPE, evidence: { ...EVIDENCE_FILES, 'app.apk': 'apk bytes' } },
    );
    await h.start();
    await vi.waitFor(() => expect(cards(h)).toHaveLength(1), { timeout: 30_000 });
    expect(appliedTypes(h)).toContain('evidence_rejected');
    expect(h.daemon.store.getTask(h.task.id)?.review_round).toBe(1);
    expect(h.daemon.evidenceStore.demoOf(h.task.id, 1)).toBeUndefined();
    expect(h.daemon.db.prepare('SELECT superseded FROM demos WHERE task_id = ?').all(h.task.id)).toEqual([{ superseded: 1 }]);
    const calls = h.tg.effective().filter((call) => MEDIA.includes(call.method));
    const review = calls.slice(calls.findIndex((call) => call.method === 'sendVideo'));
    expect(review.map((call) => call.method)).toEqual(['sendVideo', 'sendPhoto', 'sendMessage']);
  });

  it('a Correction reply Intake reads as a missing Task, correction with not_actionable, or an out-of-Recipe amendment is unhandled: the Task stays in review', async () => {
    const h = await harness([...ROUND, HOLD], { recipe: EVIDENCE_RECIPE, evidence: EVIDENCE_FILES });
    const n = h.task.task_no!;
    await h.start();
    await vi.waitFor(() => expect(cards(h)).toHaveLength(1), { timeout: 20_000 });
    tapCard(h, 1, callbackOf(h, 1, 'Request changes'));
    await vi.waitFor(() => expect(prompts(h)).toHaveLength(1));
    const outputs = [
      { instructions: [{ kind: 'correction', task: 99, note: 'bigger' }] },
      { instructions: [{ kind: 'correction', task: n, note: 'bigger' }, { kind: 'not_actionable', reason: 'just thanks' }] },
      // An amendment whose criteria use a kind outside the Recipe's evidence_kinds (spec 1-14c).
      { instructions: [{ kind: 'amendment', task: n, criteria: [{ ac: 1, text: 'a 3D preview renders', required_evidence: 'render' }], changes: 'AC1 as a render' }] },
    ];
    const scratches = () =>
      h.daemon.store.tasksInStates(['draft', 'awaiting_approval', 'cancelled']).filter((task) => correctionTarget(h.daemon.store, task.id) === h.task.id);
    for (const [i, output] of outputs.entries()) {
      const played = fakeCalls(h.fake).length;
      setFakeRuns(h.fake, [...Array.from({ length: played }, (): FakeRun => ({})), { structured_output: output }]);
      reply(h, `change ${i}`, prompts(h)[0]!.sent_message_id!, 720 + i);
      await vi.waitFor(() => expect(scratches().filter((task) => task.state === 'cancelled')).toHaveLength(i + 1), { timeout: 20_000 });
      const scratch = scratches().find((task) => h.daemon.store.intakeMessagesOf(task.id)[0]?.text === `change ${i}`)!;
      const intakeStages = h.daemon.store.stagesOfTask(scratch.id, 'intake');
      expect(intakeStages.length).toBeGreaterThan(0);
      expect(intakeStages.every((stage) => stage.status === 'failed' && stage.reason === 'unhandled_output')).toBe(true);
      expect(h.daemon.store.getTask(h.task.id)).toMatchObject({ state: 'in_review', review_round: 1 });
      expect(appliedTypes(h)).not.toContain('correction');
    }
  });

  it('a Demo from the Recipe demo step goes after the media and before the card', async () => {
    const h = await harness([done('added the timer'), verdict('pass'), produce(), verify(), HOLD], {
      recipe: DEMO_RECIPE,
      evidence: { ...EVIDENCE_FILES, 'app.apk': 'apk bytes' },
    });
    setFakeRuns(h.fake, [done('added the timer'), verdict('pass'), { steps: ['evidence'], structured_output: { artifacts: artifacts(), demo: { name: 'app.apk', what_to_try: 'install it and tap Start after a set' } } }, verify(), HOLD]);
    await h.start();
    await vi.waitFor(() => expect(cards(h)).toHaveLength(1), { timeout: 20_000 });
    expect(h.briefs()[2]).toContain('`antipod step demo`');
    const demo = h.daemon.evidenceStore.demoOf(h.task.id, 1)!;
    expect(demo).toMatchObject({ round: 1, what_to_try: 'install it and tap Start after a set', bytes: 'apk bytes'.length });
    expect(demo.path).toMatch(new RegExp(`^evidence/training/${h.task.task_no}/r1/demo-[0-9A-Z]{26}\\.apk$`));
    expect(readFileSync(join(h.daemon.paths.data, demo.path), 'utf8')).toBe('apk bytes');
    const calls = h.tg.effective().filter((call) => MEDIA.includes(call.method));
    const review = calls.slice(calls.findIndex((call) => call.method === 'sendVideo'));
    expect(review.map((call) => call.method)).toEqual(['sendVideo', 'sendPhoto', 'sendDocument', 'sendMessage']);
    expect(review[2]!.payload).toMatchObject({ caption: 'Demo · install it and tap Start after a set', disable_notification: true });
  });
});

function byAc<T extends { criterion_id: string }>(rows: readonly T[]): T[] {
  return [...rows].sort((a, b) => a.criterion_id.localeCompare(b.criterion_id));
}

/** A Recipe with a `test`, an `evidence` and a `release` step, all played by the scripted Runner. */
const RELEASE_RECIPE = `${EVIDENCE_RECIPE}  release:  { runner: container, image: busybox, cmd: ${RELEASE_CMD}, timeout: 1m }
`;
/** The Validator of the `integrating` Stage, in Code mode. */
const REVALIDATE = verdict('pass');

describe('Integration and Release (CAP-29, CAP-30; AD-5, AD-13)', () => {
  function sentOf(h: Harness, kind: string): OutboxRow[] {
    return h.daemon.store.outboxOfChat(CHAT_ID).filter((row) => row.kind === kind && row.payload.method === 'sendMessage' && row.status === 'sent');
  }
  /** The newest sent text of the message `send` became. */
  function latestText(h: Harness, send: OutboxRow): string {
    let text = '';
    for (const row of h.daemon.store.rendersOfMessage(CHAT_ID, send.sent_message_id!)) {
      if (row.status === 'sent' && typeof row.payload.params['text'] === 'string') text = row.payload.params['text'];
    }
    return text;
  }
  function latestButtons(h: Harness, send: OutboxRow): Array<{ text: string; callback_data: string }> {
    let markup: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } | undefined;
    for (const row of h.daemon.store.rendersOfMessage(CHAT_ID, send.sent_message_id!)) {
      if (row.status === 'sent' && row.payload.params['reply_markup'] !== undefined) markup = row.payload.params['reply_markup'] as typeof markup;
    }
    return markup?.inline_keyboard.flat() ?? [];
  }
  function card(h: Harness, round = 1): OutboxRow {
    const send = sentOf(h, 'review_card').find((row) => row.round === round);
    if (send === undefined) throw new Error(`no Review card of round ${round}`);
    return send;
  }
  const branchOf = (h: Harness) => `antipod/${h.task.task_no}-rest-timer`;
  /** Review delivered: Accept, and let the 10 s undo window pass. */
  async function acceptAndExpire(h: Harness, round = 1): Promise<void> {
    await vi.waitFor(() => expect(sentOf(h, 'review_card').filter((row) => row.round === round)).toHaveLength(1), { timeout: 20_000 });
    expect((await h.daemon.coordinator.accept(h.task.id)).applied).toBe(true);
    h.clock.advance(10_001);
    await h.daemon.tick();
  }
  function tapNotice(h: Harness, text: string): void {
    const notice = sentOf(h, 'release_failed').at(-1)!;
    const button = latestButtons(h, notice).find((b) => b.text === text);
    if (button === undefined) throw new Error(`no button ${text}`);
    updateId += 1;
    h.tg.pushUpdates(tapUpdate(updateId, button.callback_data, { messageId: notice.sent_message_id! }));
  }

  it('clean merge: remote main is the Branch head, the Task is released, the worktree gone; the card edit and one silent reply (AC 1)', async () => {
    const h = await harness([...ROUND, REVALIDATE, HOLD], { recipe: RELEASE_RECIPE, evidence: EVIDENCE_FILES, releases: [{ outcome: 'exited', exit_code: 0, label: 'internal build 0.4.2\nmore\n' }] });
    await h.start();
    await acceptAndExpire(h);
    await vi.waitFor(() => expect(h.stateOf()).toBe('released'), { timeout: 20_000 });
    const branchHead = git(h.remote.dir, 'rev-parse', `refs/heads/${branchOf(h)}`);
    expect(git(h.remote.dir, 'rev-parse', 'main')).toBe(branchHead);
    expect(git(h.remote.dir, 'rev-list', '--merges', '--count', 'main')).toBe('0');
    expect(appliedTypes(h)).toEqual(expect.arrayContaining(['undo_expired', 'stage_started', 'merged', 'release_done']));
    // The Validator ran in Code mode on the integrating Stage; the test step ran again after the (skipped) rebase.
    const integrating = h.daemon.store.stagesOfTask(h.task.id, 'validator').at(-1)!;
    expect(integrating).toMatchObject({ status: 'succeeded' });
    expect(h.briefs()[4]).toContain('### What to judge');
    expect(h.specs).toHaveLength(2);
    expect(h.releaseSpecs).toHaveLength(1);
    await vi.waitFor(() => expect(existsSync(h.worktree)).toBe(false));
    // The Branch is kept.
    expect(git(join(h.daemon.paths.data, 'repos', 'training.git'), 'rev-parse', `refs/heads/${branchOf(h)}`)).toBe(branchHead);

    const send = card(h);
    await vi.waitFor(() => expect(latestText(h, send)).toMatch(/\n\n📦 Released internal build 0\.4\.2$/));
    expect(latestText(h, send)).not.toContain(ACCEPTED_LINE);
    await vi.waitFor(() => expect(sentOf(h, 'released')).toHaveLength(1));
    const replies = h.tg.effective().filter((call) => call.method === 'sendMessage' && String(call.payload['text']).startsWith('📦'));
    expect(replies).toHaveLength(1);
    expect(replies[0]!.payload).toMatchObject({ text: '📦 Released as internal build 0.4.2.', disable_notification: true, reply_parameters: { message_id: send.sent_message_id } });
    const edits = h.tg.effective().filter((call) => call.method === 'editMessageText' && call.payload['message_id'] === send.sent_message_id);
    expect(String(edits.at(-1)!.payload['text'])).toContain('📦 Released internal build 0.4.2');
  });

  it('no release step: released, card and reply read ✅ Merged · no release step', async () => {
    const h = await harness([...ROUND, REVALIDATE, HOLD], { recipe: EVIDENCE_RECIPE, evidence: EVIDENCE_FILES });
    await h.start();
    await acceptAndExpire(h);
    await vi.waitFor(() => expect(h.stateOf()).toBe('released'), { timeout: 20_000 });
    expect(appliedTypes(h)).toContain('no_release_step');
    expect(h.releaseSpecs).toHaveLength(0);
    await vi.waitFor(() => expect(sentOf(h, 'released')).toHaveLength(1));
    expect(sentOf(h, 'released')[0]!.payload.params['text']).toBe('✅ Merged · no release step');
    await vi.waitFor(() => expect(latestText(h, card(h))).toMatch(/\n\n✅ Merged · no release step$/));
  });

  it('conflict: back to implementing with a budget unit, the conflict and the rebase steps in the brief; the next card says Re-review', async () => {
    const h = await harness([...ROUND, done('rebased on main'), verdict('pass'), produce(), verify(), HOLD], { recipe: RELEASE_RECIPE, evidence: EVIDENCE_FILES });
    const n = h.task.task_no!;
    await h.start();
    await vi.waitFor(() => expect(sentOf(h, 'review_card')).toHaveLength(1), { timeout: 20_000 });
    // main adds the same file the Branch adds: an add/add conflict.
    const mainBefore = h.remote.commit({ [`.antipod/tasks/${n}.yaml`]: 'something else\n' });
    const branchBefore = git(h.worktree, 'rev-parse', 'HEAD');
    await acceptAndExpire(h);
    await vi.waitFor(() => expect(appliedTypes(h)).toContain('rebase_or_revalidation_failed'), { timeout: 20_000 });
    expect(h.daemon.store.getTask(h.task.id)).toMatchObject({ budget_used: 2 });
    // The abort left the Branch as it was; main is untouched.
    expect(git(h.worktree, 'rev-parse', 'HEAD')).toBe(branchBefore);
    expect(git(h.remote.dir, 'rev-parse', 'main')).toBe(mainBefore);
    await vi.waitFor(() => expect(h.briefs().length).toBeGreaterThanOrEqual(5));
    const brief = h.briefs()[4]!;
    expect(brief).toContain(`Integration after Accept failed (conflict): .antipod/tasks/${n}.yaml`);
    expect(brief).toContain('Run `git rebase origin/main`, resolve each stop');
    expect(brief).toContain('`git rebase --continue`');

    // The next Review carries the Re-review line under the title.
    await vi.waitFor(() => expect(sentOf(h, 'review_card')).toHaveLength(2), { timeout: 20_000 });
    const text = String(card(h, 2).payload.params['text']);
    expect(text.split('\n').slice(0, 2)).toEqual([`<b>#${n} · Rest timer</b>`, 'Re-review: rebase needed changes after your Accept.']);
    expect(String(card(h, 1).payload.params['text'])).not.toContain('Re-review');
  });

  it('revalidation fails: the test after the rebase exits 1; back to implementing with the log tail in the brief', async () => {
    const h = await harness([...ROUND, HOLD], {
      recipe: RELEASE_RECIPE,
      evidence: EVIDENCE_FILES,
      tests: [{ outcome: 'exited', exit_code: 0 }, { outcome: 'exited', exit_code: 1, log: 'FAILED TimerTest > afterRebase\n' }],
    });
    await h.start();
    await acceptAndExpire(h);
    await vi.waitFor(() => expect(h.stateOf()).toBe('implementing'), { timeout: 20_000 });
    expect(h.daemon.store.getTask(h.task.id)).toMatchObject({ budget_used: 2 });
    const failed = h.daemon.store.stageEventsOfTask(h.task.id).find((row) => row.event_type === 'rebase_or_revalidation_failed')!;
    expect(JSON.parse(failed.payload)).toMatchObject({ reason: 'test', detail: expect.stringContaining('FAILED TimerTest > afterRebase') });
    await vi.waitFor(() => expect(h.briefs().length).toBeGreaterThanOrEqual(5));
    expect(h.briefs()[4]).toContain('Integration after Accept failed (test)');
    expect(h.briefs()[4]).toContain('FAILED TimerTest > afterRebase');
    expect(git(h.remote.dir, 'rev-list', '--count', 'main')).toBe('1');
  });

  it('main moved after the rebase: stage_failed(main_moved), the integration re-runs with no budget unit and merges on top', async () => {
    const slowPass: FakeRun = { ...REVALIDATE, sleepMs: 1500 };
    const h = await harness([...ROUND, slowPass, REVALIDATE, HOLD], { recipe: RELEASE_RECIPE, evidence: EVIDENCE_FILES });
    await h.start();
    await acceptAndExpire(h);
    // While the first revalidation runs, another merge lands on main.
    await vi.waitFor(() => expect(fakeCalls(h.fake)).toHaveLength(5), { timeout: 20_000 });
    const other = h.remote.commit({ 'other.txt': 'merged by #13\n' });
    await vi.waitFor(() => expect(h.stateOf()).toBe('released'), { timeout: 20_000 });
    const validators = h.daemon.store.stagesOfTask(h.task.id, 'validator');
    expect(validators.at(-2)).toMatchObject({ status: 'failed', reason: 'main_moved' });
    expect(validators.at(-1)).toMatchObject({ status: 'succeeded', attempt: 2 });
    expect(h.daemon.store.getTask(h.task.id)).toMatchObject({ budget_used: 1 });
    // Rebased on the other merge, then fast-forwarded: linear, no merge commit.
    expect(git(h.remote.dir, 'rev-parse', 'main~1')).toBe(other);
    expect(git(h.remote.dir, 'rev-parse', 'main')).toBe(git(h.remote.dir, 'rev-parse', `refs/heads/${branchOf(h)}`));
    expect(git(h.remote.dir, 'rev-list', '--merges', '--count', 'main')).toBe('0');
  });

  it('the remote refuses the push to main: stage_failed(merge) with the refusal as detail, retried, then stuck; main untouched', async () => {
    const h = await harness([...ROUND, REVALIDATE, REVALIDATE, REVALIDATE, HOLD], { recipe: RELEASE_RECIPE, evidence: EVIDENCE_FILES });
    const before = git(h.remote.dir, 'rev-parse', 'main');
    // Branch pushes pass; only `main` is protected.
    const hook = join(h.remote.dir, '.git', 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\nwhile read old new ref; do\n  if [ "$ref" = refs/heads/main ]; then echo "protected branch: main" >&2; exit 1; fi\ndone\n', { mode: 0o755 });
    await h.start();
    await acceptAndExpire(h);
    await vi.waitFor(() => expect(h.stateOf()).toBe('stuck'), { timeout: 30_000 });
    const validators = h.daemon.store.stagesOfTask(h.task.id, 'validator').filter((stage) => stage.reason === 'merge');
    expect(validators.map((stage) => stage.attempt)).toEqual([1, 2, 3]);
    // Cause first, no command line (Owner decision 2026-12-18).
    for (const stage of validators) expect(stage.detail).toBe('push to main refused: protected branch: main');
    await vi.waitFor(() => expect(h.daemon.store.getTask(h.task.id)?.stuck_reason).toBe('validator Stage failed 3 times; last failure: merge (push to main refused: protected branch: main)'));
    expect(git(h.remote.dir, 'rev-parse', 'main')).toBe(before);
    // The Branch itself was pushed before the refusal.
    expect(git(h.remote.dir, 'rev-parse', `refs/heads/${branchOf(h)}`)).not.toBe(before);
  });

  it('release fails: release_failed with a loud notice and buttons, main kept; Retry release runs it again and releases', async () => {
    const h = await harness([...ROUND, REVALIDATE, HOLD], {
      recipe: RELEASE_RECIPE,
      evidence: EVIDENCE_FILES,
      releases: [{ outcome: 'exited', exit_code: 2, log: 'uploading\nupload refused\n' }, { outcome: 'exited', exit_code: 0 }],
    });
    const n = h.task.task_no!;
    await h.start();
    await acceptAndExpire(h);
    await vi.waitFor(() => expect(h.stateOf()).toBe('release_failed'), { timeout: 20_000 });
    const head = git(h.remote.dir, 'rev-parse', 'main');
    expect(head).toBe(git(h.remote.dir, 'rev-parse', `refs/heads/${branchOf(h)}`));
    await vi.waitFor(() => expect(sentOf(h, 'release_failed')).toHaveLength(1));
    const notice = sentOf(h, 'release_failed')[0]!;
    expect(notice.payload.params['text']).toBe(`❌ #${n} merged · release failed: exit 2: upload refused. Main not rolled back.`);
    expect(latestButtons(h, notice).map((b) => b.text)).toEqual(['Retry release', 'Leave it']);
    const call = h.tg.effective().find((c) => c.method === 'sendMessage' && String(c.payload['text']).startsWith('❌'))!;
    expect(call.payload['disable_notification']).toBe(false);
    await vi.waitFor(() => expect(latestText(h, card(h))).toMatch(/\n\n❌ Merged · release failed$/));

    tapNotice(h, 'Retry release');
    await vi.waitFor(() => expect(h.stateOf()).toBe('released'), { timeout: 20_000 });
    expect(appliedTypes(h)).toEqual(expect.arrayContaining(['release_failed', 'retry_release', 'release_done']));
    expect(h.releaseSpecs).toHaveLength(2);
    expect(git(h.remote.dir, 'rev-parse', 'main')).toBe(head);
    await vi.waitFor(() => expect(latestText(h, notice)).toBe('⏳ Retrying release'));
    expect(latestButtons(h, notice)).toEqual([]);
    await vi.waitFor(() => expect(latestText(h, card(h))).toMatch(/\n\n📦 Released$/));
    await vi.waitFor(() => expect(sentOf(h, 'released').map((row) => row.payload.params['text'])).toEqual(['📦 Released.']));
  });

  it('Leave it: released, the notice reads Left unreleased, the card ✅ Merged · not released, no reply; a stale tap names the state', async () => {
    const h = await harness([...ROUND, REVALIDATE, HOLD], { recipe: RELEASE_RECIPE, evidence: EVIDENCE_FILES, releases: [{ outcome: 'exited', exit_code: 2 }] });
    const n = h.task.task_no!;
    await h.start();
    await acceptAndExpire(h);
    await vi.waitFor(() => expect(sentOf(h, 'release_failed')).toHaveLength(1), { timeout: 20_000 });
    const notice = sentOf(h, 'release_failed')[0]!;
    const retry = latestButtons(h, notice).find((b) => b.text === 'Retry release')!.callback_data;
    tapNotice(h, 'Leave it');
    await vi.waitFor(() => expect(h.stateOf()).toBe('released'), { timeout: 20_000 });
    await vi.waitFor(() => expect(latestText(h, notice)).toBe('Left unreleased'));
    await vi.waitFor(() => expect(latestText(h, card(h))).toMatch(/\n\n✅ Merged · not released$/));
    await vi.waitFor(() => expect(existsSync(h.worktree)).toBe(false));
    expect(sentOf(h, 'released')).toEqual([]);
    expect(h.releaseSpecs).toHaveLength(1);
    // An old button acts no more (EXPERIENCE Stale button).
    updateId += 1;
    h.tg.pushUpdates(tapUpdate(updateId, retry, { messageId: notice.sent_message_id! }));
    await vi.waitFor(() => expect(h.toasts().at(-1)).toBe(`#${n} is released now.`));
    expect(h.stateOf()).toBe('released');
  });

  it('restart mid-release: the release is reported interrupted by restart and never run twice', async () => {
    const h = await harness([...ROUND, REVALIDATE, HOLD], { recipe: RELEASE_RECIPE, evidence: EVIDENCE_FILES, releases: [{ hang: true }, { outcome: 'exited', exit_code: 0 }] });
    const n = h.task.task_no!;
    await h.start();
    await acceptAndExpire(h);
    await vi.waitFor(() => expect(h.releaseSpecs).toHaveLength(1), { timeout: 20_000 });
    expect(h.stateOf()).toBe('merged');
    // The daemon dies mid-release: its step run is left `running`, as a kill leaves it.
    await h.daemon.stop('test');
    running.splice(running.indexOf(h.daemon), 1);
    const db = new Database(join(h.daemon.paths.data, 'antipod.db'));
    db.prepare("UPDATE step_runs SET status = 'running', reason = NULL, ended_at = NULL WHERE step = 'release'").run();
    db.close();
    h.daemon = await bootDaemon(h.boot);
    running.push(h.daemon);
    await vi.waitFor(() => expect(h.daemon.store.getTask(h.task.id)?.state).toBe('release_failed'), { timeout: 20_000 });
    const failed = h.daemon.store.stageEventsOfTask(h.task.id).filter((row) => row.event_type === 'release_failed');
    expect(failed.map((row) => JSON.parse(row.payload))).toEqual([{ type: 'release_failed', reason: 'interrupted by restart' }]);
    expect(h.releaseSpecs).toHaveLength(1);
    expect(h.daemon.store.stepRunsOfTask(h.task.id, 'release')).toMatchObject([{ status: 'failed', reason: 'restart' }]);
    await vi.waitFor(() => expect(sentOf(h, 'release_failed').map((row) => row.payload.params['text'])).toEqual([`❌ #${n} merged · release failed: interrupted by restart. Main not rolled back.`]));
  });

  it('restart after a finished release: boot replays release_done with its label and never runs the step again', async () => {
    const h = await harness([...ROUND, REVALIDATE, HOLD], { recipe: RELEASE_RECIPE, evidence: EVIDENCE_FILES, releases: [{ hang: true }, { outcome: 'exited', exit_code: 1 }] });
    await h.start();
    await acceptAndExpire(h);
    await vi.waitFor(() => expect(h.releaseSpecs).toHaveLength(1), { timeout: 20_000 });
    const out = h.releaseSpecs[0]!.env['ANTIPOD_OUT']!;
    // The daemon dies right after the step finished, before its outcome was applied.
    await h.daemon.stop('test');
    running.splice(running.indexOf(h.daemon), 1);
    writeFileSync(join(out, 'release.txt'), '\ninternal build 0.4.3\n');
    const db = new Database(join(h.daemon.paths.data, 'antipod.db'));
    db.prepare("UPDATE step_runs SET status = 'finished', outcome = 'exited', exit_code = 0, reason = NULL WHERE step = 'release'").run();
    db.close();
    h.daemon = await bootDaemon(h.boot);
    running.push(h.daemon);
    await vi.waitFor(() => expect(h.daemon.store.getTask(h.task.id)?.state).toBe('released'), { timeout: 20_000 });
    const done = h.daemon.store.stageEventsOfTask(h.task.id).filter((row) => row.event_type === 'release_done');
    expect(done.map((row) => JSON.parse(row.payload))).toEqual([{ type: 'release_done', label: 'internal build 0.4.3' }]);
    expect(h.releaseSpecs).toHaveLength(1);
  });

  it('a release timeout and a busy capability are release_failed with reason timeout and capability_busy', async () => {
    const h = await harness([...ROUND, REVALIDATE, HOLD], {
      recipe: RELEASE_RECIPE,
      evidence: EVIDENCE_FILES,
      releases: [{ outcome: 'timeout', exit_code: null }, { outcome: 'capability_busy', exit_code: null }],
    });
    await h.start();
    await acceptAndExpire(h);
    await vi.waitFor(() => expect(h.stateOf()).toBe('release_failed'), { timeout: 20_000 });
    await vi.waitFor(() => expect(sentOf(h, 'release_failed')).toHaveLength(1));
    tapNotice(h, 'Retry release');
    await vi.waitFor(() => expect(h.releaseSpecs).toHaveLength(2), { timeout: 20_000 });
    await vi.waitFor(() => expect(h.daemon.store.stageEventsOfTask(h.task.id).filter((row) => row.event_type === 'release_failed' && row.status === 'applied')).toHaveLength(2));
    const reasons = h.daemon.store
      .stageEventsOfTask(h.task.id)
      .filter((row) => row.event_type === 'release_failed')
      .map((row) => (JSON.parse(row.payload) as { reason: string }).reason);
    expect(reasons).toEqual(['timeout', 'capability_busy']);
    expect(h.stateOf()).toBe('release_failed');
  });

  it('a Branch already on main when the integration resumes is merged: no test, no Validator (retro A2)', async () => {
    const h = await harness([...ROUND, REVALIDATE, HOLD], {
      recipe: RELEASE_RECIPE,
      evidence: EVIDENCE_FILES,
      tests: [{ outcome: 'exited', exit_code: 0 }, { hang: true }],
    });
    await h.start();
    await acceptAndExpire(h);
    await vi.waitFor(() => expect(h.specs).toHaveLength(2), { timeout: 20_000 });
    expect((await h.daemon.coordinator.applyEvent(h.task.id, { type: 'pause' })).applied).toBe(true);
    await vi.waitFor(() => expect(h.daemon.store.stepRunsOfTask(h.task.id, 'test')[0]).toMatchObject({ status: 'failed', reason: 'aborted' }));
    await h.daemon.coordinator.idle();
    expect(h.stateOf()).toBe('paused');
    // A push that raced the pause (or a timed-out one the remote took) put the rebased Branch on main.
    const head = git(h.remote.dir, 'rev-parse', `refs/heads/${branchOf(h)}`);
    git(h.remote.dir, 'update-ref', 'refs/heads/main', head);
    const calls = fakeCalls(h.fake).length;

    expect((await h.daemon.coordinator.applyEvent(h.task.id, { type: 'resume' })).applied).toBe(true);
    await vi.waitFor(() => expect(h.stateOf()).toBe('released'), { timeout: 20_000 });
    expect(appliedTypes(h)).toContain('merged');
    expect(appliedTypes(h)).not.toContain('rebase_or_revalidation_failed');
    expect(h.specs).toHaveLength(2);
    expect(fakeCalls(h.fake)).toHaveLength(calls);
    expect(git(h.remote.dir, 'rev-parse', 'main')).toBe(head);
  });

  it('resume right after a pause runs the integration again only once the old one has stopped (retro R9)', async () => {
    const h = await harness([...ROUND, REVALIDATE, HOLD], {
      recipe: RELEASE_RECIPE,
      evidence: EVIDENCE_FILES,
      tests: [{ outcome: 'exited', exit_code: 0 }, { hang: true, stopMs: 500 }, { outcome: 'exited', exit_code: 0 }],
    });
    await h.start();
    await acceptAndExpire(h);
    await vi.waitFor(() => expect(h.specs).toHaveLength(2), { timeout: 20_000 });
    const old = h.daemon.store.getTask(h.task.id)!.current_stage_id!;
    await h.daemon.coordinator.pauseTask(h.task.id);
    await h.daemon.coordinator.resumeTask(h.task.id);
    await h.daemon.coordinator.idle();
    await h.daemon.executor.drain();
    expect(h.stateOf()).toBe('integrating');
    expect(h.daemon.integration.running()).toEqual([old]);
    // Held, not run: a crash now would replay it.
    expect(h.daemon.store.pendingEffects().map((row) => row.kind)).toEqual(['integrate']);
    await vi.waitFor(() => expect(h.stateOf()).toBe('released'), { timeout: 20_000 });
    expect(h.specs).toHaveLength(3);
    expect(appliedTypes(h)).not.toContain('rebase_or_revalidation_failed');
  });

  it('pause while the post-rebase test runs aborts it: no rebase_or_revalidation_failed, no Validator; resume re-runs the integration', async () => {
    const h = await harness([...ROUND, REVALIDATE, HOLD], {
      recipe: RELEASE_RECIPE,
      evidence: EVIDENCE_FILES,
      tests: [{ outcome: 'exited', exit_code: 0 }, { hang: true }, { outcome: 'exited', exit_code: 0 }],
    });
    await h.start();
    await acceptAndExpire(h);
    await vi.waitFor(() => expect(h.specs).toHaveLength(2), { timeout: 20_000 });
    expect(h.stateOf()).toBe('integrating');
    expect((await h.daemon.coordinator.applyEvent(h.task.id, { type: 'pause' })).applied).toBe(true);
    await vi.waitFor(() => expect(h.daemon.store.stepRunsOfTask(h.task.id, 'test')[0]).toMatchObject({ status: 'failed', reason: 'aborted' }));
    await h.daemon.coordinator.idle();
    expect(h.stateOf()).toBe('paused');
    expect(appliedTypes(h)).not.toContain('rebase_or_revalidation_failed');
    expect(fakeCalls(h.fake)).toHaveLength(4);

    expect((await h.daemon.coordinator.applyEvent(h.task.id, { type: 'resume' })).applied).toBe(true);
    await vi.waitFor(() => expect(h.stateOf()).toBe('released'), { timeout: 20_000 });
    expect(h.specs).toHaveLength(3);
    expect(fakeCalls(h.fake)).toHaveLength(5);
    expect(appliedTypes(h)).not.toContain('rebase_or_revalidation_failed');
  });
});
