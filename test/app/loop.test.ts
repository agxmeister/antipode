import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STUCK_FOOTER } from '../../src/adapters/telegram/cards/stuck-card.ts';
import { bootDaemon, type Daemon } from '../../src/app/daemon.ts';
import { STUCK_TOAST } from '../../src/app/stuck.ts';
import type { Task } from '../../src/core/domain/task.ts';
import type { StepResult, StepRunner, StepSpec } from '../../src/core/ports/step-runner.ts';
import { fakeCalls, fakeClaudeDir, pathWithFakeClaude, setFakeRuns, type FakeRun } from '../helpers/claude.ts';
import { fakeClock, type FakeClock } from '../helpers/clock.ts';
import { createTempRemote, git, validRecipe, type TempRemote } from '../helpers/git.ts';
import { mp4Bytes } from '../helpers/evidence.ts';
import { createTempHome, OWNER_ID } from '../helpers/home.ts';
import { CHAT_ID, fakeTelegram, tapUpdate, textUpdate, type FakeTelegram } from '../helpers/telegram.ts';
import { ACCEPTED_LINE } from '../../src/adapters/telegram/cards/review.ts';
import { STALE_TAP_TOAST } from '../../src/adapters/telegram/poller.ts';
import { REVIEW_TOAST } from '../../src/app/review.ts';
import { correctionTarget } from '../../src/app/intake.ts';
import type { OutboxRow } from '../../src/core/domain/telegram.ts';

const running: Daemon[] = [];

afterEach(async () => {
  for (const daemon of running.splice(0)) await daemon.stop('test');
});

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

function scriptedRunner(results: Array<StepResult & { log?: string }>, evidence: EvidenceScript = {}): { runner: StepRunner; specs: StepSpec[] } {
  const specs: StepSpec[] = [];
  let evidenceRuns = 0;
  return {
    specs,
    runner: {
      refusal: () => undefined,
      run: async (spec) => {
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
  options: { budget?: number; tests?: Array<StepResult & { log?: string }>; recipe?: string; runner?: StepRunner; evidence?: EvidenceScript } = {},
): Promise<Harness> {
  const home = createTempHome({ owner: { telegram_user_id: OWNER_ID } });
  const fake = fakeClaudeDir(home.root);
  setFakeRuns(fake, runs);
  const remote = createTempRemote();
  remote.commit({ 'antipod.yaml': options.recipe ?? validRecipe(), '.antipod/inbox/timer.yaml': contract(options.budget) });
  const tg = fakeTelegram();
  tg.respond('getChat', (payload) => ({ id: payload['chat_id'], type: 'supergroup', title: 'Antipode · Training' }));
  tg.respond('getMe', () => ({ id: 1, is_bot: true, first_name: 'Antipode', username: 'antipode_bot', can_read_all_group_messages: true }));
  const { runner, specs } = scriptedRunner(options.tests ?? [{ outcome: 'exited', exit_code: 0 }], options.evidence);
  const clock = fakeClock();
  const daemon = await bootDaemon({
    env: { ...home.env, PATH: pathWithFakeClaude() },
    clock,
    telegramApi: tg.api,
    timeZone: 'UTC',
    stageKillGraceMs: 300,
    containerRunner: options.runner ?? runner,
  });
  running.push(daemon);
  const registered = await daemon.registration.register({ repo: remote.dir, chatId: CHAT_ID });
  if (!registered.ok) throw new Error(registered.reason);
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
    expect(h.daemon.store.getTask(h.task.id)).toMatchObject({ budget_limit: 3, budget_used: 1, stuck_reason: null });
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
    expect(readdirSync(prior).sort()).toEqual([...round1.map((row) => `${row.id}.${row.kind === 'screencast' ? 'mp4' : 'png'}`), 'index.json'].sort());
    expect(JSON.parse(readFileSync(join(prior, 'index.json'), 'utf8'))).toEqual(round1.map((row) => ({ evidence_id: row.id, criterion_id: row.criterion_id, kind: row.kind })));
    expect(readFileSync(join(prior, `${before.id}.mp4`))).toEqual(AC1_VIDEO);
    const producer = h.briefs()[6]!;
    expect(producer).toContain(`- ${before.id} · AC1 · screencast`);
    expect(producer).toContain(realpathSync(prior));
    const round2 = rows(h, 2);
    expect(round2).toHaveLength(2);
    expect(round2.find((row) => row.criterion_id === 'AC1')?.before_of).toBe(before.id);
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
    expect(review[2]!.payload['text']).toBe([`<b>#${n} · Rest timer</b>`, '', 'Add a rest timer after each set.', '', 'AC1 ✅ AC2 ⚠️'].join('\n'));
    expect(cardButtons(h, 1)).toEqual(['Accept', 'Request changes']);
    const oldAccept = callbackOf(h, 1, 'Accept');

    // Request changes: keyboard gone, force-reply sent, still in review.
    setFakeRuns(h.fake, [...ROUND, correction(n, 'make the timer bigger and centered'), done('timer enlarged and centered\nalso moved it'), verdict('pass'), produce(), verify(), HOLD]);
    tapCard(h, 1, callbackOf(h, 1, 'Request changes'));
    await vi.waitFor(() => expect(prompts(h)).toHaveLength(1));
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
    expect(h.daemon.store.outboxOfChat(CHAT_ID).filter((row) => row.task_id === scratch[0]!.id && row.kind === 'draft_card')).toEqual([]);

    // The second Review: Changed: line; the round-1 card has no buttons; a tap on it is replaced.
    expect(String(card(h, 2)['text'])).toContain('\nChanged: timer enlarged and centered\n');
    expect(cardButtons(h, 2)).toEqual(['Accept', 'Request changes']);
    expect(cardButtons(h, 1)).toEqual([]);
    tapCard(h, 1, oldAccept);
    await vi.waitFor(() => expect(h.toasts().at(-1)).toBe(STALE_TAP_TOAST));
    expect(h.stateOf()).toBe('in_review');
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
    // An expired Undo is a stale tap.
    tapCard(h, 1, undo);
    await vi.waitFor(() => expect(h.toasts().at(-1)).toBe(STALE_TAP_TOAST));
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

  it('a Correction reply Intake reads as a missing Task, correction with not_actionable, or amendment is unhandled: the Task stays in review', async () => {
    const h = await harness([...ROUND, HOLD], { recipe: EVIDENCE_RECIPE, evidence: EVIDENCE_FILES });
    const n = h.task.task_no!;
    await h.start();
    await vi.waitFor(() => expect(cards(h)).toHaveLength(1), { timeout: 20_000 });
    tapCard(h, 1, callbackOf(h, 1, 'Request changes'));
    await vi.waitFor(() => expect(prompts(h)).toHaveLength(1));
    const outputs = [
      { instructions: [{ kind: 'correction', task: 99, note: 'bigger' }] },
      { instructions: [{ kind: 'correction', task: n, note: 'bigger' }, { kind: 'not_actionable', reason: 'just thanks' }] },
      { instructions: [{ kind: 'amendment', task: n, changes: 'drop AC2' }] },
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
