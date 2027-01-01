import { describe, expect, it } from 'vitest';
import { StageRuns, type StageRun } from '../../src/app/stage-runs.ts';
import { AntipodError } from '../../src/core/domain/errors.ts';
import type { Event } from '../../src/core/domain/events.ts';

function setup() {
  const events: Event[] = [];
  const notices: unknown[][] = [];
  const lines: Array<Record<string, unknown>> = [];
  const push = (line: unknown) => void lines.push(line as Record<string, unknown>);
  const runs = new StageRuns({
    coordinator: {
      applyEvent: async (_taskId, event) => (events.push(event), { applied: true, state: 'testing', effects: 0 }),
      notifyOnce: async (...args) => notices.push(args) > 0,
      notifyProjectOnce: async (...args) => notices.push(args) > 0,
    },
    log: { debug: push, info: push, warn: push, error: push } as never,
  });
  /** A run that ends once it is told to stop, and then only after `exit`. */
  const hang = (stageId: string, taskId: string, exit: Promise<void> = Promise.resolve()) => {
    const run: StageRun<void> = {
      owner: 'stage', task_id: taskId, stage_id: stageId, fields: {},
      work: (signal) => new Promise((resolve) => signal.addEventListener('abort', () => void exit.then(resolve))),
      apply: async () => events.push({ type: 'test_passed', stage_id: stageId }),
    };
    return runs.start(run);
  };
  return { runs, events, notices, lines, hang };
}

describe('StageRuns (retro A8)', () => {
  it('cancel stops only its Stage, which is stopping until its work ends and applies nothing', async () => {
    const h = setup();
    let exit!: () => void;
    const one = h.hang('s1', 't1', new Promise((resolve) => (exit = resolve)));
    const two = h.hang('s2', 't2');
    h.runs.cancel({ kind: 'cancel_stage', stage_id: 's1', task_id: 't1', reason: 'pause' });
    expect(h.runs.stopping('t1').map((run) => run.stage_id)).toEqual(['s1']);
    expect(h.runs.stopping('t2')).toEqual([]);
    exit();
    await one;
    expect(h.runs.stopping('t1')).toEqual([]);
    expect(h.runs.running()).toEqual(['s2']);
    await h.runs.stop();
    await two;
    expect(h.runs.running()).toEqual([]);
    expect(h.runs.stopped).toBe(true);
    expect(h.events).toEqual([]);
  });

  it('an error of the work is stage_failed launch, logged with its error_code', async () => {
    const h = setup();
    await h.runs.start({ owner: 'test_step', task_id: 't1', stage_id: 's1', fields: {}, work: async () => Promise.reject(new AntipodError('repo_error', 'no remote')), apply: async () => {} });
    expect(h.events).toEqual([{ type: 'stage_failed', stage_id: 's1', reason: 'launch', detail: 'no remote' }]);
    expect(h.lines).toContainEqual(expect.objectContaining({ event: 'test_step_result_failed', error: 'no remote', error_code: 'repo_error' }));
    expect(h.notices).toEqual([]);
  });

  it('an outcome that cannot be written goes straight to the stalled notice when the run says so', async () => {
    const h = setup();
    await h.runs.start({ owner: 'stage', task_id: 't1', stage_id: 's1', fields: {}, work: async () => 'done', apply: async () => Promise.reject(new Error('database is locked')), unwritten: 'stall' });
    expect(h.events).toEqual([]);
    expect(h.notices).toMatchObject([['t1', 'failure', 'stalled:s1', { reason: 'database is locked' }]]);
  });

  it('a release is no Stage: it is never listed as one, and fails with its own event', async () => {
    const h = setup();
    const done = h.runs.start({ owner: 'release', task_id: 't1', stage_id: null, stall_id: 'e1', failure: () => ({ type: 'release_failed', reason: 'x' }), fields: {}, work: async () => Promise.reject(new Error('x')), apply: async () => {} });
    expect(h.runs.releasing('t1')).toBe(true);
    expect(h.runs.running()).toEqual([]);
    await done;
    expect(h.runs.releasing('t1')).toBe(false);
    expect(h.events).toEqual([{ type: 'release_failed', reason: 'x' }]);
  });

  it('stop aborts a release and waits for it; it applies nothing', async () => {
    const h = setup();
    let ended = false;
    void h.runs.start({
      owner: 'release', task_id: 't1', stage_id: null, stall_id: 'e1', failure: () => ({ type: 'release_failed', reason: 'x' }), fields: {},
      work: (signal) => new Promise<void>((resolve) => signal.addEventListener('abort', () => setImmediate(() => ((ended = true), resolve())))),
      apply: async () => h.events.push({ type: 'no_release_step' }),
    });
    await h.runs.stop();
    expect(ended).toBe(true);
    expect(h.runs.releasing('t1')).toBe(false);
    expect(h.events).toEqual([]);
    expect(h.notices).toEqual([]);
  });

  it('after stop, start runs nothing', async () => {
    const h = setup();
    await h.runs.stop();
    let worked = false;
    await h.runs.start({ owner: 'stage', task_id: 't1', stage_id: 's1', fields: {}, work: async () => void (worked = true), apply: async () => h.events.push({ type: 'test_passed', stage_id: 's1' }) });
    expect(worked).toBe(false);
    expect(h.runs.running()).toEqual([]);
    expect(h.events).toEqual([]);
    expect(h.lines).toContainEqual(expect.objectContaining({ event: 'run_skipped', owner: 'stage', status: 'shutdown' }));
  });

  it('a run told to stop reports no error, of its work or of its outcome', async () => {
    const h = setup();
    const cancel = (stageId: string) => h.runs.cancel({ kind: 'cancel_stage', stage_id: stageId, task_id: 't1', reason: 'pause' });
    const work = h.runs.start({
      owner: 'test_step', task_id: 't1', stage_id: 's1', fields: {},
      work: (signal) => new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
      apply: async () => {},
    });
    cancel('s1');
    await work;

    let fail!: (error: Error) => void;
    let applying!: () => void;
    const pending = new Promise<void>((resolve) => (applying = resolve));
    const outcome = h.runs.start({
      owner: 'stage', task_id: 't1', stage_id: 's2', fields: {}, unwritten: 'stall',
      work: async () => 'done',
      apply: () => new Promise((_resolve, reject) => ((fail = reject), applying())),
    });
    await pending;
    cancel('s2');
    fail(new Error('database is locked'));
    await outcome;
    expect(h.events).toEqual([]);
    expect(h.notices).toEqual([]);
  });

  it('two runs of one Stage, an integration and its Validator, are both listed and both cancelled', async () => {
    const h = setup();
    const runs = [h.hang('s1', 't1'), h.hang('s1', 't1')];
    h.runs.cancel({ kind: 'cancel_stage', stage_id: 's1', task_id: 't1', reason: 'pause' });
    expect(h.runs.stopping('t1').map((run) => run.stage_id)).toEqual(['s1', 's1']);
    await Promise.all(runs);
    expect(h.runs.running()).toEqual([]);
    expect(h.events).toEqual([]);
  });

  it('by default an outcome that cannot be written is stage_failed launch', async () => {
    const h = setup();
    await h.runs.start({ owner: 'test_step', task_id: 't1', stage_id: 's1', fields: {}, work: async () => 'done', apply: async () => Promise.reject(new Error('database is locked')) });
    expect(h.events).toEqual([{ type: 'stage_failed', stage_id: 's1', reason: 'launch', detail: 'database is locked' }]);
    expect(h.notices).toEqual([]);
  });
});
