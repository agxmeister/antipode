import { describe, expect, it } from 'vitest';
import { Integration, releaseLabel, type IntegrationOptions } from '../../src/app/integration.ts';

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
    const integration = new Integration({ store, repo, coordinator: {}, steps: {}, stages: {}, dataDir: '/nowhere' } as unknown as IntegrationOptions);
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
