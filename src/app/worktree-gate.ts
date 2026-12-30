import type { EffectKind, EffectRow } from '../core/domain/effects.ts';
import type { EffectExecutor, EffectGuard } from '../core/coordinator/effects.ts';
import { silentLog, type Log } from '../core/ports/log.ts';

/** A Stage whose process, step or git work was told to stop and is still going. */
export interface StoppingRun {
  stage_id: string;
  /** Settles once nothing of the run is left in the worktree. Never rejects. */
  done: Promise<void>;
}

/** The effects that work in a Task's worktree. */
export const WORKTREE_EFFECTS = ['commit_contract', 'start_stage', 'run_test_step', 'integrate'] as const satisfies readonly EffectKind[];

export interface WorktreeGateOptions {
  /** The Task's runs that were told to stop and have not finished, from whichever handler runs them. */
  runsOf: (taskId: string) => readonly StoppingRun[];
  executor: Pick<EffectExecutor, 'settle' | 'notify'>;
  log?: Log;
}

/**
 * One Stage at a time per worktree (retro R9, R10). A Stage the Coordinator ended may take up to 40 s to exit
 * (AD-4), while its replacement's effects commit at once. This guard holds the Task's `WORKTREE_EFFECTS` until
 * every such Stage has exited, then wakes the executor. The rows stay `pending` meanwhile, so the queue goes on,
 * a crash loses nothing, and the usage-window gate is asked at the real launch.
 */
export class WorktreeGate {
  readonly #options: WorktreeGateOptions;
  readonly #log: Log;
  /** Tasks held until their wake: later work of the Task never overtakes work already held. */
  readonly #held = new Set<string>();
  #stopped = false;

  constructor(options: WorktreeGateOptions) {
    this.#options = options;
    this.#log = options.log ?? silentLog;
  }

  /** The guard; an effect it lets through is asked of `next`, when there is one. */
  guard(next?: EffectGuard): EffectGuard {
    return async (row) => (this.#busy(row) ? 'held' : (next?.(row) ?? 'run'));
  }

  /** Shutdown: held rows stay pending and replay at the next boot (AD-18). */
  stop(): void {
    this.#stopped = true;
  }

  #busy(row: EffectRow): boolean {
    const taskId = row.task_id;
    if (taskId === null) return false;
    if (this.#held.has(taskId)) return true;
    const runs = this.#options.runsOf(taskId);
    if (runs.length === 0) return false;
    this.#held.add(taskId);
    this.#log.info({ event: 'worktree_busy', task_id: taskId, waiting_for: runs.map((run) => run.stage_id) }, 'worktree_busy');
    void this.#wake(taskId, runs);
    return true;
  }

  async #wake(taskId: string, runs: readonly StoppingRun[]): Promise<void> {
    await Promise.allSettled(runs.map((run) => run.done));
    // A drain in flight skips the rows it already held: let it end, then start a fresh one.
    await this.#options.executor.settle().catch(() => undefined);
    this.#held.delete(taskId);
    if (!this.#stopped) this.#options.executor.notify();
  }
}
