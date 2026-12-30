import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { bootDaemon, runDaemon } from '../../src/app/daemon.ts';
import { ensureHome } from '../../src/app/home.ts';
import { ulid } from '../../src/core/domain/ids.ts';
import { taskSchema } from '../../src/core/domain/task.ts';
import { reopenTestStore } from '../helpers/store.ts';
import { createTempRemote } from '../helpers/git.ts';
import { GitRepo } from '../../src/adapters/git/repo.ts';
import { AntipodError } from '../../src/core/domain/errors.ts';
import { migrations } from '../../src/adapters/sqlite/migrations/index.ts';
import { PID_FILE, writePidFile } from '../../src/adapters/host/runner.ts';
import { fakeClock } from '../helpers/clock.ts';
import { createTempHome, readLogLines, type TempHome } from '../helpers/home.ts';
import { CHAT_ID, fakeTelegram, tapUpdate, textUpdate } from '../helpers/telegram.ts';
import { fakeCalls, fakeClaudeDir, pathWithFakeClaude, setFakeRuns } from '../helpers/claude.ts';
import { bootFakeDaemon, stopDaemons } from '../helpers/daemon.ts';
import { CHANNEL_SETTING, parseChannelHealth } from '../../src/core/domain/telegram.ts';

function logOf(home: TempHome): Array<Record<string, unknown>> {
  return readLogLines(readFileSync(join(home.root, 'logs', 'antipod.log'), 'utf8'));
}

function events(home: TempHome): unknown[] {
  return logOf(home).map((line) => line['event']);
}

/** Starts `runDaemon` on a private signal emitter and resolves once `daemon_started` is logged. */
async function startRunning(home: TempHome) {
  const signals = new EventEmitter();
  const reports: string[] = [];
  const exit = runDaemon({ env: home.env, signals, report: (line) => reports.push(line) });
  for (let i = 0; i < 200 && signals.listenerCount('SIGTERM') === 0; i++) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  expect(signals.listenerCount('SIGTERM')).toBe(1);
  return { signals, exit, reports };
}

