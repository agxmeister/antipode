import { afterEach, describe, expect, it } from 'vitest';
import { Coordinator, type CoordinatorPolicy } from '../../../src/core/coordinator/coordinator.ts';
import { writeDraft } from '../../../src/core/coordinator/drafts.ts';
import { EffectExecutor } from '../../../src/core/coordinator/effects.ts';
import { usageHold } from '../../../src/core/coordinator/scheduler.ts';
import { estimateWindows, FIVE_HOUR_MS, UsageMeter, WEEK_MS, windowShare } from '../../../src/core/coordinator/usage.ts';
import type { StageUsage } from '../../../src/core/domain/stage.ts';
import type { CostSample, UsageSample } from '../../../src/core/domain/usage.ts';
import type { Log } from '../../../src/core/ports/log.ts';
import type { UsageReading } from '../../../src/core/ports/window-reader.ts';
import { fakeClock } from '../../helpers/clock.ts';
import { openTestStore, type TestStore } from '../../helpers/store.ts';

const POLICY: CoordinatorPolicy = {
  limits: { iteration_budget: 5, undo_accept_ms: 10_000, undo_discard_ms: 60_000 },
  roles: { implementer: { retries: 2 }, validator: { retries: 2 }, triage: { retries: 2 }, 'evidence-producer': { retries: 2 } },
};
const MIN = 60_000;
const RESETS = '2026-11-08T14:00:00.000Z';
const WEEKLY_RESETS = '2026-11-12T00:00:00.000Z';

function reading(fiveHour: number, weekly = 10, resetsAt = RESETS): UsageReading {
  return { five_hour: { utilization: fiveHour, resets_at: resetsAt }, weekly: { utilization: weekly, resets_at: WEEKLY_RESETS } };
}

/** 12k counted tokens: input + output + cache creation; the cache reads are not counted. */
const USAGE: StageUsage = { input_tokens: 10_000, output_tokens: 1_500, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 500, cost_usd: 0.42, duration_ms: 6 * MIN };

let open: TestStore[] = [];
afterEach(() => {
  for (const s of open) s.close();
  open = [];
});

async function setup() {
  const ts = openTestStore();
  open.push(ts);
  const clock = fakeClock();
  const coordinator = new Coordinator({ store: ts.store, clock, policy: () => POLICY });
  const project = await coordinator.createProject('training');
  const draft = await coordinator.createTask({ project_id: project.id, kind: 'feature' });
  writeDraft(ts.store, draft.id, { goal: 'a goal', criteria: [{ text: 'it shows', required_evidence: 'screenshot' }], questions: [] }, ['screenshot'], clock.now().toISOString());
  await coordinator.applyEvent(draft.id, { type: 'draft_ready' });
  await coordinator.applyEvent(draft.id, { type: 'approved', config_sha: null, evidence_kinds: ['screenshot'] });
  await coordinator.applyEvent(draft.id, { type: 'scheduler_start' });
  const readings: Array<UsageReading | null> = [];
  let reads = 0;
  const lines: Array<Record<string, unknown>> = [];
  const write = (fields: Record<string, unknown>): void => {
    lines.push(fields);
  };
  const log: Log = { debug: write, info: write, warn: write, error: write };
  const meter = new UsageMeter({
    store: ts.store,
    clock,
    log,
    reader: {
      read: async () => {
        reads++;
        return readings.length > 1 ? readings.shift()! : (readings[0] ?? null);
      },
    },
  });
  const task = () => ts.store.getTask(draft.id)!;
  return { ...ts, clock, coordinator, project, task, meter, readings, lines, reads: () => reads };
}

