import { ulid } from '../domain/ids.ts';
import type { StageEventRow } from '../domain/events.ts';
import { stageUsageSchema, type StageUsage } from '../domain/stage.ts';
import { countedTokens, type CostSample, type UsageSample, type UsageSource } from '../domain/usage.ts';
import type { Clock } from '../ports/clock.ts';
import { silentLog, type Log } from '../ports/log.ts';
import type { Store } from '../ports/store.ts';
import { usageReadingSchema, type UsageReading, type WindowReader } from '../ports/window-reader.ts';

export const FIVE_HOUR_MS = 5 * 60 * 60 * 1000;
export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export interface UsageMeterOptions {
  store: Store;
  /** The real reading (`anthropic-usage`); `null` falls back to the estimator. */
  reader: WindowReader;
  clock: Clock;
  log?: Log;
  newId?: () => string;
}

type WindowKey = 'five_hour' | 'weekly';
const SHARE_OF: Readonly<Record<WindowKey, 'share' | 'weekly_share'>> = { five_hour: 'share', weekly: 'weekly_share' };

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function utilizationOf(sample: UsageSample, window: WindowKey): { utilization: number; resets_at: string } {
  return window === 'five_hour'
    ? { utilization: sample.five_hour_utilization, resets_at: sample.five_hour_resets_at }
    : { utilization: sample.weekly_utilization, resets_at: sample.weekly_resets_at };
}

/**
 * The share of a window a Stage took (AD-12): utilization after it minus the latest reading at or before
 * its start. Null when either side is missing or an estimate, or `resets_at` differs (a reset in between).
 */
export function windowShare(before: UsageSample | undefined, after: UsageSample | undefined, window: WindowKey): number | null {
  if (before === undefined || after === undefined || before.source !== 'reading' || after.source !== 'reading') return null;
  const a = utilizationOf(before, window);
  const b = utilizationOf(after, window);
  if (Date.parse(a.resets_at) !== Date.parse(b.resets_at)) return null;
  return b.utilization - a.utilization;
}

/** The newest `usage` an applied event of the Stage carried; undefined when none did. */
export function usageOfStage(events: readonly StageEventRow[], stageId: string): StageUsage | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const row = events[i]!;
    if (row.stage_id !== stageId || row.status !== 'applied') continue;
    let payload: unknown;
    try {
      payload = JSON.parse(row.payload);
    } catch {
      continue;
    }
    const usage = (payload as { usage?: unknown }).usage;
    if (usage === undefined || usage === null) continue;
    const parsed = stageUsageSchema.safeParse(usage);
    if (parsed.success) return parsed.data;
  }
  return undefined;
}

/**
 * The calibrated estimate of both windows (Owner decision 2026-12-15): per window, ratio = Σ known shares ÷
 * Σ tokens of those samples; estimate = tokens of the samples in the trailing window × ratio, resetting at
 * the oldest such sample + the window (now + the window when there is none). Null when a window has no
 * sample with a known share: no estimate, the gate stays open.
 */
export function estimateWindows(samples: readonly CostSample[], now: Date): UsageReading | null {
  const windows: Array<[WindowKey, number]> = [
    ['five_hour', FIVE_HOUR_MS],
    ['weekly', WEEK_MS],
  ];
  const result: Partial<Record<WindowKey, { utilization: number; resets_at: string }>> = {};
  for (const [window, span] of windows) {
    const field = SHARE_OF[window];
    let shares = 0;
    let tokens = 0;
    let known = 0;
    for (const sample of samples) {
      const share = sample[field];
      if (share === null) continue;
      known++;
      shares += share;
      tokens += countedTokens(sample);
    }
    if (known === 0 || tokens <= 0) return null;
    const ratio = shares / tokens;
    const since = now.getTime() - span;
    const recent = samples.filter((sample) => Date.parse(sample.created_at) >= since);
    const used = recent.reduce((sum, sample) => sum + countedTokens(sample), 0);
    const oldest = recent.length === 0 ? now.getTime() : Math.min(...recent.map((sample) => Date.parse(sample.created_at)));
    result[window] = { utilization: Math.max(0, used * ratio), resets_at: new Date(oldest + span).toISOString() };
  }
  return { five_hour: result.five_hour!, weekly: result.weekly! };
}

/**
 * The one meter of usage and cost (AD-12): the only writer of `cost_samples` and `usage_samples`. As the
 * Scheduler's WindowReader it stores every reading, and when the real reader has none it falls back to the
 * calibrated estimate over `cost_samples`. `recordStage` is the `record_cost_sample` handler.
 */
export class UsageMeter implements WindowReader {
  readonly #store: Store;
  readonly #reader: WindowReader;
  readonly #clock: Clock;
  readonly #log: Log;
  readonly #newId: () => string;
  /** Whether the last real read failed; `usage_window_unreadable` is logged once per such stretch. */
  #unreadable = false;

  constructor(options: UsageMeterOptions) {
    this.#store = options.store;
    this.#reader = options.reader;
    this.#clock = options.clock;
    this.#log = options.log ?? silentLog;
    this.#newId = options.newId ?? ulid;
  }