describe('daemon', () => {
  it('boots a fresh home: dirs, mode-700 secrets, migrated database, daemon_started', async () => {
    const home = createTempHome();
    const daemon = await bootDaemon({ env: home.env });
    await daemon.stop('test');

    for (const dir of ['data', 'logs', 'run', 'secrets']) {
      expect(statSync(join(home.root, dir)).isDirectory()).toBe(true);
    }
    expect(statSync(join(home.root, 'secrets')).mode & 0o777).toBe(0o700);
    const db = new Database(join(home.root, 'data', 'antipod.db'), { readonly: true });
    expect(db.pragma('user_version', { simple: true })).toBe(migrations.length);
    db.close();
    const started = logOf(home).find((line) => line['event'] === 'daemon_started');
    expect(started).toMatchObject({
      level: 30,
      msg: 'daemon_started',
      schema_version: migrations.length,
      stages_restarted: 0,
      effects_orphaned: 0,
      effects_replayed: 0,
    });
  });

  it('recovers steps at boot: kills a leased step left running, clears leases, fails its run with restart, serves the socket (AD-18)', async () => {
    const home = createTempHome();
    const paths = ensureHome(home.root);
    const ts = reopenTestStore(paths.database);
    const now = '2026-11-08T12:00:00.000Z';
    const project = { id: ulid(), name: 'training', paused_at: null, telegram_chat_id: null, repo_url: null, exclusive_capabilities: ['emu'], created_at: now };
    ts.store.insertProject(project);
    const task = taskSchema.parse({
      id: ulid(), project_id: project.id, kind: 'feature', task_no: 1, state: 'evidencing', current_stage_id: null, budget_used: 1, budget_limit: 5,
      review_round: 0, resume_state: null, stuck_reason: null, waiting_reason: null, undo_expires_at: null, config_sha: null, created_at: now, updated_at: now,
    });
    ts.store.insertTask(task);
    const runId = ulid();
    ts.store.insertStepRun({ id: runId, task_id: task.id, stage_id: null, step: 'evidence', runner: 'host', status: 'running', outcome: null, exit_code: null, reason: null, started_at: now, ended_at: null });
    ts.store.acquireLease({ capability: 'emu', task_id: task.id, step_run_id: runId, acquired_at: now });
    ts.close();
    const child = spawn('sh', ['-c', 'sleep 60 & wait'], { detached: true, stdio: 'ignore' });
    child.unref();
    mkdirSync(join(paths.data, 'steps', runId), { recursive: true });
    writePidFile(join(paths.data, 'steps', runId, PID_FILE), child.pid!);

    const daemon = await bootDaemon({ env: home.env, podman: '/nonexistent/podman' });
    try {
      expect(daemon.store.listLeases()).toEqual([]);
      expect(daemon.store.getStepRun(runId)).toMatchObject({ status: 'failed', reason: 'restart' });
      await vi.waitFor(() => expect(() => process.kill(child.pid!, 0)).toThrow());
      expect(statSync(join(paths.run, 'antipod.sock')).mode & 0o777).toBe(0o600);
    } finally {
      await daemon.stop('test');
    }
    expect(existsSync(join(paths.run, 'antipod.sock'))).toBe(false);
    expect(logOf(home).find((line) => line['event'] === 'daemon_started')).toMatchObject({ step_runs_failed: 1, host_steps_killed: 1, leases_cleared: 1 });
  });

  it('kills an orphaned Stage group at boot before recovery relaunches it; a recorded group whose start no longer matches is spared (AD-18); a Stage cancelled before the crash is killed too (retro R10)', async () => {
    const home = createTempHome();
    const paths = ensureHome(home.root);
    const ts = reopenTestStore(paths.database);
    const now = '2026-11-08T12:00:00.000Z';
    const project = { id: ulid(), name: 'training', paused_at: null, telegram_chat_id: null, repo_url: null, exclusive_capabilities: [], created_at: now };
    ts.store.insertProject(project);
    const live = { orphan: '', reused: '', cancelled: '' };
    const children: Record<keyof typeof live, ReturnType<typeof spawn>> = {
      orphan: spawn('sh', ['-c', 'sleep 60 & wait'], { detached: true, stdio: 'ignore' }),
      reused: spawn('sh', ['-c', 'sleep 60 & wait'], { detached: true, stdio: 'ignore' }),
      cancelled: spawn('sh', ['-c', 'sleep 60 & wait'], { detached: true, stdio: 'ignore' }),
    };
    try {
      for (const [n, key] of (['orphan', 'reused', 'cancelled'] as const).entries()) {
        const stageId = ulid();
        live[key] = stageId;
        const task = taskSchema.parse({
          id: ulid(), project_id: project.id, kind: 'feature', task_no: n + 1, ...(key === 'cancelled' ? { state: 'paused', current_stage_id: null, resume_state: 'implementing' } : { state: 'implementing', current_stage_id: stageId, resume_state: null }), budget_used: 1, budget_limit: 5,
          review_round: 0, stuck_reason: null, waiting_reason: null, undo_expires_at: null, config_sha: null, created_at: now, updated_at: now,
        });
        ts.store.insertTask(task);
        ts.store.insertStage({ id: stageId, task_id: task.id, role: 'implementer', attempt: 1, status: key === 'cancelled' ? 'cancelled' : 'running', reason: null, created_at: now, started_at: now, ended_at: null });
        children[key].unref();
        mkdirSync(join(paths.data, 'stages', stageId), { recursive: true });
        writePidFile(join(paths.data, 'stages', stageId, PID_FILE), children[key].pid!);
      }
      ts.close();
      // The recorded start is later than the live process's (beyond the tolerance): a reused pid.
      const reusedFile = join(paths.data, 'stages', live.reused, PID_FILE);
      const [pid, start] = readFileSync(reusedFile, 'utf8').trim().split(' ');
      writeFileSync(reusedFile, `${pid} ${Number(start) + 60}\n`);

      const daemon = await bootDaemon({ env: home.env, podman: '/nonexistent/podman' });
      try {
        await vi.waitFor(() => expect(() => process.kill(-children.orphan.pid!, 0)).toThrow());
        await vi.waitFor(() => expect(() => process.kill(-children.cancelled.pid!, 0)).toThrow());
        expect(daemon.store.getStage(live.cancelled)).toMatchObject({ status: 'cancelled' });
        expect(() => process.kill(-children.reused.pid!, 0)).not.toThrow();
        // Recovery ran after the kill: the Stage was failed `restart` (and relaunched by the retry policy).
        expect(daemon.store.getStage(live.orphan)).toMatchObject({ status: 'failed', reason: 'restart' });
      } finally {
        await daemon.stop('test');
      }
      const log = logOf(home);
      expect(log.find((line) => line['event'] === 'daemon_started')).toMatchObject({ stages_killed: 2, stages_restarted: 2 });
      expect(log).toContainEqual(expect.objectContaining({ event: 'stage_killed', stage_id: live.orphan, pid: children.orphan.pid }));
      expect(log).toContainEqual(expect.objectContaining({ event: 'stage_kill_skipped', stage_id: live.reused, why: 'pid reused' }));
      const killedAt = log.findIndex((line) => line['event'] === 'stage_killed');
      const restartedAt = log.findIndex((line) => line['stage_id'] === live.orphan && line['event'] !== 'stage_killed');
      expect(restartedAt === -1 || restartedAt > killedAt).toBe(true);
    } finally {
      for (const child of Object.values(children)) {
        try {
          process.kill(-child.pid!, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }
    }
  });

  it('wires the Coordinator core: a Task moves through the store and effects drain after commit', async () => {
    const home = createTempHome();
    const daemon = await bootDaemon({ env: home.env });
    const project = await daemon.coordinator.createProject('p');
    const task = await daemon.coordinator.createTask({ project_id: project.id, kind: 'bootstrap' });
    expect(task.budget_limit).toBe(daemon.config().limits.iteration_budget);
    await daemon.coordinator.applyEvent(task.id, { type: 'scheduler_start' });
    expect(daemon.store.getTask(task.id)).toMatchObject({ state: 'implementing', budget_used: 1 });
    // The commit hook drains without anyone calling drain(). The Task has no worktree, so every launch
    // fails `launch` and is retried, never left pending, until its retries run out (AD-4); a bootstrap
    // then ends `cancelled(onboarding_blocked)` (AD-13).
    await vi.waitFor(() => expect(daemon.store.getTask(task.id)?.state).toBe('cancelled'));
    expect(daemon.store.getTask(task.id)?.cancel_reason).toBe('onboarding_blocked');
    expect(daemon.store.effectsOfTask(task.id).map((row) => [row.kind, row.status])).toEqual([
      ['start_stage', 'done'],
      ['start_stage', 'done'],
      ['start_stage', 'done'],
      // The Onboarding-blocked notice; without Telegram it is logged.
      ['notify', 'done'],
    ]);
    expect(daemon.store.stagesOfTask(task.id).map((stage) => [stage.status, stage.reason])).toEqual([
      ['failed', 'launch'],
      ['failed', 'launch'],
      ['failed', 'launch'],
    ]);
    expect(daemon.executor.has('start_stage')).toBe(true);
    expect(daemon.executor.has('cancel_stage')).toBe(true);
    expect(daemon.executor.has('run_test_step')).toBe(true);
    expect(daemon.executor.has('back_online')).toBe(true);
    await daemon.stop('test');
    expect(logOf(home).find((line) => line['event'] === 'stage_launch_failed')).toMatchObject({ level: 50, reason: 'launch', task_id: task.id });
  });

  it('one tick starts a queued bootstrap Task: implementing with a start_stage effect (AD-11)', async () => {
    const home = createTempHome();
    const daemon = await bootDaemon({ env: home.env, clock: fakeClock() });
    const project = await daemon.coordinator.createProject('p');
    const task = await daemon.coordinator.createTask({ project_id: project.id, kind: 'bootstrap' });
    await daemon.tick();
    expect(daemon.store.getTask(task.id)).toMatchObject({ state: 'implementing', waiting_reason: null });
    expect(daemon.store.effectsOfTask(task.id).map((r) => r.kind)).toEqual(['start_stage']);
    await daemon.stop('test');
  });

  it('a full usage window from BootOptions.windowReader holds a queued Task and records one wait notice', async () => {
    const home = createTempHome();
    const resets_at = '2026-11-08T15:00:00.000Z';
    const windowReader = { read: async () => ({ five_hour: { utilization: 97, resets_at }, weekly: { utilization: 5, resets_at } }) };
    const daemon = await bootDaemon({ env: home.env, clock: fakeClock(), windowReader });
    const project = await daemon.coordinator.createProject('p');
    const task = await daemon.coordinator.createTask({ project_id: project.id, kind: 'bootstrap' });
    await daemon.tick();
    await daemon.tick();
    await daemon.coordinator.idle();
    await daemon.executor.drain();
    expect(daemon.store.getTask(task.id)).toMatchObject({ state: 'queued', waiting_reason: 'usage_window' });
    expect(daemon.store.effectsOfTask(task.id)).toMatchObject([{ kind: 'notify', status: 'done', effect: { notice_kind: 'usage_window_wait' } }]);
    await daemon.stop('test');
    expect(logOf(home).find((l) => l['event'] === 'notice')).toMatchObject({ notice_kind: 'usage_window_wait', task_id: task.id });
  });

  it('Hold via estimate: no reading, a calibrated estimate at 88% holds a queued Task with the estimated resets_at (spec 1-16)', async () => {
    const home = createTempHome();
    const clock = fakeClock();
    const daemon = await bootDaemon({ env: home.env, clock, windowReader: { read: async () => null } });
    const project = await daemon.coordinator.createProject('p');
    const earlier = await daemon.coordinator.createTask({ project_id: project.id, kind: 'bootstrap' });
    await daemon.coordinator.applyEvent(earlier.id, { type: 'pause' });
    const now = clock.now().getTime();
    const hour = 60 * 60 * 1000;
    // 10k tokens took 4%; 220k tokens in the last 5 h → 88%, resetting 5 h after the oldest of them.
    for (const [offset, tokens, share] of [
      [-6 * hour, 10_000, 4],
      [-4 * hour, 100_000, null],
      [-1 * hour, 120_000, null],
    ] as const) {
      const id = ulid();
      const at = new Date(now + offset).toISOString();
      daemon.store.insertStage({ id, task_id: earlier.id, role: 'implementer', attempt: 1, status: 'succeeded', reason: null, created_at: at, started_at: at, ended_at: at });
      daemon.store.insertCostSample({
        stage_id: id,
        task_id: earlier.id,
        project_id: project.id,
        role: 'implementer',
        input_tokens: tokens,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        cost_usd: null,
        duration_ms: 60_000,
        share,
        weekly_share: share === null ? null : 1,
        created_at: at,
      });
    }
    const task = await daemon.coordinator.createTask({ project_id: project.id, kind: 'bootstrap' });
    await daemon.tick();
    await daemon.coordinator.idle();
    await daemon.executor.drain();
    const resets_at = new Date(now - 4 * hour + 5 * hour).toISOString();
    expect(daemon.store.getTask(task.id)).toMatchObject({ state: 'queued', waiting_reason: 'usage_window' });
    expect(daemon.store.effectsOfTask(task.id)).toMatchObject([{ kind: 'notify', status: 'done', effect: { notice_kind: 'usage_window_wait', payload: { resets_at } } }]);
    expect(daemon.store.latestUsageSample()).toMatchObject({ source: 'estimate', five_hour_resets_at: resets_at });
    await daemon.stop('test');
    const unreadable = logOf(home).filter((line) => line['event'] === 'usage_window_unreadable');
    expect(unreadable).toHaveLength(1);
    expect(logOf(home).some((line) => line['event'] === 'notice' && line['notice_kind'] !== 'usage_window_wait')).toBe(false);
  });

  it('No calibration: no reading and no sample with a known share leaves the gate open (spec 1-16)', async () => {
    const home = createTempHome();
    const daemon = await bootDaemon({ env: home.env, clock: fakeClock(), windowReader: { read: async () => null } });
    const project = await daemon.coordinator.createProject('p');
    const task = await daemon.coordinator.createTask({ project_id: project.id, kind: 'bootstrap' });
    await daemon.tick();
    expect(daemon.store.getTask(task.id)).toMatchObject({ state: 'implementing', waiting_reason: null });
    expect(daemon.store.latestUsageSample()).toBeUndefined();
    await daemon.stop('test');
  });

  it('without a windowReader the daemon reads the Keychain through `security` on PATH: the test fake has no item, so no reading', async () => {
    const home = createTempHome();
    const daemon = await bootDaemon({ env: home.env, clock: fakeClock() });
    expect(await daemon.usage.read()).toBeNull();
    await daemon.stop('test');
  });

  it('wires the launch guard: with a full window a start_stage stays pending instead of failing no_handler', async () => {
    const home = createTempHome();
    const resets_at = '2026-11-08T15:00:00.000Z';
    const windowReader = { read: async () => ({ five_hour: { utilization: 97, resets_at }, weekly: { utilization: 5, resets_at } }) };
    const daemon = await bootDaemon({ env: home.env, clock: fakeClock(), windowReader });
    const project = await daemon.coordinator.createProject('p');
    const task = await daemon.coordinator.createTask({ project_id: project.id, kind: 'bootstrap' });
    await daemon.tick();
    await daemon.coordinator.applyEvent(task.id, { type: 'scheduler_start' });
    await daemon.coordinator.idle();
    await daemon.executor.drain();
    expect(daemon.store.getTask(task.id)).toMatchObject({ state: 'implementing', waiting_reason: 'usage_window' });
    expect(daemon.store.effectsOfTask(task.id).find((r) => r.kind === 'start_stage')).toMatchObject({ status: 'pending', error: null });
    await daemon.stop('test');
  });

  it('a full window holds a launch made before the first tick, and every relaunch recovery makes: ten restarts leave the Stage on attempt 1 (CAP-11)', async () => {
    const home = createTempHome();
    const resets_at = '2026-11-08T15:00:00.000Z';
    const windowReader = { read: async () => ({ five_hour: { utilization: 97, resets_at }, weekly: { utilization: 5, resets_at } }) };
    const daemon = await bootDaemon({ env: home.env, clock: fakeClock(), windowReader });
    const project = await daemon.coordinator.createProject('p');
    const task = await daemon.coordinator.createTask({ project_id: project.id, kind: 'bootstrap' });
    await daemon.coordinator.applyEvent(task.id, { type: 'scheduler_start' });
    await daemon.coordinator.idle();
    await daemon.executor.drain();
    expect(daemon.store.effectsOfTask(task.id).find((r) => r.kind === 'start_stage')?.status).toBe('pending');
    await daemon.stop('test');

    for (let n = 1; n <= 10; n++) {
      const restarted = await bootDaemon({ env: home.env, clock: fakeClock(), windowReader });
      await restarted.coordinator.idle();
      await restarted.executor.drain();
      const effects = restarted.store.effectsOfTask(task.id);
      const launches = effects.filter((r) => r.kind === 'start_stage');
      expect(launches.map((r) => [r.status, r.effect.kind === 'start_stage' ? r.effect.attempt : 0])).toEqual([
        ...Array.from({ length: n }, () => ['done', 1]),
        ['pending', 1],
      ]);
      expect(restarted.store.getTask(task.id)).toMatchObject({ state: 'implementing', waiting_reason: 'usage_window' });
      expect(effects.filter((r) => r.effect.kind === 'notify')).toHaveLength(1);
      await restarted.stop('test');
    }

    // The window reopened while the daemon was down: the relaunch answers the wait (retro R5).
    const open = { read: async () => ({ five_hour: { utilization: 5, resets_at }, weekly: { utilization: 5, resets_at } }) };
    const last = await bootDaemon({ env: home.env, clock: fakeClock(), windowReader: open });
    await last.coordinator.idle();
    await last.executor.drain();
    const kinds = last.store.effectsOfTask(task.id).flatMap((r) => (r.effect.kind === 'notify' ? [r.effect.notice_kind] : []));
    expect(kinds.filter((kind) => kind.startsWith('usage_window'))).toEqual(['usage_window_wait', 'usage_window_resumed']);
    await last.stop('test');
  });

  it('an effect committed while boot recovery drains still runs: a relaunch that fails during recovery is retried (retro A1)', async () => {
    const home = createTempHome();
    const resets_at = '2026-11-08T15:00:00.000Z';
    let full = true;
    const windowReader = { read: async () => ({ five_hour: { utilization: full ? 97 : 5, resets_at }, weekly: { utilization: 5, resets_at } }) };
    const daemon = await bootDaemon({ env: home.env, clock: fakeClock(), windowReader });
    const project = await daemon.coordinator.createProject('p');
    const task = await daemon.coordinator.createTask({ project_id: project.id, kind: 'bootstrap' });
    await daemon.coordinator.applyEvent(task.id, { type: 'scheduler_start' });
    await daemon.coordinator.idle();
    await daemon.executor.drain();
    expect(daemon.store.effectsOfTask(task.id).find((r) => r.kind === 'start_stage')?.status).toBe('pending');
    await daemon.stop('test');

    // The window is open now: recovery relaunches attempt 1, which fails (the Project has no main to branch from), and
    // that failure commits attempt 2 inside recovery's own drain.
    full = false;
    const restarted = await bootDaemon({ env: home.env, clock: fakeClock(), windowReader });
    // Boot itself drains them: nothing waits for a later notify or tick.
    expect(restarted.store.pendingEffects().filter((r) => r.task_id === task.id)).toEqual([]);
    const launches = restarted.store.effectsOfTask(task.id).filter((r) => r.kind === 'start_stage');
    expect(launches.map((r) => r.effect.kind === 'start_stage' ? r.effect.attempt : 0)).toEqual([1, 1, 2, 3]);
    expect(launches.every((r) => r.status === 'done')).toBe(true);
    // The Task ends where the Owner sees it, not silently `implementing`.
    expect(restarted.store.getTask(task.id)).toMatchObject({ state: 'cancelled', cancel_reason: 'onboarding_blocked' });
    expect(restarted.store.effectsOfTask(task.id).find((r) => r.effect.kind === 'notify' && r.effect.notice_kind === 'onboarding_blocked')).toMatchObject({ status: 'done' });
    await restarted.stop('test');
  });

  it('stop() waits for a tick whose window read is in flight, and the tick finishes cleanly', async () => {
    const home = createTempHome();
    let answer!: (value: null) => void;
    const windowReader = { read: () => new Promise<null>((resolve) => (answer = resolve)) };
    const daemon = await bootDaemon({ env: home.env, clock: fakeClock(), windowReader });
    const order: string[] = [];
    const ticking = daemon.tick().then(() => order.push('tick'));
    const stopping = daemon.stop('test').then(() => order.push('stop'));
    await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    expect(order).toEqual([]);
    answer(null);
    await Promise.all([ticking, stopping]);
    expect(order).toEqual(['tick', 'stop']);
    expect(logOf(home).filter((l) => l['event'] === 'scheduler_step_failed' || l['event'] === 'scheduler_tick_failed')).toEqual([]);
  });

  it('a sleep seen by the deadline tick queues back_online for every Project with an ACTIVE Task', async () => {
    const home = createTempHome();
    const clock = fakeClock();
    const daemon = await bootDaemon({ env: home.env, clock });
    const busy = await daemon.coordinator.createProject('busy');
    await daemon.coordinator.createTask({ project_id: busy.id, kind: 'bootstrap' });
    const idle = await daemon.coordinator.createProject('idle');
    await daemon.coordinator.createTask({ project_id: idle.id, kind: 'feature' });
    daemon.tick();
    clock.jumpWall(2 * 3_600_000);
    daemon.tick();
    await vi.waitFor(() => expect(daemon.store.pendingEffects().length + logOf(home).filter((l) => l['event'] === 'back_online').length).toBeGreaterThan(0));
    await daemon.coordinator.idle();
    await daemon.executor.settle();
    await daemon.stop('test');
    const lines = logOf(home);
    expect(lines.find((l) => l['event'] === 'sleep_detected')).toMatchObject({ gap_ms: 7_200_000 });
    expect(lines.filter((l) => l['event'] === 'back_online')).toMatchObject([{ project_id: busy.id, gap_ms: 7_200_000 }]);
  });

  it.each([
    ['missing owner id', { limits: { concurrency: 2 } }, 'owner.telegram_user_id'],
    ['concurrency out of range', { owner: { telegram_user_id: 1 }, limits: { concurrency: 4 } }, 'limits.concurrency'],
  ])('refuses to start on invalid config (%s), naming the key', async (_name, config, key) => {
    const home = createTempHome(config);
    const reports: string[] = [];
    const code = await runDaemon({ env: home.env, signals: new EventEmitter(), report: (l) => reports.push(l) });
    expect(code).toBe(1);
    expect(reports.join('\n')).toContain(key);
    expect(logOf(home).find((line) => line['event'] === 'daemon_boot_failed')).toMatchObject({
      level: 60,
      error_code: 'config_invalid',
    });
  });

  it('refuses to start when the database is newer than the code', async () => {
    const home = createTempHome();
    await (await bootDaemon({ env: home.env })).stop('test');
    const db = new Database(join(home.root, 'data', 'antipod.db'));
    db.pragma(`user_version = ${migrations.length + 1}`);
    db.close();

    const reports: string[] = [];
    const code = await runDaemon({ env: home.env, signals: new EventEmitter(), report: (l) => reports.push(l) });
    expect(code).toBe(1);
    expect(reports.join('\n')).toMatch(/newer than this code/);
    expect(logOf(home).at(-1)).toMatchObject({ event: 'daemon_boot_failed', error_code: 'database_newer_than_code' });
  });

  it('applies logging.level at boot', async () => {
    const home = createTempHome({ owner: { telegram_user_id: 1 }, logging: { level: 'debug' } });
    const daemon = await bootDaemon({ env: home.env });
    expect(daemon.logger.level).toBe('debug');
    await daemon.stop('test');
  });

  it('refuses a second daemon on the same home while the first runs, and releases on stop', async () => {
    const home = createTempHome();
    const pidFile = join(home.root, 'run', 'antipod.pid');
    const first = await bootDaemon({ env: home.env });
    expect(readFileSync(pidFile, 'utf8').trim()).toBe(String(process.pid));

    const second = bootDaemon({ env: home.env });
    await expect(second).rejects.toThrow(AntipodError);
    await expect(second).rejects.toThrow(`pid ${process.pid}`);
    const reports: string[] = [];
    expect(await runDaemon({ env: home.env, signals: new EventEmitter(), report: (l) => reports.push(l) })).toBe(1);
    expect(reports.join('\n')).toContain('another daemon');
    expect(existsSync(pidFile)).toBe(true);

    await first.stop('test');
    expect(existsSync(pidFile)).toBe(false);
    expect(events(home)).toEqual(['telegram_disabled', 'daemon_started', 'daemon_stopped']);
  });

  it('replaces a stale pid file', async () => {
    const home = createTempHome();
    const pidFile = join(home.root, 'run', 'antipod.pid');
    await (await bootDaemon({ env: home.env })).stop('test');
    writeFileSync(pidFile, '999999\n');
    const daemon = await bootDaemon({ env: home.env });
    expect(readFileSync(pidFile, 'utf8').trim()).toBe(String(process.pid));
    await daemon.stop('test');
  });

  it('applies an edited config on SIGHUP and logs config_reloaded; the scheduler reads the reloaded limits', async () => {
    const home = createTempHome({ owner: { telegram_user_id: 1 }, limits: { concurrency: 1 } });
    const daemon = await bootDaemon({ env: home.env, clock: fakeClock() });
    expect(daemon.config().limits.concurrency).toBe(1);
    const first = await daemon.coordinator.createTask({ project_id: (await daemon.coordinator.createProject('a')).id, kind: 'bootstrap' });
    const second = await daemon.coordinator.createTask({ project_id: (await daemon.coordinator.createProject('b')).id, kind: 'bootstrap' });
    await daemon.tick();
    expect(daemon.store.getTask(first.id)?.state).toBe('implementing');
    expect(daemon.store.getTask(second.id)).toMatchObject({ state: 'queued', waiting_reason: 'concurrency' });
    home.writeConfig({ owner: { telegram_user_id: 1 }, limits: { concurrency: 2 }, logging: { level: 'debug' } });
    expect(daemon.reload()).toBe(true);
    expect(daemon.config().limits.concurrency).toBe(2);
    expect(daemon.logger.level).toBe('debug');
    await daemon.tick();
    expect(daemon.store.getTask(second.id)?.state).toBe('implementing');
    await daemon.stop('test');
    expect(events(home)).toContain('config_reloaded');
  });

  it('a reloaded capability map reaches the host Runner: a host step refused before the reload runs after it', async () => {
    const home = createTempHome();
    const remote = createTempRemote();
    const sha = remote.commit({ 'antipod.yaml': 'name: training\nevidence_kinds: [screenshot]\nsteps:\n  build: { runner: host, capability: echoer, cmd: "true", timeout: 1m }\n' });
    const daemon = await bootDaemon({ env: home.env, clock: fakeClock() });
    try {
      const repo = new GitRepo({ dataDir: daemon.paths.data, secretsDir: daemon.paths.secrets });
      await repo.ensureClone(remote.dir, '.incoming-test');
      await repo.promote('.incoming-test', 'training');
      const project = await daemon.coordinator.createProject('training', remote.dir);
      const now = new Date().toISOString();
      const task = taskSchema.parse({
        id: ulid(), project_id: project.id, kind: 'feature', task_no: 1, state: 'implementing', current_stage_id: null, budget_used: 1, budget_limit: 5,
        review_round: 0, resume_state: null, stuck_reason: null, waiting_reason: null, undo_expires_at: null, config_sha: sha, created_at: now, updated_at: now,
      });
      daemon.store.insertTask(task);
      mkdirSync(join(daemon.paths.data, 'worktrees', 'training', '1'), { recursive: true });

      expect(await daemon.steps.run({ taskId: task.id, step: 'build' })).toEqual({ ok: false, refused: 'capability echoer is not configured on this host' });
      home.writeConfig({ owner: { telegram_user_id: 1 }, capabilities: { echoer: '/bin/echo' } });
      expect(daemon.reload()).toBe(true);
      expect(await daemon.steps.run({ taskId: task.id, step: 'build' })).toMatchObject({ ok: true, outcome: 'exited', exit_code: 0 });
    } finally {
      await daemon.stop('test');
    }
  });

  it('keeps the previous config on an invalid SIGHUP and logs config_reload_failed at error level', async () => {
    const home = createTempHome();
    const { signals, exit } = await startRunning(home);
    home.writeConfigText('owner: [\n');
    signals.emit('SIGHUP');
    home.writeConfig({ owner: { telegram_user_id: 1 }, limits: { concurrency: 9 } });
    signals.emit('SIGHUP');
    signals.emit('SIGTERM');
    expect(await exit).toBe(0);

    const failures = logOf(home).filter((line) => line['event'] === 'config_reload_failed');
    expect(failures).toHaveLength(2);
    expect(failures.every((line) => line['level'] === 50)).toBe(true);
    expect(String(failures[1]?.['error'])).toContain('limits.concurrency');
    expect(events(home).at(-1)).toBe('daemon_stopped');
  });

  it('a valid SIGHUP through the signal source reloads', async () => {
    const home = createTempHome();
    const { signals, exit } = await startRunning(home);
    signals.emit('SIGHUP');
    signals.emit('SIGINT');
    expect(await exit).toBe(0);
    expect(events(home)).toEqual(['telegram_disabled', 'daemon_started', 'config_reloaded', 'daemon_stopped']);
    expect(signals.listenerCount('SIGHUP')).toBe(0);
    expect(existsSync(join(home.root, 'data', 'antipod.db-wal'))).toBe(false);
  });

  describe('with Telegram (fake Api, AD-24)', () => {
    it('registers the ten commands in menu order once at boot', async () => {
      const home = createTempHome();
      const tg = fakeTelegram();
      const daemon = await bootDaemon({ env: home.env, telegramApi: tg.api });
      expect(daemon.messenger).toBeDefined();
      await daemon.stop('test');
      expect(tg.callsOf('setMyCommands')).toEqual([
        {
          commands: [
            { command: 'register', description: 'Bind this group to a repo' },
            { command: 'status', description: 'Tasks in this Project' },
            { command: 'peek', description: 'Latest progress of a Task' },
            { command: 'parked', description: 'Parking Lot findings' },
            { command: 'cost', description: 'Usage and cost' },
            { command: 'pause', description: 'Pause new work' },
            { command: 'resume', description: 'Resume work' },
            { command: 'cancel', description: 'Cancel a Task' },
            { command: 'evidence', description: "Resend a Task's Evidence" },
            { command: 'log', description: 'Stage history of a Task' },
          ],
        },
      ]);
      expect(events(home)).not.toContain('telegram_disabled');
    });

    it('a pending outbox row is sent exactly once by the next daemon and marked sent', async () => {
      const home = createTempHome();
      const offline = fakeTelegram();
      offline.fail('sendMessage', new Error('ENETDOWN'), 100);
      const first = await bootDaemon({ env: home.env, telegramApi: offline.api });
      first.messenger!.enqueue(CHAT_ID, [{ kind: 'notice', payload: { method: 'sendMessage', params: { text: 'hello' } } }], null);
      await first.messenger!.sender.idle();
      expect(first.store.outboxOfChat(CHAT_ID)).toMatchObject([{ status: 'pending', attempts: 1 }]);
      await first.stop('test');

      const online = fakeTelegram();
      const second = await bootDaemon({ env: home.env, telegramApi: online.api });
      // The row keeps its persisted backoff (1 s after the first attempt), then goes out.
      await vi.waitFor(() => expect(second.store.outboxOfChat(CHAT_ID)[0]?.status).toBe('sent'), { timeout: 5_000 });
      await second.stop('test');
      expect(online.callsOf('sendMessage')).toMatchObject([{ chat_id: CHAT_ID, text: 'hello' }]);

      const again = fakeTelegram();
      const third = await bootDaemon({ env: home.env, telegramApi: again.api });
      await third.messenger!.sender.idle();
      await third.stop('test');
      expect(again.callsOf('sendMessage')).toEqual([]);
    });

    it('delivers the usage-window wait notice into the bound chat, silently', async () => {
      const home = createTempHome();
      const tg = fakeTelegram();
      const resets_at = '2026-11-08T15:00:00.000Z';
      const windowReader = { read: async () => ({ five_hour: { utilization: 97, resets_at }, weekly: { utilization: 5, resets_at } }) };
      const daemon = await bootDaemon({ env: home.env, clock: fakeClock(), windowReader, telegramApi: tg.api, timeZone: 'UTC' });
      const project = await daemon.coordinator.createProject('p');
      daemon.store.bindProjectChat(project.id, CHAT_ID);
      await daemon.coordinator.createTask({ project_id: project.id, kind: 'bootstrap' });
      await daemon.tick();
      await daemon.coordinator.idle();
      await daemon.executor.drain();
      await vi.waitFor(() => expect(tg.callsOf('sendMessage')).toHaveLength(1));
      await daemon.stop('test');
      expect(tg.callsOf('sendMessage')[0]).toMatchObject({
        chat_id: CHAT_ID,
        text: '⏸ #1 waiting for usage window · resumes ~15:00',
        parse_mode: 'HTML',
        disable_notification: true,
      });
    });

    it('a notice for a Project without a chat is done and logged notice_unroutable', async () => {
      const home = createTempHome();
      const tg = fakeTelegram();
      const daemon = await bootDaemon({ env: home.env, clock: fakeClock(), telegramApi: tg.api });
      const project = await daemon.coordinator.createProject('p');
      const task = await daemon.coordinator.createTask({ project_id: project.id, kind: 'bootstrap' });
      await daemon.coordinator.notifyOnce(task.id, 'usage_window_wait', 'k', { resets_at: '2026-11-08T15:00:00.000Z' });
      await daemon.executor.drain();
      expect(daemon.store.effectsOfTask(task.id)).toMatchObject([{ kind: 'notify', status: 'done' }]);
      await daemon.stop('test');
      expect(tg.callsOf('sendMessage')).toEqual([]);
      expect(logOf(home).find((l) => l['event'] === 'notice_unroutable')).toMatchObject({ level: 40, project_id: project.id, task_id: task.id });
    });

    it('polls updates: an Owner message in a bound chat gets 👀 and the offset is saved', async () => {
      const home = createTempHome();
      const tg = fakeTelegram();
      const daemon = await bootDaemon({ env: home.env, telegramApi: tg.api });
      const project = await daemon.coordinator.createProject('p');
      daemon.store.bindProjectChat(project.id, CHAT_ID);
      tg.pushUpdates(textUpdate(41, 'add a rest timer', { messageId: 9 }), textUpdate(42, 'spam', { from: 777, messageId: 10 }));
      await vi.waitFor(() => expect(daemon.store.getSetting('telegram.last_update_id')).toBe('42'));
      // The Owner's text became a draft Task with its message on record for Intake (CAP-7); the stranger's did not.
      const [draft] = daemon.store.tasksInStates(['draft', 'cancelled']);
      expect(draft).toMatchObject({ project_id: project.id, kind: 'feature', task_no: null });
      expect(daemon.store.intakeMessagesOf(draft!.id)).toMatchObject([{ sender: 'owner', text: 'add a rest timer', message_id: 9 }]);
      await daemon.stop('test');
      expect(tg.callsOf('setMessageReaction')[0]).toEqual({ chat_id: CHAT_ID, message_id: 9, reaction: [{ type: 'emoji', emoji: '👀' }] });
      expect(tg.callsOf('setMessageReaction').every((call) => call['message_id'] === 9)).toBe(true);
    });

    it('wires the Owner controls: /pause pauses the Project, /cancel 1 → Cancel Task cancels #1 (spec 1-14)', async () => {
      const home = createTempHome();
      const tg = fakeTelegram();
      const daemon = await bootDaemon({ env: home.env, clock: fakeClock(), telegramApi: tg.api });
      const project = await daemon.coordinator.createProject('training');
      daemon.store.bindProjectChat(project.id, CHAT_ID);
      const task = await daemon.coordinator.createTask({ project_id: project.id, kind: 'bootstrap' });
      tg.pushUpdates(textUpdate(51, '/pause', { messageId: 11 }));
      await vi.waitFor(() => expect(tg.callsOf('sendMessage').map((call) => call['text'])).toContain('⏸ Training paused'));
      expect(daemon.store.getProject(project.id)?.paused_at).not.toBeNull();
      expect(daemon.store.getTask(task.id)?.state).toBe('paused');

      tg.pushUpdates(textUpdate(52, '/cancel 1', { messageId: 12 }));
      await vi.waitFor(() => expect(tg.callsOf('sendMessage').map((call) => call['text'])).toContain('Cancel #1? The Branch is kept.'));
      const confirmRow = daemon.store.outboxOfChat(CHAT_ID).find((row) => row.kind === 'cancel_confirm')!;
      await vi.waitFor(() => expect(daemon.store.outboxOfChat(CHAT_ID).find((row) => row.id === confirmRow.id)?.sent_message_id).toBeTypeOf('number'));
      const sent = daemon.store.outboxOfChat(CHAT_ID).find((row) => row.id === confirmRow.id)!;
      const markup = sent.payload.params['reply_markup'] as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
      const cancel = markup.inline_keyboard.flat().find((button) => button.text === 'Cancel Task')!;
      tg.pushUpdates(tapUpdate(53, cancel.callback_data, { messageId: sent.sent_message_id! }));
      await vi.waitFor(() => expect(daemon.store.getTask(task.id)?.state).toBe('cancelled'));
      await vi.waitFor(() => expect(tg.callsOf('editMessageText').map((call) => call['text'])).toContain('Cancelled'));
      expect(tg.callsOf('answerCallbackQuery').at(-1)).toMatchObject({ text: 'Cancelled.' });
      await daemon.stop('test');
    });

    it('wires the read-only commands: /status replies, /peek 1 reads the live Stage through the shared runner (spec 1-15)', async () => {
      const home = createTempHome();
      const fake = fakeClaudeDir(home.root);
      setFakeRuns(fake, [{ text: 'adding fillet\nmore detail', sleepMs: 20_000 }]);
      const tg = fakeTelegram();
      const env = { ...home.env, PATH: pathWithFakeClaude(), TMPDIR: tmpdir() };
      const daemon = await bootDaemon({ env, telegramApi: tg.api, stageKillGraceMs: 300 });
      const project = await daemon.coordinator.createProject('training');
      daemon.store.bindProjectChat(project.id, CHAT_ID);
      const draft = await daemon.coordinator.createTask({ project_id: project.id, kind: 'feature' });
      const now = new Date().toISOString();
      daemon.store.updateTask(draft.id, { state: 'queued', task_no: daemon.store.nextTaskNo(project.id), title: 'Hinge', updated_at: now });
      daemon.store.setBootstrapAccepted(project.id, now);
      mkdirSync(join(home.root, 'data', 'worktrees', 'training', '1'), { recursive: true });
      const date = Math.floor(Date.now() / 1000);

      tg.pushUpdates(textUpdate(61, '/status', { messageId: 21, date }));
      await vi.waitFor(() => expect(daemon.store.outboxOfChat(CHAT_ID).find((row) => row.kind === 'status_reply')?.status).toBe('sent'));
      expect(tg.callsOf('sendMessage').at(-1)).toMatchObject({ text: '<b>Queued</b>\n⏳ #1 Hinge · queued', reply_parameters: { message_id: 21 }, disable_notification: true });

      await daemon.tick();
      await vi.waitFor(() => expect(daemon.stages.running()).toHaveLength(1));
      // The fake has written its assistant text to the live stream.
      await vi.waitFor(() => expect(fakeCalls(fake)).toHaveLength(1));
      const stageId = daemon.stages.running()[0]!;
      await vi.waitFor(() => expect(readFileSync(join(home.root, 'data', 'stages', `${stageId}.jsonl`), 'utf8')).toContain('adding fillet'));
      // The running Stage's process group is recorded for boot recovery (AD-18): `<pid> <start>`.
      const pidFile = join(home.root, 'data', 'stages', stageId, 'pid');
      expect(readFileSync(pidFile, 'utf8')).toMatch(new RegExp(`^${fakeCalls(fake)[0]!.pid} \\d+\\n$`));
      tg.pushUpdates(textUpdate(62, '/peek 1', { messageId: 22, date }));
      await vi.waitFor(() => expect(daemon.store.outboxOfChat(CHAT_ID).find((row) => row.kind === 'peek_reply')?.status).toBe('sent'));
      expect(tg.callsOf('sendMessage').at(-1)).toMatchObject({ text: 'Implementer · adding fillet · lap 1/5 · 0 min', reply_parameters: { message_id: 22 } });
      await daemon.coordinator.applyEvent(draft.id, { type: 'cancel' });
      await vi.waitFor(() => expect(daemon.stages.running()).toEqual([]));
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(false));
      await daemon.stop('test');
    });

    it('wires back_online and retire_card to the messenger', async () => {
      const home = createTempHome();
      const tg = fakeTelegram();
      const daemon = await bootDaemon({ env: home.env, clock: fakeClock(), telegramApi: tg.api });
      const project = await daemon.coordinator.createProject('p');
      daemon.store.bindProjectChat(project.id, CHAT_ID);
      await daemon.coordinator.createTask({ project_id: project.id, kind: 'bootstrap' });
      await daemon.coordinator.backOnline(7_200_000);
      await daemon.executor.drain();
      await vi.waitFor(() => expect(tg.callsOf('sendMessage')).toHaveLength(1));
      expect(tg.callsOf('sendMessage')[0]).toMatchObject({ text: 'Back online · 1 Task resumed.', disable_notification: true });
      expect(daemon.executor.has('retire_card')).toBe(true);
      await daemon.stop('test');
    });
  });
});

describe('daemon: Telegram channel health (AD-10)', () => {
  it('passes telegram.conflict_down_after_ms and the alerter through: another poller goes down after 60 s, with one alert', async () => {
    const h = await bootFakeDaemon({ config: { telegram: { conflict_down_after_ms: 60_000 } } });
    try {
      const channel = () => parseChannelHealth(h.daemon.store.getSetting(CHANNEL_SETTING));
      const polls = () => h.tg.callsOf('getUpdates').length;
      const conflict = { error_code: 409, description: 'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running' };
      await vi.waitFor(() => expect(polls()).toBe(1));
      h.tg.fail('getUpdates', conflict, 3);
      // The hanging first poll succeeds; the next three are 409s, with real 1 s and 2 s backoffs between them.
      h.tg.pushUpdates();
      await vi.waitFor(() => expect(polls()).toBe(2));
      h.clock.advance(30_000);
      await vi.waitFor(() => expect(polls()).toBe(3), { timeout: 5_000 });
      expect(channel()).toMatchObject({ state: 'up' });
      h.clock.advance(30_000);
      // 60 s after the first 409: down on the configured threshold, well before the 300 s default.
      await vi.waitFor(() => expect(channel()).toMatchObject({ state: 'down', cause: 'other_poller' }), { timeout: 5_000 });
      expect(h.alerts).toEqual([{ title: "Antipode can't hear Telegram", body: expect.stringContaining('Another program is polling this bot since') }]);
    } finally {
      await stopDaemons();
    }
  }, 15_000);
});
