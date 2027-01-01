import { describe, expect, it, vi } from 'vitest';
import { RESULT_NOT_RECORDED } from '../../src/adapters/telegram/cards/failure.ts';
import { Integration, releaseLabel, type IntegrationOptions } from '../../src/app/integration.ts';
import { StageRuns, type StageRunsOptions } from '../../src/app/stage-runs.ts';

const runsOf = (coordinator: unknown) => new StageRuns({ coordinator: coordinator as StageRunsOptions['coordinator'] });

describe('releaseLabel (Owner decision 2026-12-03)', () => {
  it('is the first non-empty line, trimmed, clipped to 100 UTF-16 units', () => {
    expect(releaseLabel('x'.repeat(150))).toBe('x'.repeat(100));
    expect(releaseLabel('x'.repeat(150))).toHaveLength(100);
    // A surrogate pair split at the cut is dropped whole.
    const label = releaseLabel(`${'x'.repeat(99)}😀tail`);
    expect(label).toBe('x'.repeat(99));
    expect(releaseLabel('\r\n  \r\n  build 0.4.2  \r\nnext\r\n')).toBe('build 0.4.2');
    expect(releaseLabel('\n\nv1\n')).toBe('v1');
  });

  it('is undefined for no text, an empty file or whitespace only', () => {
    expect(releaseLabel(undefined)).toBeUndefined();
    expect(releaseLabel('')).toBeUndefined();
    expect(releaseLabel(' \n\t\r\n ')).toBeUndefined();
  });
});

describe('validatorHook (retro A2)', () => {
  const taskBase = { id: 't1', project_id: 'p1', task_no: 4, state: 'integrating', current_stage_id: 's1', slug: 'timer' };
  function hookWith(task: Record<string, unknown>, stageStatus: string) {
    const pushes: string[] = [];
    const store = {
      getTask: () => (task['gone'] === true ? undefined : task),
      getStage: (id: string) => ({ id, task_id: 't1', status: stageStatus }),
      getProject: () => ({ id: 'p1', name: 'p' }),
      contractOf: () => undefined,
      criteriaOf: () => [],
    };
    const repo = { fastForwardMain: async (_name: string, branch: string) => (pushes.push(branch), 'ok' as const) };
    const integration = new Integration({ store, repo, coordinator: {}, runs: runsOf({}), steps: {}, dataDir: '/nowhere' } as unknown as IntegrationOptions);
    return { hook: integration.validatorHook, pushes };
  }
  const input = (task: Record<string, unknown>) => ({ task, stage: { id: 's1', task_id: 't1' }, output: {}, usage: null }) as unknown as Parameters<Integration['validatorHook']>[0];

  it.each([
    ['paused since the output arrived', { ...taskBase, state: 'paused' }, 'running'],
    ['a newer Stage is current', { ...taskBase, current_stage_id: 's2' }, 'running'],
    ['the Stage was cancelled', taskBase, 'cancelled'],
    ['the Task row is gone', { ...taskBase, gone: true }, 'running'],
  ])('never pushes main when %s', async (_name, current, status) => {
    const { hook, pushes } = hookWith(current, status);
    expect(await hook(input(taskBase))).toBeUndefined();
    expect(pushes).toEqual([]);
  });

  it('pushes main and answers merged for its current, live Stage', async () => {
    const { hook, pushes } = hookWith(taskBase, 'running');
    expect(await hook(input(taskBase))).toEqual({ type: 'merged', stage_id: 's1', usage: null });
    expect(pushes).toHaveLength(1);
  });
});

