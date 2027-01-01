import type { Coordinator } from '../core/coordinator/coordinator.ts';
import type { EffectOf } from '../core/domain/effects.ts';
import type { Event } from '../core/domain/events.ts';
import { oneLineDetail } from '../core/domain/stage.ts';
import { errorFields, errorText } from '../core/domain/text.ts';
import { silentLog, type Log } from '../core/ports/log.ts';
import { reportStalled } from './failures.ts';
import type { StoppingRun } from './worktree-gate.ts';

/** `stage_failed` reason of an attempt that could not be launched (AD-4; deferred 1-2 item). */
export const LAUNCH = 'launch';

/** A `stage_failed` event with its fixed `reason` and, when there is one, the one-line `detail` (AD-4). */
export function stageFailed(stageId: string, reason: string, detail?: string): Event {
  const line = oneLineDetail(detail);
  return { type: 'stage_failed', stage_id: stageId, reason, ...(line === undefined ? {} : { detail: line }) };
}

/** Whose work a run is, with the log events of its ends: told to stop, failed, and an outcome that could not be written. */
const RUN_EVENTS = {
  stage: { stopped: 'stage_stopped', failed: 'stage_launch_failed', unwritten: 'stage_result_failed' },
  test_step: { stopped: 'test_step_stopped', failed: 'test_step_result_failed', unwritten: 'test_step_fail_failed' },
  integration: { stopped: 'integration_stopped', failed: 'integration_failed', unwritten: 'integration_fail_failed' },
  release: { stopped: 'release_stopped', failed: 'release_result_failed', unwritten: 'release_fail_failed' },
} as const;
export type RunOwner = keyof typeof RUN_EVENTS;

/** What a run is for: a Stage, or a release, which has none and so names its own failure event and stall key. */
type RunSubject = { stage_id: string } | { stage_id: null; stall_id: string; failure: (error: unknown) => Event };

export type StageRun<T> = RunSubject & {
  owner: RunOwner;
  task_id: string;
  /** Logged with every line of the run. */
  fields: Record<string, unknown>;
  /** The background work. A run told to stop applies nothing, whatever this gives. */
  work: (signal: AbortSignal) => Promise<T>;
  /** Writes the outcome through the Coordinator. */
  apply: (result: T) => Promise<unknown>;
  /**
   * What an `apply` that throws does. `fail` (the default) fails the Stage like an error of `work`, so it is
   * retried; `stall` goes straight to the stalled notice, for finished agent work a relaunch would pay for again.
   */
  unwritten?: 'fail' | 'stall';
};

interface Live {
  owner: RunOwner;
  task_id: string;
  stage_id: string | null;
  controller: AbortController;
  done: Promise<void>;
}

export interface StageRunsOptions {
  coordinator: Pick<Coordinator, 'applyEvent' | 'notifyOnce' | 'notifyProjectOnce'>;
  log?: Log;
}

/**
 * The background work of every Stage and release in this process, whichever handler started it; one instance is
 * shared by them all. An error becomes `stage_failed(launch)`, or a release's own failure event; when that cannot
 * be written either, the Owner gets one stalled notice. Changes Task state only through the Coordinator.
 */
export class StageRuns {
  readonly #coordinator: StageRunsOptions['coordinator'];
  readonly #log: Log;
  /** Not keyed by Stage: an `integrating` Stage's Validator starts on the row its integration is just leaving. */
  readonly #live = new Set<Live>();
  #stopped = false;

  constructor(options: StageRunsOptions) {
    this.#coordinator = options.coordinator;
    this.#log = options.log ?? silentLog;
  }

  /** Whether `stop` was called: a handler then starts nothing and leaves the row for boot recovery (AD-18). */
  get stopped(): boolean {
    return this.#stopped;
  }