  /** The reading, else the estimate, stored as a `usage_samples` row; null when there is neither. Never rejects. */
  async read(): Promise<UsageReading | null> {
    try {
      return (await this.#sample())?.reading ?? null;
    } catch (error) {
      // A store write that failed (e.g. after shutdown closed the database) never escapes a timed-out poll.
      this.#log.error({ event: 'usage_sample_failed', error: message(error) }, 'usage_sample_failed');
      return null;
    }
  }

  /** The estimate from `cost_samples` now, or null without calibration. Stores nothing. */
  estimate(): UsageReading | null {
    const now = this.#clock.now();
    return estimateWindows(this.#store.costSamples(), now);
  }

  /**
   * The `record_cost_sample` handler: writes the Stage's sample from the usage its result event carried,
   * then takes a fresh reading (no poll rate limit) and stores its window shares. A Stage that already has
   * a sample is left alone, so a repeat run writes no second one.
   */
  async recordStage(stageId: string): Promise<void> {
    const existing = this.#store.costSampleOfStage(stageId);
    // A sample with a share already set is done; one with both shares null may have lost its reading to a
    // crash between the insert and the share update, so a repeat run takes it again (no second sample).
    if (existing !== undefined && (existing.share !== null || existing.weekly_share !== null)) return;
    const stage = this.#store.getStage(stageId);
    const task = stage === undefined ? undefined : this.#store.getTask(stage.task_id);
    if (stage === undefined || task === undefined) {
      this.#log.warn({ event: 'cost_sample_skipped', stage_id: stageId, reason: 'no such Stage' }, 'cost_sample_skipped');
      return;
    }
    const start = stage.started_at ?? stage.created_at;
    const before = this.#store.latestReading(start);
    if (existing === undefined) {
      const usage = usageOfStage(this.#store.stageEventsOfTask(task.id), stageId);
      if (usage === undefined) {
        this.#log.warn({ event: 'cost_sample_skipped', stage_id: stageId, task_id: task.id, reason: 'no usage' }, 'cost_sample_skipped');
        return;
      }
      const wall = stage.ended_at === null ? null : Math.max(0, Date.parse(stage.ended_at) - Date.parse(start));
      const inserted = this.#store.insertCostSample({
        stage_id: stage.id,
        task_id: task.id,
        project_id: task.project_id,
        role: stage.role,
        input_tokens: usage.input_tokens,
        output_tokens: usage.output_tokens,
        cache_read_input_tokens: usage.cache_read_input_tokens,
        cache_creation_input_tokens: usage.cache_creation_input_tokens,
        cost_usd: usage.cost_usd,
        duration_ms: usage.duration_ms ?? wall,
        share: null,
        weekly_share: null,
        // When the Stage ended, not when this effect ran: a late run must not move the estimator's windows.
        created_at: stage.ended_at ?? this.#clock.now().toISOString(),
      });
      if (!inserted) return;
    }
    const after = (await this.#sample())?.row;
    const share = windowShare(before, after, 'five_hour');
    const weeklyShare = windowShare(before, after, 'weekly');
    if (share !== null || weeklyShare !== null) this.#store.setCostSampleShares(stage.id, share, weeklyShare);
    this.#log.debug({ event: 'cost_sample_recorded', stage_id: stage.id, task_id: task.id, role: stage.role, share, weekly_share: weeklyShare }, 'cost_sample_recorded');
  }

  async #sample(): Promise<{ reading: UsageReading; row: UsageSample } | null> {
    const real = await this.#readReal();
    if (real !== null) {
      this.#unreadable = false;
      return { reading: real, row: this.#insert(real, 'reading') };
    }
    if (!this.#unreadable) {
      this.#unreadable = true;
      this.#log.warn({ event: 'usage_window_unreadable', fallback: 'estimate' }, 'usage_window_unreadable');
    }
    let estimate: UsageReading | null;
    try {
      estimate = this.estimate();
    } catch (error) {
      this.#log.error({ event: 'usage_estimate_failed', error: message(error) }, 'usage_estimate_failed');
      return null;
    }
    return estimate === null ? null : { reading: estimate, row: this.#insert(estimate, 'estimate') };
  }

  /** The real reader's answer; a throw or a reading that does not validate is `null`. */
  async #readReal(): Promise<UsageReading | null> {
    try {
      const reading = await this.#reader.read();
      if (reading === null) return null;
      const parsed = usageReadingSchema.safeParse(reading);
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  #insert(reading: UsageReading, source: UsageSource): UsageSample {
    const row: UsageSample = {
      id: this.#newId(),
      five_hour_utilization: reading.five_hour.utilization,
      five_hour_resets_at: new Date(reading.five_hour.resets_at).toISOString(),
      weekly_utilization: reading.weekly.utilization,
      weekly_resets_at: new Date(reading.weekly.resets_at).toISOString(),
      source,
      taken_at: this.#clock.now().toISOString(),
    };
    this.#store.insertUsageSample(row);
    return row;
  }
}