describe('an outcome that cannot be written (retro A7)', () => {
  function broken(task: Record<string, unknown>) {
    const notices: unknown[][] = [];
    const events: string[] = [];
    /** The Task's `stage_events` rows. */
    const rows: Array<{ id: string }> = [];
    const store = {
      getTask: () => task,
      getStage: () => ({ id: 's1', task_id: 't1', status: 'starting' }),
      getProject: () => ({ id: 'p1', name: 'p' }),
      stageEventsOfTask: () => rows,
    };
    const coordinator = {
      applyEvent: async (_id: string, event: { type: string }) => {
        events.push(event.type);
        throw new Error('database is locked');
      },
      notifyOnce: async (...args: unknown[]) => notices.push(args) > 0,
    };
    const repo = { fetch: async () => Promise.reject(new Error('offline')) };
    const steps = { run: async () => Promise.reject(new Error('EACCES')) };
    const integration = new Integration({ store, repo, coordinator, runs: runsOf(coordinator), steps, dataDir: '/nowhere' } as unknown as IntegrationOptions);
    return { integration, notices, events, rows };
  }
  const stalled = (id: string) => ['t1', 'failure', `stalled:${id}`, { what: RESULT_NOT_RECORDED, reason: 'database is locked' }];

  it('the integrating Stage gets one stalled notice', async () => {
    const h = broken({ id: 't1', project_id: 'p1', task_no: 4, state: 'integrating', current_stage_id: 's1', slug: 'timer' });
    await h.integration.integrate({ kind: 'integrate', stage_id: 's1', task_id: 't1', attempt: 1 });
    await vi.waitFor(() => expect(h.integration.running()).toEqual([]));
    expect(h.events).toEqual(['stage_failed', 'stage_failed']);
    expect(h.notices).toEqual([stalled('s1')]);
  });

  it('a release left in merged gets one, keyed by the Task\'s newest event, so a stall after a Retry release gets its own', async () => {
    const h = broken({ id: 't1', project_id: 'p1', task_no: 4, state: 'merged', current_stage_id: null, slug: 'timer', config_sha: null });
    const release = async () => {
      await h.integration.release({ kind: 'run_release', task_id: 't1' });
      await h.integration.releasesSettled();
    };
    h.rows.push({ id: 'e1' });
    await release();
    expect(h.events).toEqual(['release_failed']);
    expect(h.notices).toEqual([stalled('e1')]);
    h.rows.push({ id: 'e2' });
    await release();
    expect(h.notices).toEqual([stalled('e1'), stalled('e2')]);
  });
});

describe('a release at shutdown (AD-18)', () => {
  it('never starts when shutdown began while its Recipe was read; the Task stays merged for boot', async () => {
    const task = { id: 't1', project_id: 'p1', task_no: 4, state: 'merged', current_stage_id: null, slug: 'timer', config_sha: 'c0ffee' };
    const store = { getTask: () => task, getProject: () => ({ id: 'p1', name: 'p' }), stageEventsOfTask: () => [] };
    const calls: string[] = [];
    const coordinator = { applyEvent: async (_id: string, event: { type: string }) => calls.push(event.type) };
    const steps = { run: async () => (calls.push('step'), { ok: false, refused: 'x' }) };
    let answer!: (text: undefined) => void;
    const repo = { readFile: () => new Promise((resolve) => (answer = resolve)) };
    const runs = runsOf(coordinator);
    const integration = new Integration({ store, repo, coordinator, runs, steps, dataDir: '/nowhere' } as unknown as IntegrationOptions);
    const release = integration.release({ kind: 'run_release', task_id: 't1' });
    await runs.stop();
    answer(undefined);
    await release;
    await integration.releasesSettled();
    expect(calls).toEqual([]);
  });
});

describe('the Validator launch (retro R8)', () => {
  it('goes through the Coordinator, so the usage-window gate sees it, only after the test step', async () => {
    const order: string[] = [];
    const task = { id: 't1', project_id: 'p1', task_no: 4, state: 'integrating', current_stage_id: 's1', slug: 'timer', config_sha: null };
    const store = { getTask: () => task, getStage: () => ({ id: 's1', task_id: 't1', status: 'starting' }), getProject: () => ({ id: 'p1', name: 'p' }) };
    const coordinator = { applyEvent: async (_id: string, event: { type: string }) => order.push(event.type), launchCurrentStage: async (taskId: string, stageId: string) => order.push(`launch ${taskId} ${stageId}`) > 0 };
    const repo = { fetch: async () => {}, isAncestor: async (_name: string, ancestor: string) => !ancestor.startsWith('refs/heads/') };
    const steps = { run: async () => (order.push('test'), { ok: true, outcome: 'exited', exit_code: 0 }) };
    const integration = new Integration({ store, repo, coordinator, runs: runsOf(coordinator), steps, dataDir: '/nowhere' } as unknown as IntegrationOptions);
    await integration.integrate({ kind: 'integrate', stage_id: 's1', task_id: 't1', attempt: 1 });
    await vi.waitFor(() => expect(integration.running()).toEqual([]));
    expect(order).toEqual(['test', 'launch t1 s1']);
  });
});
