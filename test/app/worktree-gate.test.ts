import { describe, expect, it } from 'vitest';
import { WorktreeGate, type StoppingRun } from '../../src/app/worktree-gate.ts';
import type { EffectRow } from '../../src/core/domain/effects.ts';

/** A gate over Stages of `t1` told to stop, each finished by `exit(id)`. */
function setup() {
  const stopping = new Map<string, StoppingRun>();
  const exits = new Map<string, () => void>();
  const executor = { wakes: 0, settle: async () => {}, notify: () => void executor.wakes++ };
  const gate = new WorktreeGate({ runsOf: (taskId) => (taskId === 't1' ? [...stopping.values()] : []), executor });
  const stop = (id: string): void => {
    const done = new Promise<void>((resolve) => exits.set(id, () => (stopping.delete(id), resolve())));
    stopping.set(id, { stage_id: id, done });
  };
  const row = (taskId: string | null) => ({ task_id: taskId }) as EffectRow;
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  return { gate, executor, stop, exit: (id: string) => exits.get(id)!(), row, flush };
}

describe('WorktreeGate (retro R9, R10)', () => {
  it('holds a Task\'s work until every stopping Stage has exited, then wakes the executor once; other Tasks run', async () => {
    const h = setup();
    const guard = h.gate.guard();
    expect(await guard(h.row('t1'))).toBe('run');
    h.stop('old1');
    h.stop('old2');
    expect(await guard(h.row('t1'))).toBe('held');
    expect(await guard(h.row('t1'))).toBe('held');
    expect(await guard(h.row('t2'))).toBe('run');
    h.exit('old1');
    await h.flush();
    expect(h.executor.wakes).toBe(0);
    h.exit('old2');
    // Exited, but not woken yet: later work of the Task does not overtake the held one.
    expect(await guard(h.row('t1'))).toBe('held');
    await h.flush();
    expect(h.executor.wakes).toBe(1);
    expect(await guard(h.row('t1'))).toBe('run');
  });

  it('asks the next guard only for work it lets through', async () => {
    const h = setup();
    let asked = 0;
    const guard = h.gate.guard(async () => (asked++, 'held' as const));
    h.stop('old');
    expect(await guard(h.row('t1'))).toBe('held');
    expect(asked).toBe(0);
    h.exit('old');
    await h.flush();
    expect(await guard(h.row('t1'))).toBe('held');
    expect(asked).toBe(1);
  });

  it('wakes nothing after shutdown', async () => {
    const h = setup();
    h.stop('old');
    await h.gate.guard()(h.row('t1'));
    h.gate.stop();
    h.exit('old');
    await h.flush();
    expect(h.executor.wakes).toBe(0);
  });
});