  /**
   * Starts `run` and returns at once; the promise settles when nothing of it is left, and never rejects.
   * After `stop` it starts nothing, since nobody would abort or await the run: a handler may have been
   * waiting for something else when shutdown began. Boot recovery picks the row up (AD-18).
   */
  start<T>(run: StageRun<T>): Promise<void> {
    if (this.#stopped) {
      this.#log.info({ event: 'run_skipped', owner: run.owner, ...run.fields, status: 'shutdown' }, 'run_skipped');
      return Promise.resolve();
    }
    const controller = new AbortController();
    const live: Live = { owner: run.owner, task_id: run.task_id, stage_id: run.stage_id, controller, done: Promise.resolve() };
    this.#live.add(live);
    live.done = this.#follow(run, controller.signal).finally(() => this.#live.delete(live));
    return live.done;
  }

  async #follow<T>(run: StageRun<T>, signal: AbortSignal): Promise<void> {
    const events = RUN_EVENTS[run.owner];
    let result: T;
    try {
      result = await run.work(signal);
    } catch (error) {
      await this.#fail(run, signal, error);
      return;
    }
    if (signal.aborted) {
      this.#log.info({ event: events.stopped, ...run.fields }, events.stopped);
      return;
    }
    try {
      await run.apply(result);
    } catch (error) {
      if (run.unwritten === 'stall') await this.#stall(run, signal, error);
      else await this.#fail(run, signal, error);
    }
  }

  /** Never leaves the Stage running, nor a Task in `merged` without an outcome: the failure is an event the Owner ends up seeing. */
  async #fail<T>(run: StageRun<T>, signal: AbortSignal, error: unknown): Promise<void> {
    const { failed } = RUN_EVENTS[run.owner];
    this.#log.error({ event: failed, ...run.fields, ...(run.stage_id === null ? {} : { reason: LAUNCH }), ...errorFields(error) }, failed);
    if (signal.aborted) return;
    try {
      await this.#coordinator.applyEvent(run.task_id, run.stage_id === null ? run.failure(error) : stageFailed(run.stage_id, LAUNCH, errorText(error)));
    } catch (inner) {
      await this.#stall(run, signal, inner);
    }
  }

  async #stall<T>(run: StageRun<T>, signal: AbortSignal, error: unknown): Promise<void> {
    const { unwritten } = RUN_EVENTS[run.owner];
    this.#log.error({ event: unwritten, ...run.fields, ...errorFields(error) }, unwritten);
    // A run the Coordinator ended meanwhile is not stalled.
    if (signal.aborted) return;
    await reportStalled(this.#coordinator, this.#log, run.task_id, run.stage_id ?? run.stall_id, error);
  }

  /** Ids of the Stages running in this process, or of those `owner` runs. */
  running(owner?: RunOwner): string[] {
    return [...this.#live].flatMap((live) => (live.stage_id !== null && (owner === undefined || live.owner === owner) ? [live.stage_id] : []));
  }

  /** Whether a release of the Task runs in this process. */
  releasing(taskId: string): boolean {
    return [...this.#live].some((live) => live.owner === 'release' && live.task_id === taskId);
  }

  /** The Task's Stages told to stop whose work has not finished; the worktree is theirs until `done` (retro R9, R10). */
  stopping(taskId: string): StoppingRun[] {
    return [...this.#live].flatMap((live) => (live.stage_id !== null && live.task_id === taskId && live.controller.signal.aborted ? [{ stage_id: live.stage_id, done: live.done }] : []));
  }

  /** The `cancel_stage` handler: the row is already `cancelled`; stop the work, apply nothing. */
  cancel(effect: EffectOf<'cancel_stage'>): void {
    const runs = [...this.#live].filter((live) => live.stage_id === effect.stage_id);
    this.#log.info({ event: 'stage_cancel', task_id: effect.task_id, stage_id: effect.stage_id, reason: effect.reason, running: runs.length > 0 }, 'stage_cancel');
    for (const live of runs) live.controller.abort(effect.reason);
  }

  /** Stops every run without applying any event; boot recovery picks them up (AD-18). */
  async stop(): Promise<void> {
    this.#stopped = true;
    const live = [...this.#live];
    for (const entry of live) entry.controller.abort('shutdown');
    await Promise.allSettled(live.map((entry) => entry.done));
  }

  /** Waits for every run of `owner` in flight; for tests. */
  async settled(owner: RunOwner): Promise<void> {
    await Promise.allSettled([...this.#live].filter((live) => live.owner === owner).map((live) => live.done));
  }
}