describe('UsageMeter (AD-12, spec 1-16)', () => {
  it('Reading: the reader answers, the reading is returned and stored as a `reading` row', async () => {
    const c = await setup();
    c.readings.push(reading(42, 10));
    expect(await c.meter.read()).toEqual(reading(42, 10));
    expect(c.store.latestUsageSample()).toMatchObject({
      five_hour_utilization: 42,
      five_hour_resets_at: RESETS,
      weekly_utilization: 10,
      weekly_resets_at: WEEKLY_RESETS,
      source: 'reading',
      taken_at: c.clock.now().toISOString(),
    });
  });

  it('Token gone: the reader has no reading, the estimator is used, `usage_window_unreadable` is logged once, no notice', async () => {
    const c = await setup();
    const effects = c.store.effectsOfTask(c.task().id).length;
    expect(await c.meter.read()).toBeNull();
    expect(await c.meter.read()).toBeNull();
    expect(c.lines.filter((line) => line['event'] === 'usage_window_unreadable')).toHaveLength(1);
    expect(c.store.latestUsageSample()).toBeUndefined();
    expect(c.store.effectsOfTask(c.task().id)).toHaveLength(effects);
    // A reader that throws is the same as none.
    const throwing = new UsageMeter({ store: c.store, clock: c.clock, reader: { read: async () => Promise.reject(new Error('boom')) } });
    expect(await throwing.read()).toBeNull();
  });

  it('Token gone re-arms: null, reading, null logs `usage_window_unreadable` twice', async () => {
    const c = await setup();
    c.readings.push(null, reading(42), null);
    await c.meter.read();
    await c.meter.read();
    await c.meter.read();
    expect(c.lines.filter((line) => line['event'] === 'usage_window_unreadable')).toHaveLength(2);
  });

  it('Stage cost: a result event with usage queues one record_cost_sample; the sample has 12k tokens, 6 min and share 3', async () => {
    const c = await setup();
    c.readings.push(reading(40, 10));
    await c.meter.read();
    const stageId = c.task().current_stage_id!;
    c.clock.advance(MIN);
    await c.coordinator.applyEvent(c.task().id, { type: 'stage_started', stage_id: stageId });
    c.clock.advance(6 * MIN);
    await c.coordinator.applyEvent(c.task().id, { type: 'implementer_done', stage_id: stageId, usage: USAGE });
    const queued = c.store.effectsOfTask(c.task().id).filter((row) => row.kind === 'record_cost_sample');
    expect(queued).toMatchObject([{ status: 'pending', effect: { kind: 'record_cost_sample', stage_id: stageId } }]);

    c.readings.splice(0, c.readings.length, reading(43, 11));
    const executor = new EffectExecutor(c.store, c.clock);
    executor.register('record_cost_sample', (effect) => c.meter.recordStage(effect.stage_id));
    for (const kind of ['start_stage', 'run_test_step', 'commit_contract', 'prepare_branch'] as const) executor.register(kind, () => {});
    await executor.drain();
    expect(c.store.getEffect(queued[0]!.effect_id)?.status).toBe('done');
    expect(c.store.costSamplesOfTask(c.task().id)).toEqual([
      {
        stage_id: stageId,
        task_id: c.task().id,
        project_id: c.project.id,
        role: 'implementer',
        input_tokens: 10_000,
        output_tokens: 1_500,
        cache_read_input_tokens: 90_000,
        cache_creation_input_tokens: 500,
        cost_usd: 0.42,
        duration_ms: 6 * MIN,
        share: 3,
        weekly_share: 1,
        created_at: c.clock.now().toISOString(),
      },
    ]);

    // A repeat run of the effect writes no second sample and takes no second reading.
    const reads = c.reads();
    await c.meter.recordStage(stageId);
    expect(c.store.costSamplesOfTask(c.task().id)).toHaveLength(1);
    expect(c.reads()).toBe(reads);
  });

  it('Reset between: the window reset during the Stage, so the share is null', async () => {
    const c = await setup();
    c.readings.push(reading(80, 10, '2026-11-08T14:00:00.000Z'));
    await c.meter.read();
    const stageId = c.task().current_stage_id!;
    await c.coordinator.applyEvent(c.task().id, { type: 'stage_started', stage_id: stageId });
    await c.coordinator.applyEvent(c.task().id, { type: 'implementer_done', stage_id: stageId, usage: USAGE });
    c.readings.splice(0, c.readings.length, reading(3, 11, '2026-11-08T19:00:00.000Z'));
    await c.meter.recordStage(stageId);
    expect(c.store.costSampleOfStage(stageId)).toMatchObject({ share: null, weekly_share: 1 });
  });

  it('windowShare: null when either side is an estimate or missing', () => {
    const row = (source: UsageSample['source'], used: number): UsageSample => ({
      id: `u-${source}-${used}`,
      five_hour_utilization: used,
      five_hour_resets_at: RESETS,
      weekly_utilization: 1,
      weekly_resets_at: WEEKLY_RESETS,
      source,
      taken_at: '2026-11-08T12:00:00.000Z',
    });
    expect(windowShare(row('reading', 40), row('reading', 43), 'five_hour')).toBe(3);
    expect(windowShare(row('estimate', 40), row('reading', 43), 'five_hour')).toBeNull();
    expect(windowShare(row('reading', 40), row('estimate', 43), 'five_hour')).toBeNull();
    expect(windowShare(undefined, row('reading', 43), 'five_hour')).toBeNull();
    expect(windowShare(row('reading', 40), undefined, 'five_hour')).toBeNull();
    const later = { ...row('reading', 43), five_hour_resets_at: '2026-11-08T14:00:01.000Z' };
    expect(windowShare(row('reading', 40), later, 'five_hour')).toBeNull();
    expect(windowShare(row('reading', 40), { ...row('reading', 43), five_hour_resets_at: RESETS }, 'five_hour')).toBe(3);
  });

  it('a reading taken mid-Stage is not the before side: 40 before the start, 42 mid-Stage, 43 after → share 3', async () => {
    const c = await setup();
    c.readings.push(reading(40));
    await c.meter.read();
    const stageId = c.task().current_stage_id!;
    c.clock.advance(MIN);
    await c.coordinator.applyEvent(c.task().id, { type: 'stage_started', stage_id: stageId });
    c.clock.advance(3 * MIN);
    c.readings.splice(0, c.readings.length, reading(42));
    await c.meter.read();
    c.clock.advance(3 * MIN);
    await c.coordinator.applyEvent(c.task().id, { type: 'implementer_done', stage_id: stageId, usage: USAGE });
    c.readings.splice(0, c.readings.length, reading(43));
    await c.meter.recordStage(stageId);
    expect(c.store.costSampleOfStage(stageId)).toMatchObject({ share: 3 });
  });

  it('created_at is the Stage end, not the time the effect ran', async () => {
    const c = await setup();
    const stageId = c.task().current_stage_id!;
    await c.coordinator.applyEvent(c.task().id, { type: 'stage_started', stage_id: stageId });
    c.clock.advance(MIN);
    await c.coordinator.applyEvent(c.task().id, { type: 'implementer_done', stage_id: stageId, usage: USAGE });
    const ended = c.store.getStage(stageId)!.ended_at;
    c.clock.advance(2 * 60 * MIN);
    await c.meter.recordStage(stageId);
    expect(ended).not.toBeNull();
    expect(c.store.costSampleOfStage(stageId)!.created_at).toBe(ended);
  });

  it('crash resume: a sample left with null shares gets them on a repeat run, with no second sample', async () => {
    const c = await setup();
    c.readings.push(reading(40));
    await c.meter.read();
    const stageId = c.task().current_stage_id!;
    c.clock.advance(MIN);
    await c.coordinator.applyEvent(c.task().id, { type: 'stage_started', stage_id: stageId });
    c.clock.advance(MIN);
    await c.coordinator.applyEvent(c.task().id, { type: 'implementer_done', stage_id: stageId, usage: USAGE });
    // The first run inserted the sample and died before its shares were written.
    const crashing = new UsageMeter({ store: c.store, clock: c.clock, reader: { read: async () => reading(43) } });
    const insert = c.store.setCostSampleShares.bind(c.store);
    c.store.setCostSampleShares = () => {
      throw new Error('crash');
    };
    await expect(crashing.recordStage(stageId)).rejects.toThrow('crash');
    c.store.setCostSampleShares = insert;
    expect(c.store.costSampleOfStage(stageId)).toMatchObject({ share: null, weekly_share: null });
    c.readings.splice(0, c.readings.length, reading(43, 11));
    await c.meter.recordStage(stageId);
    expect(c.store.costSamplesOfTask(c.task().id)).toHaveLength(1);
    expect(c.store.costSampleOfStage(stageId)).toMatchObject({ share: 3, weekly_share: 1 });
  });

  it('no reading before the Stage leaves the share null; wall time stands in for duration_ms', async () => {
    const c = await setup();
    const stageId = c.task().current_stage_id!;
    await c.coordinator.applyEvent(c.task().id, { type: 'stage_started', stage_id: stageId });
    c.clock.advance(90_000);
    await c.coordinator.applyEvent(c.task().id, { type: 'implementer_done', stage_id: stageId, usage: { ...USAGE, duration_ms: null } });
    c.readings.push(reading(43));
    await c.meter.recordStage(stageId);
    expect(c.store.costSampleOfStage(stageId)).toMatchObject({ share: null, weekly_share: null, duration_ms: 90_000 });
  });

  it('a stale result event queues no cost sample, an event without usage neither', async () => {
    const c = await setup();
    const stageId = c.task().current_stage_id!;
    await c.coordinator.applyEvent(c.task().id, { type: 'stage_started', stage_id: stageId });
    await c.coordinator.applyEvent(c.task().id, { type: 'implementer_done', stage_id: 'old-stage', usage: USAGE });
    await c.coordinator.applyEvent(c.task().id, { type: 'stage_failed', stage_id: stageId, reason: 'exit', usage: null });
    expect(c.store.effectsOfTask(c.task().id).filter((row) => row.kind === 'record_cost_sample')).toEqual([]);
  });

  it('No share: estimator only (no reading ever), the sample shows no share', async () => {
    const c = await setup();
    const stageId = c.task().current_stage_id!;
    await c.coordinator.applyEvent(c.task().id, { type: 'stage_started', stage_id: stageId });
    await c.coordinator.applyEvent(c.task().id, { type: 'implementer_done', stage_id: stageId, usage: USAGE });
    await c.meter.recordStage(stageId);
    expect(c.store.costSampleOfStage(stageId)).toMatchObject({ share: null, weekly_share: null });
    expect(c.store.latestUsageSample()).toBeUndefined();
  });
});

