import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Coordinator } from '../core/coordinator/coordinator.ts';
import { branchName, slugOf } from '../core/domain/contract.ts';
import type { EffectOf } from '../core/domain/effects.ts';
import { RELEASE_LABEL_MAX, type Event } from '../core/domain/events.ts';
import { RECIPE_FILE, RELEASE_STEP, type Recipe } from '../core/domain/recipe.ts';
import { isLiveStage, oneLineDetail } from '../core/domain/stage.ts';
import type { StepRun } from '../core/domain/step.ts';
import type { Project, Task } from '../core/domain/task.ts';
import { silentLog, type Log } from '../core/ports/log.ts';
import { ORIGIN_MAIN, type Repo } from '../core/ports/repo.ts';
import type { Store } from '../core/ports/store.ts';
import { reportStalled } from './failures.ts';
import { validateRecipeText } from './recipe-file.ts';
import { LAUNCH, type OutputHook } from './stages.ts';
import { ABORTED, RESTART, type StepRequest, type StepRunResult } from './steps.ts';
import { logTail, TEST_STEP } from './test-step.ts';
import type { StoppingRun } from './worktree-gate.ts';

/** `stage_failed` reason when `main` moved between the rebase and the fast-forward (AD-13): retried, no budget unit. */
export const MAIN_MOVED = 'main_moved';
/** `stage_failed` reason when the fast-forward push failed for another reason. */
export const MERGE_FAILED = 'merge';
/** `release_failed` reason of a release a restart interrupted; it is never run twice (spec 1-12). */
export const INTERRUPTED = 'interrupted by restart';
/** The file a `release` step may write into its `ANTIPOD_OUT`: its first line is the release label. */
export const RELEASE_LABEL_FILE = 'release.txt';
/** The Validator Role, which the `integrating` Stage runs in Code mode. */
export const VALIDATOR_ROLE = 'validator';

export interface IntegrationOptions {
  store: Store;
  coordinator: Pick<Coordinator, 'applyEvent' | 'launchCurrentStage' | 'notifyOnce' | 'notifyProjectOnce'>;
  repo: Pick<Repo, 'fetch' | 'readFile' | 'isAncestor' | 'rebaseWorktree' | 'pushBranch' | 'fastForwardMain' | 'removeTaskWorktree' | 'deleteTaskBranch'>;
  steps: { run(request: StepRequest): Promise<StepRunResult> };
  /** `$ANTIPOD_HOME/data`: a step run's `out/` is `data/steps/<id>/out/`. */
  dataDir: string;
  log?: Log;
}