function sample(createdAt: number, tokens: number, share: number | null, weeklyShare: number | null = share): CostSample {
  return {
    stage_id: `s-${createdAt}-${tokens}`,
    task_id: 't',
    project_id: 'p',
    role: 'implementer',
    input_tokens: tokens,
    output_tokens: 0,
    cache_read_input_tokens: 1_000_000,
    cache_creation_input_tokens: 0,
    cost_usd: null,
    duration_ms: MIN,
    share,
    weekly_share: weeklyShare,
    created_at: new Date(createdAt).toISOString(),
  };
}

describe('the calibrated estimator (Owner decision 2026-12-15)', () => {
  const now = new Date('2026-11-08T12:00:00.000Z');
  const t = now.getTime();

  it('No calibration: no sample with a known share, no estimate, and the gate stays open', () => {
    const samples = [sample(t - MIN, 50_000, null)];
    expect(estimateWindows(samples, now)).toBeNull();
    expect(usageHold(estimateWindows(samples, now), 85, now)).toBeNull();
    expect(estimateWindows([], now)).toBeNull();
  });

  it('Hold via estimate: ratio from the known shares × tokens of the trailing window, resetting at the oldest such sample + 5 h', () => {
    // 10k tokens took 4%: 0.0004 % per token. In the last 5 h: 100k + 120k tokens → 88%.
    const samples = [sample(t - 6 * 60 * MIN, 10_000, 4, 1), sample(t - 4 * 60 * MIN, 100_000, null, null), sample(t - 60 * MIN, 120_000, null, null)];
    const estimate = estimateWindows(samples, now)!;
    expect(estimate.five_hour.utilization).toBeCloseTo(88);
    expect(estimate.five_hour.resets_at).toBe(new Date(t - 4 * 60 * MIN + FIVE_HOUR_MS).toISOString());
    // Weekly: 1% per 10k tokens over all three samples (230k) → 23%, resetting 7 d after the oldest.
    expect(estimate.weekly.utilization).toBeCloseTo(23);
    expect(estimate.weekly.resets_at).toBe(new Date(t - 6 * 60 * MIN + WEEK_MS).toISOString());
    expect(usageHold(estimate, 85, now)).toEqual({ resets_at: estimate.five_hour.resets_at });
  });

  it('a window with no sample in it resets a full window from now; the cache reads never count', () => {
    const estimate = estimateWindows([sample(t - 8 * 24 * 60 * MIN, 10_000, 5, 2)], now)!;
    expect(estimate.five_hour).toEqual({ utilization: 0, resets_at: new Date(t + FIVE_HOUR_MS).toISOString() });
    expect(estimate.weekly).toEqual({ utilization: 0, resets_at: new Date(t + WEEK_MS).toISOString() });
  });

  it('the meter stores the estimate as an `estimate` row when the reader has none', async () => {
    const c = await setup();
    const stageId = c.task().current_stage_id!;
    await c.coordinator.applyEvent(c.task().id, { type: 'stage_started', stage_id: stageId });
    await c.coordinator.applyEvent(c.task().id, { type: 'implementer_done', stage_id: stageId, usage: USAGE });
    await c.meter.recordStage(stageId);
    c.store.setCostSampleShares(stageId, 6, 2);
    const estimate = await c.meter.read();
    expect(estimate?.five_hour.utilization).toBeCloseTo(6);
    expect(c.store.latestUsageSample()).toMatchObject({ source: 'estimate', five_hour_utilization: estimate!.five_hour.utilization });
  });
});