interface Live {
  controller: AbortController;
  done: Promise<void>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function stageFailed(stageId: string, reason: string, detail?: string): Event {
  const line = oneLineDetail(detail);
  return { type: 'stage_failed', stage_id: stageId, reason, ...(line === undefined ? {} : { detail: line }) };
}

/** The first non-empty line of `text`, trimmed and clipped to the label limit; undefined when there is none. */
export function releaseLabel(text: string | undefined): string | undefined {
  const first = (text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line !== '');
  if (first === undefined) return undefined;
  const cut = first.slice(0, RELEASE_LABEL_MAX);
  // Counted in UTF-16 units, as the event schema counts; a split surrogate pair is dropped.
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

/**
 * Integration and Release (AD-5, AD-13), the composition-root handlers of `integrate`, `run_release` and
 * `remove_worktree`, plus the Validator hook of the `integrating` Stage. Changes Task state only through
 * the Coordinator.
 *
 * `integrate` is the `integrating` Stage: fetch, rebase the worktree on `origin/main` (skipped when it is
 * already an ancestor of the Branch), force-push the rebased Branch, run the Recipe `test` step, then
 * launch the Validator in Code mode on the same `stages` row, which stays `starting` until then. A
 * conflict, a failing test or blocking findings are `rebase_or_revalidation_failed`; a pass fast-forwards
 * `main` and pushes it (`merged`), or fails the Stage `main_moved` when another merge landed first.
 */
export class Integration {
  readonly #options: IntegrationOptions;
  readonly #log: Log;
  readonly #live = new Map<string, Live>();
  /** Releases running in this process, by Task. */
  readonly #releases = new Map<string, Live>();
  #stopped = false;

  constructor(options: IntegrationOptions) {
    this.#options = options;
    this.#log = options.log ?? silentLog;
  }

  /** Ids of the `integrating` Stages whose rebase or test runs in this process. */
  running(): string[] {
    return [...this.#live.keys()];
  }

  /** Runs told to stop whose work has not finished; the worktree is theirs until `done` (retro R9, R10). */
  stopping(): StoppingRun[] {
    return [...this.#live].flatMap(([stage_id, live]) => (live.controller.signal.aborted ? [{ stage_id, done: live.done }] : []));
  }

  /** The `integrate` handler: resolves at once; the rebase, the test and the Validator launch go on in the background. */
  async integrate(effect: EffectOf<'integrate'>): Promise<void> {
    const fields = { task_id: effect.task_id, stage_id: effect.stage_id, attempt: effect.attempt };
    const stage = this.#options.store.getStage(effect.stage_id);
    if (this.#stopped || stage?.status !== 'starting' || this.#live.has(effect.stage_id)) {
      this.#log.info({ event: 'integration_skipped', ...fields, status: this.#stopped ? 'shutdown' : (stage?.status ?? null) }, 'integration_skipped');
      return;
    }
    const controller = new AbortController();
    const done = this.#integrate(effect, controller.signal)
      .then(async (event) => {
        if (event === undefined) return;
        if (controller.signal.aborted) {
          this.#log.info({ event: 'integration_stopped', ...fields }, 'integration_stopped');
          return;
        }
        await this.#options.coordinator.applyEvent(effect.task_id, event);
      })
      .catch(async (error: unknown) => {
        this.#log.error({ event: 'integration_failed', ...fields, error: errorText(error) }, 'integration_failed');
        if (controller.signal.aborted) return;
        await this.#options.coordinator.applyEvent(effect.task_id, stageFailed(effect.stage_id, LAUNCH, errorText(error))).catch(async (inner: unknown) => {
          this.#log.error({ event: 'integration_fail_failed', ...fields, error: errorText(inner) }, 'integration_fail_failed');
          await reportStalled(this.#options.coordinator, this.#log, effect.task_id, effect.stage_id, inner);
        });
      })
      .finally(() => this.#live.delete(effect.stage_id));
    this.#live.set(effect.stage_id, { controller, done });
  }

  /** The `cancel_stage` handler's part for an `integrating` Stage still rebasing or testing. */
  cancel(effect: EffectOf<'cancel_stage'>): void {
    this.#live.get(effect.stage_id)?.controller.abort(effect.reason);
  }

  /** Stops every integration and release in flight without applying any event; boot recovery picks them up (AD-18). */
  async stop(): Promise<void> {
    this.#stopped = true;
    const live = [...this.#live.values(), ...this.#releases.values()];
    for (const entry of live) entry.controller.abort('shutdown');
    await Promise.allSettled(live.map((entry) => entry.done));
  }

  /**
   * The Validator's `pass` or `nonblocking` verdict in `integrating` (AD-13): fast-forward `main` to the
   * Branch and push it, then `merged`; `stage_failed(main_moved)` when `main` moved since the rebase.
   */
  readonly validatorHook: OutputHook = async ({ task: seen, stage, usage }) => {
    const { store } = this.#options;
    // A Stage a pause or cancel already ended (its process is signalled only after that commit) never pushes `main` (retro A2).
    // A pause that lands while the push is in flight is not closed here: the next `integrate` finds the Branch on `main`.
    const task = store.getTask(seen.id);
    const row = store.getStage(stage.id);
    if (task?.state !== 'integrating' || task.current_stage_id !== stage.id || !isLiveStage(row)) {
      this.#log.info({ event: 'integration_validator_stale', task_id: seen.id, stage_id: stage.id, state: task?.state ?? null, current_stage_id: task?.current_stage_id ?? null, stage_status: row?.status ?? null }, 'integration_validator_stale');
      return undefined;
    }
    const project = store.getProject(task.project_id);
    if (project === undefined || task.task_no === null) return undefined;
    const fields = { task_id: task.id, stage_id: stage.id };
    try {
      const outcome = await this.#options.repo.fastForwardMain(project.name, this.#branch(task));
      if (outcome === 'moved') {
        this.#log.warn({ event: 'integration_main_moved', ...fields }, 'integration_main_moved');
        return { type: 'stage_failed', stage_id: stage.id, reason: MAIN_MOVED, usage };
      }
    } catch (error) {
      this.#log.error({ event: 'integration_merge_failed', ...fields, error: errorText(error) }, 'integration_merge_failed');
      const detail = oneLineDetail(errorText(error));
      return { type: 'stage_failed', stage_id: stage.id, reason: MERGE_FAILED, ...(detail === undefined ? {} : { detail }), usage };
    }
    this.#log.info({ event: 'main_fast_forwarded', ...fields, branch: this.#branch(task) }, 'main_fast_forwarded');
    return { type: 'merged', stage_id: stage.id, usage };
  };

  /** The `remove_worktree` handler: the Task worktree goes after `released`; the Branch is kept (AD-5). */
  async removeWorktree(effect: EffectOf<'remove_worktree'>): Promise<void> {
    const { store, repo } = this.#options;
    const task = store.getTask(effect.task_id);
    const project = task === undefined ? undefined : store.getProject(task.project_id);
    if (task === undefined || project === undefined || task.task_no === null) return;
    await repo.removeTaskWorktree(project.name, task.task_no);
    this.#log.info({ event: 'worktree_removed', task_id: task.id, task_no: task.task_no }, 'worktree_removed');
  }

  /**
   * The `delete_branch` handler: a released bootstrap's worktree, local Branch and remote Branch go; it is
   * never merged (AD-13).
   */
  async deleteBranch(effect: EffectOf<'delete_branch'>): Promise<void> {
    const { store, repo } = this.#options;
    const task = store.getTask(effect.task_id);
    const project = task === undefined ? undefined : store.getProject(task.project_id);
    if (task === undefined || project === undefined || task.task_no === null) return;
    await repo.deleteTaskBranch(project.name, task.task_no);
    this.#log.info({ event: 'branch_deleted', task_id: task.id, task_no: task.task_no }, 'branch_deleted');
  }

  /**
   * The `run_release` handler (AD-13): in `merged`, with no Recipe `release` step `no_release_step`;
   * otherwise the step runs through `Steps.run` (the only path that hands it `PROD_` secrets) in the
   * background, and its exit maps to `release_done {label?}` or `release_failed {reason}`. A release never
   * runs twice: a `release` step run since the Task last entered `merged` is replayed by its outcome.
   */
  async release(effect: EffectOf<'run_release'>): Promise<void> {
    const { store } = this.#options;
    const task = store.getTask(effect.task_id);
    if (this.#stopped || task?.state !== 'merged' || this.#releases.has(task.id)) return;
    const previous = this.#releaseSinceMerged(task);
    if (previous !== undefined) {
      if (previous.status === 'running') return;
      this.#log.info({ event: 'release_replayed', task_id: task.id, step_run_id: previous.id, status: previous.status }, 'release_replayed');
      await this.#options.coordinator.applyEvent(task.id, await this.#outcome(previous));
      return;
    }
    const project = store.getProject(task.project_id);
    const recipe = project === undefined ? undefined : await this.#recipe(project, task);
    if (recipe !== undefined && !Object.hasOwn(recipe.steps, RELEASE_STEP)) {
      await this.#options.coordinator.applyEvent(task.id, { type: 'no_release_step' });
      return;
    }
    const controller = new AbortController();
    const fields = { task_id: task.id };
    // `merged` has no current Stage: the event that brought the Task here keys a stalled release, so one after `Retry release` is told again.
    const stallId = store.stageEventsOfTask(task.id).at(-1)?.id ?? task.id;
    const done = this.#runRelease(task, controller.signal)
      .then(async (event) => {
        if (controller.signal.aborted) {
          // Shutdown: boot finds the step run `failed(aborted)` and reports the release interrupted.
          this.#log.info({ event: 'release_stopped', ...fields }, 'release_stopped');
          return;
        }
        await this.#options.coordinator.applyEvent(task.id, event);
      })
      .catch(async (error: unknown) => {
        this.#log.error({ event: 'release_result_failed', ...fields, error: errorText(error) }, 'release_result_failed');
        if (controller.signal.aborted) return;
        // The Owner must see it (AGENTS.md): the Task never rests in `merged` without an outcome.
        await this.#options.coordinator.applyEvent(task.id, { type: 'release_failed', reason: oneLineDetail(errorText(error)) ?? 'failed' }).catch(async (inner: unknown) => {
          this.#log.error({ event: 'release_fail_failed', ...fields, error: errorText(inner) }, 'release_fail_failed');
          await reportStalled(this.#options.coordinator, this.#log, task.id, stallId, inner);
        });
      })
      .finally(() => this.#releases.delete(task.id));
    this.#releases.set(task.id, { controller, done });
  }

  /**
   * Boot (AD-18): every Task left in `merged` with no pending `run_release` gets its release outcome again,
   * read from the step run a restart interrupted, or the release runs when none started.
   */
  async resumeReleases(): Promise<number> {
    const { store } = this.#options;
    const pending = new Set(store.pendingEffects().flatMap((row) => (row.effect.kind === 'run_release' ? [row.effect.task_id] : [])));
    let resumed = 0;
    for (const task of store.tasksInStates(['merged'])) {
      if (pending.has(task.id)) continue;
      await this.release({ kind: 'run_release', task_id: task.id });
      resumed += 1;
    }
    return resumed;
  }

  /** Waits for every release in flight; for tests. */
  async releasesSettled(): Promise<void> {
    await Promise.allSettled([...this.#releases.values()].map((entry) => entry.done));
  }

  #branch(task: Task): string {
    return branchName(task.task_no as number, task.slug ?? slugOf(task.title ?? 'task'));
  }

  /** The Recipe at `config_sha` (AD-22), or undefined when it cannot be read or is invalid. */
  async #recipe(project: Project, task: Task): Promise<Recipe | undefined> {
    if (task.config_sha === null) return undefined;
    const text = await this.#options.repo.readFile(project.name, task.config_sha, RECIPE_FILE).catch(() => undefined);
    const recipe = text === undefined ? undefined : validateRecipeText(text);
    return recipe?.ok === true ? recipe.recipe : undefined;
  }

  /** The newest `release` step run started after the Task last entered `merged` (ULIDs sort in minting order). */
  #releaseSinceMerged(task: Task): StepRun | undefined {
    const { store } = this.#options;
    const entered = store
      .stageEventsOfTask(task.id)
      .filter((row) => row.status === 'applied' && row.to_state === 'merged' && row.from_state !== 'merged')
      .at(-1);
    if (entered === undefined) return undefined;
    return store.stepRunsOfTask(task.id, RELEASE_STEP).find((run) => run.id > entered.id);
  }

  async #runRelease(task: Task, signal: AbortSignal): Promise<Event> {
    const result = await this.#options.steps.run({ taskId: task.id, step: RELEASE_STEP, signal });
    if (!result.ok) {
      this.#log.warn({ event: 'release_refused', task_id: task.id, reason: result.refused }, 'release_refused');
      return { type: 'release_failed', reason: oneLineDetail(result.refused) ?? 'refused' };
    }
    const run = this.#options.store.getStepRun(result.step_run_id);
    if (run === undefined) return { type: 'release_failed', reason: 'the release step run is missing' };
    return this.#outcome(run);
  }

  /** The event a finished or failed `release` step run maps to. */
  async #outcome(run: StepRun): Promise<Event> {
    const dir = join(this.#options.dataDir, 'steps', run.id);
    if (run.status === 'failed') {
      const reason = run.reason === RESTART || run.reason === ABORTED || run.reason === null ? INTERRUPTED : run.reason;
      return { type: 'release_failed', reason: oneLineDetail(reason) ?? INTERRUPTED };
    }
    if (run.outcome === 'timeout') return { type: 'release_failed', reason: 'timeout' };
    if (run.outcome === 'capability_busy') return { type: 'release_failed', reason: 'capability_busy' };
    if (run.exit_code === 0) {
      const label = releaseLabel(await readFile(join(dir, 'out', RELEASE_LABEL_FILE), 'utf8').catch(() => undefined));
      return { type: 'release_done', ...(label === undefined ? {} : { label }) };
    }
    const last = (await logTail(join(dir, 'log'), 1)).trim();
    return { type: 'release_failed', reason: oneLineDetail(`exit ${run.exit_code ?? '?'}${last === '' ? '' : `: ${last}`}`) ?? 'failed' };
  }

  /** The rebase and the test of the `integrating` Stage; undefined once the Validator has been launched. */
  async #integrate(effect: EffectOf<'integrate'>, signal: AbortSignal): Promise<Event | undefined> {
    const { store, repo, steps } = this.#options;
    const stageId = effect.stage_id;
    const failed = (reason: string, detail?: string): Event => {
      this.#log.warn({ event: 'integration_stage_failed', task_id: effect.task_id, stage_id: stageId, reason, detail }, 'integration_stage_failed');
      return stageFailed(stageId, reason, detail);
    };
    const task = store.getTask(effect.task_id);
    const project = task === undefined ? undefined : store.getProject(task.project_id);
    if (task === undefined || project === undefined || task.task_no === null) return failed(LAUNCH, 'the Task has no number or Project');
    const branch = this.#branch(task);
    const fields = { task_id: task.id, stage_id: stageId, branch };

    try {
      await repo.fetch(project.name);
    } catch (error) {
      return failed(LAUNCH, `fetch: ${errorText(error)}`);
    }
    if (signal.aborted) return undefined;
    // Every Branch carries its own contract commit, so a head already on `main` was merged: by a push a pause,
    // a crash or a timeout left unanswered (retro A2). Nothing to rebase, test or validate.
    if (await repo.isAncestor(project.name, `refs/heads/${branch}`, ORIGIN_MAIN)) {
      this.#log.info({ event: 'integration_already_merged', ...fields }, 'integration_already_merged');
      return { type: 'merged', stage_id: stageId };
    }
    if (await repo.isAncestor(project.name, ORIGIN_MAIN, `refs/heads/${branch}`)) {
      this.#log.info({ event: 'integration_rebase_skipped', ...fields }, 'integration_rebase_skipped');
    } else {
      const rebased = await repo.rebaseWorktree(project.name, task.task_no);
      if ('conflicts' in rebased) {
        this.#log.info({ event: 'integration_conflict', ...fields, paths: rebased.conflicts }, 'integration_conflict');
        const detail = rebased.conflicts.length === 0 ? 'the rebase stopped on a conflict' : rebased.conflicts.join(', ');
        return { type: 'rebase_or_revalidation_failed', stage_id: stageId, reason: 'conflict', detail };
      }
      // The rebased Branch replaces the pushed one (Antipode's Branch push is forced, AD-5).
      try {
        await repo.pushBranch(project.name, branch);
      } catch (error) {
        return failed(LAUNCH, `push: ${errorText(error)}`);
      }
      this.#log.info({ event: 'integration_rebased', ...fields }, 'integration_rebased');
    }
    if (signal.aborted) return undefined;

    const recipe = await this.#recipe(project, task);
    if (recipe === undefined || Object.hasOwn(recipe.steps, TEST_STEP)) {
      const result = await steps.run({ taskId: task.id, step: TEST_STEP, signal });
      if (signal.aborted) return undefined;
      if (!result.ok) return failed(LAUNCH, `test step refused: ${result.refused}`);
      if (result.outcome === 'capability_busy') return failed('capability_busy');
      if (result.outcome !== 'exited' || result.exit_code !== 0) {
        return { type: 'rebase_or_revalidation_failed', stage_id: stageId, reason: 'test', detail: (await logTail(result.log)) || 'no log' };
      }
    }
    if (signal.aborted) return undefined;
    // Revalidation: the Validator in Code mode on this Stage row; its result maps through `eventForOutput`
    // and `validatorHook` (AD-4, AD-13). A `start_stage` effect, so a window that filled during the test holds it (AD-3).
    if (!(await this.#options.coordinator.launchCurrentStage(task.id, stageId))) {
      this.#log.info({ event: 'integration_skipped', ...fields, status: store.getStage(stageId)?.status ?? null }, 'integration_skipped');
    }
    return undefined;
  }
}
