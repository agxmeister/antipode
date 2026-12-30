import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { RoleConfigResolver, RoleVars } from '../adapters/claude-cli/role-config.ts';
import { INTAKE_ROLE, type Coordinator, type EventRows } from '../core/coordinator/coordinator.ts';
import { sortedCriteria } from '../core/coordinator/drafts.ts';
import { activeCriteria, branchName, slugOf, type ContractRow, type CriterionRow, type DraftQuestionRow, type IntakeMessageRow } from '../core/domain/contract.ts';
import { correctionOf, evidenceRefusalOf, lapsOf, lastLapOf, normalizeCriterionId, triageCause, type EvidenceRefusal, type IntegrationFailureNote, type Lap, type LastLap, type ParkedFinding } from '../core/domain/loop.ts';
import { EVIDENCE_KINDS, type Recipe } from '../core/domain/recipe.ts';
import type { EffectOf } from '../core/domain/effects.ts';
import type { Event } from '../core/domain/events.ts';
import { roleLimits, type RoleLimits } from '../core/domain/role.ts';
import { oneLineDetail, type Stage, type StageUsage } from '../core/domain/stage.ts';
import { OUTPUT_SCHEMAS, type OutputSchemaName, type TriageOutput, type ValidatorOutput, type ImplementerOutput } from '../core/domain/stage-output/index.ts';
import { TASK_STATES, TERMINAL_STATES, type Project, type Task, type TaskState } from '../core/domain/task.ts';
import type { AgentAuth, AgentRunner, AgentRunSpec } from '../core/ports/agent-runner.ts';
import { silentLog, type Log } from '../core/ports/log.ts';
import type { Repo } from '../core/ports/repo.ts';
import type { Store } from '../core/ports/store.ts';
import type { Clock } from '../core/ports/clock.ts';
import type { EvidenceStore } from '../core/ports/evidence-store.ts';
import { currentRows, evidenceFileName, evidenceTaskDir, type EvidenceRow } from '../core/domain/evidence.ts';
import { systemClock } from './clock.ts';
import { buildPrior, EVIDENCE_PRODUCER_ROLE, priorDir, priorRows } from './evidence.ts';
import { messageSource } from './intake.ts';
import { shownCandidates } from '../adapters/telegram/cards/controls.ts';
import { STATE_WORDS } from '../adapters/telegram/cards/card.ts';
import { reportRecipe, reportStalled } from './failures.ts';
import type { StoppingRun } from './worktree-gate.ts';
import { readRecipe } from './recipe-file.ts';
import { readInstanceSecrets } from './secrets.ts';

/** `stage_failed` reason of an attempt that could not be launched (AD-4; deferred 1-2 item). */
export const LAUNCH = 'launch';
/** `stage_failed` reason of valid output no event and no output hook maps (Owner decision 2026-11-15). */
export const UNHANDLED_OUTPUT = 'unhandled_output';
/** The Role whose Stages run in the Project's read-only `_main` checkout (AD-4). */
export { INTAKE_ROLE };
/** `intake.context_messages` when the config gives none. */
export const DEFAULT_CONTEXT_MESSAGES = 10;
/** The daemon variables a Stage inherits; nothing else of the daemon's env reaches it. */
export const STAGE_ENV_PASSTHROUGH = ['HOME', 'LANG', 'TMPDIR'] as const;

/** What an output hook gets: the valid output of a finished Stage attempt. */
export interface StageOutputInput {
  task: Task;
  stage: Stage;
  output: unknown;
  usage: StageUsage | null;
}

/** An event with the rows that belong to it, written in its transaction only when it applies (AD-3). */
export interface HookResult {
  event: Event;
  rows: EventRows;
}

/**
 * Maps a Role's valid output that has no fixed event to one (filled by 1-8, 1-9, 1-10). Returning
 * undefined fails the Stage `unhandled_output`.
 */
export type OutputHook = (input: StageOutputInput) => Event | HookResult | undefined | Promise<Event | HookResult | undefined>;

export interface StagesOptions {
  store: Store;
  coordinator: Pick<Coordinator, 'applyEvent' | 'setStageRetries' | 'notifyOnce' | 'notifyProjectOnce'>;
  runner: AgentRunner;
  resolver: Pick<RoleConfigResolver, 'resolve' | 'materialize'>;
  /** Reads the repo layer at `tasks.config_sha` from the bare clone (AD-22). */
  repo: Pick<Repo, 'readFile'>;
  /** `$ANTIPOD_HOME`. */
  home: string;
  /** `$ANTIPOD_HOME/data`. */
  dataDir: string;
  /** `$ANTIPOD_HOME/secrets`. */
  secretsDir: string;
  /** `run/bin/`, first on every Stage's `PATH`. */
  runBin: string;
  /** Read at every launch so SIGHUP applies. */
  config: () => { roles: Readonly<Record<string, Partial<RoleLimits>>>; agent: { auth: AgentAuth }; intake?: { context_messages: number } };
  /**
   * Evidence rows and files (AD-8): `ANTIPOD_PRIOR` is rebuilt from them before each launch, and the
   * Evidence-mode brief and verdict rule read the round's rows. Without it, a Task has no Evidence.
   */
  evidence?: EvidenceStore;
  /**
   * Runs before every non-Intake launch, ahead of the working-directory check, with that directory: makes
   * sure the Branch and worktree exist and, for an Implementer, that they hold the contract (spec 1-8
   * follow-up). A throw is a launch failure, so AD-4 retries the git work and the Stuck card carries the reason.
   */
  prepareWorkspace?: (task: Task, stage: Stage, cwd: string) => Promise<void>;
  /** Stamps Parking Lot rows; the system clock by default. */
  clock?: Clock;
  /** Where `PATH`, `HOME`, `LANG` and `TMPDIR` come from; `process.env` by default. */
  baseEnv?: NodeJS.ProcessEnv;
  log?: Log;
}

interface Launch {
  spec: AgentRunSpec;
  schema: OutputSchemaName;
}

interface Live {
  controller: AbortController;
  done: Promise<void>;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The fixed discriminator → event map (AD-4, Owner decisions 2026-11-15 and 2026-11-20). Undefined for
 * output that goes through an output hook: `EvidenceOutput`, `OwnerInstruction`. In Evidence mode,
 * `evidenceIds` are the current round's rows: each needs a `shows_criterion: true` verdict.
 */
export function eventForOutput(
  schema: OutputSchemaName,
  state: TaskState,
  output: unknown,
  stageId: string,
  usage: StageUsage | null,
  evidenceIds: readonly string[] = [],
): Event | undefined {
  switch (schema) {
    case 'implementer':
      return { type: (output as ImplementerOutput).status === 'done' ? 'implementer_done' : 'implementer_blocked', stage_id: stageId, usage };
    case 'validator': {
      const value = output as ValidatorOutput;
      if (state === 'verifying') {
        // Evidence mode: verified only when the verdict passes, every verdict shows its criterion and every
        // row of the round has such a verdict; with no rows, at least one verdict. Anything less rejects.
        const verdicts = value.evidence_verdicts ?? [];
        const allShown = verdicts.every((verdict) => verdict.shows_criterion);
        const covered = evidenceIds.length === 0 ? verdicts.length > 0 : evidenceIds.every((id) => verdicts.some((verdict) => verdict.evidence_id === id));
        const shown = value.verdict === 'pass' && allShown && covered;
        return { type: shown ? 'evidence_verified' : 'evidence_rejected', stage_id: stageId, usage };
      }
      if (state === 'integrating') {
        // Revalidation after the rebase (AD-13): blocking findings send the Task back; a pass or non-blocking
        // verdict goes to the Integration hook, which fast-forwards `main` before `merged`.
        if (value.verdict !== 'blocking') return undefined;
        return { type: 'rebase_or_revalidation_failed', stage_id: stageId, reason: 'validator', detail: findingsDetail(value), usage };
      }
      const type = value.verdict === 'pass' ? 'pass' : value.verdict === 'blocking' ? 'blocking_findings' : 'nonblocking_findings';
      return { type, stage_id: stageId, usage };
    }
    case 'triage': {
      const value = output as TriageOutput;
      if (value.decision === 'rerun') return { type: 'rerun', stage_id: stageId, reason: value.reason, usage };
      if (value.decision === 'park') return { type: 'parked', stage_id: stageId, reason: value.reason, usage };
      return { type: 'reason_written', stage_id: stageId, reason: value.reason, usage };
    }
    default:
      return undefined;
  }
}

/** The blocking findings of a Validator verdict on one line each, `AC1: note`; every finding when none blocks. */
export function findingsDetail(output: ValidatorOutput): string {
  const blocking = output.findings.filter((finding) => finding.blocking);
  const shown = blocking.length > 0 ? blocking : output.findings;
  return shown.length === 0 ? 'blocking verdict with no findings' : shown.map((finding) => `${finding.criterion_id}: ${finding.note}`).join('\n');
}

/**
 * The `start_stage` and `cancel_stage` handlers (AD-3, AD-4, AD-6): resolve the Role Config, render
 * the brief, launch one `claude -p` through the `AgentRunner`, report `stage_started`, and map the
 * typed output to exactly one event. A launch that fails applies `stage_failed(launch)` itself.
 * Changes Task state only through the Coordinator.
 */
export class Stages {
  readonly #options: StagesOptions;
  readonly #log: Log;
  readonly #live = new Map<string, Live>();
  readonly #hooks = new Map<string, OutputHook>();
  #stopped = false;

  constructor(options: StagesOptions) {
    this.#options = options;
    this.#log = options.log ?? silentLog;
  }

  /** Registers the output hook of `role`, replacing an earlier one. */
  setOutputHook(role: string, hook: OutputHook): void {
    this.#hooks.set(role, hook);
  }

  /** Ids of the Stages running in this process. */
  running(): string[] {
    return [...this.#live.keys()];
  }

  /** Runs told to stop whose work has not finished; the worktree is theirs until `done` (retro R9, R10). */
  stopping(): StoppingRun[] {
    return [...this.#live].flatMap(([stage_id, live]) => (live.controller.signal.aborted ? [{ stage_id, done: live.done }] : []));
  }

  /** `data/stages/<stage_id>.jsonl`. */
  transcriptPath(stageId: string): string {
    return join(this.#options.dataDir, 'stages', `${stageId}.jsonl`);
  }

  /** The `start_stage` handler: resolves once the attempt is running (or has failed to launch). */
  async startStage(effect: EffectOf<'start_stage'>): Promise<void> {
    const { store } = this.#options;
    const stage = store.getStage(effect.stage_id);
    const fields = { task_id: effect.task_id, stage_id: effect.stage_id, role: effect.role, attempt: effect.attempt };
    if (this.#stopped) {
      // Shutting down: the row stays `starting` and boot recovery relaunches it (AD-18).
      this.#log.info({ event: 'stage_launch_skipped', ...fields, status: 'shutdown' }, 'stage_launch_skipped');
      return;
    }
    if (stage?.status !== 'starting') {
      this.#log.info({ event: 'stage_launch_skipped', ...fields, status: stage?.status ?? null }, 'stage_launch_skipped');
      return;
    }
    const task = store.getTask(effect.task_id);
    if (task === undefined) {
      throw new Error(`task ${effect.task_id} does not exist`);
    }
    let launch: Launch;
    try {
      launch = await this.#prepare(task, stage);
    } catch (error) {
      await this.#fail(task.id, stage.id, LAUNCH, error);
      return;
    }
    // The Coordinator may have ended the Stage while the launch was prepared (pause, cancel).
    if (this.#stopped || store.getStage(stage.id)?.status !== 'starting') {
      const status = this.#stopped ? 'shutdown' : (store.getStage(stage.id)?.status ?? null);
      this.#log.info({ event: 'stage_launch_skipped', ...fields, status }, 'stage_launch_skipped');
      return;
    }

    const controller = new AbortController();
    let markLaunched!: () => void;
    const launched = new Promise<void>((resolveLaunched) => {
      markLaunched = resolveLaunched;
    });
    let started: Promise<unknown> = Promise.resolve();
    const run = this.#options.runner.run(
      {
        ...launch.spec,
        onStarted: () => {
          // Enqueued synchronously, so it is applied before any result of this attempt.
          started = this.#options.coordinator.applyEvent(task.id, { type: 'stage_started', stage_id: stage.id }).catch((error: unknown) => {
            this.#log.error({ event: 'stage_started_failed', ...fields, error: errorText(error) }, 'stage_started_failed');
          });
          markLaunched();
        },
      },
      controller.signal,
    );
    const done = run
      .then(
        async (result) => {
          await started;
          if (controller.signal.aborted) {
            this.#log.info({ event: 'stage_stopped', ...fields, outcome: result.outcome }, 'stage_stopped');
            return;
          }
          if (result.outcome === 'failed') {
            this.#log.warn({ event: 'stage_attempt_failed', ...fields, reason: result.reason, detail: result.detail }, 'stage_attempt_failed');
            // AD-4's detail is the exit/signal line or the failing output path; a timeout or max turns has none.
            const detail = result.reason === 'timeout' || result.reason === 'max_turns' ? undefined : oneLineDetail(result.detail);
            await this.#options.coordinator.applyEvent(task.id, {
              type: 'stage_failed',
              stage_id: stage.id,
              reason: result.reason,
              ...(detail === undefined ? {} : { detail }),
              usage: result.usage,
            });
            return;
          }
          await this.#deliver(stage, launch.schema, result.output, result.usage, fields);
        },
        (error: unknown) => this.#fail(task.id, stage.id, LAUNCH, error),
      )
      .catch(async (error: unknown) => {
        this.#log.error({ event: 'stage_result_failed', ...fields, error: errorText(error) }, 'stage_result_failed');
        // A Stage the Coordinator ended meanwhile is not stalled.
        if (controller.signal.aborted) return;
        await reportStalled(this.#options.coordinator, this.#log, task.id, stage.id, error);
      })
      .finally(() => {
        this.#live.delete(stage.id);
        markLaunched();
      });
    this.#live.set(stage.id, { controller, done });
    await launched;
    await started;
  }

  /** The `cancel_stage` handler: the row is already `cancelled`; signal the process, apply nothing. */
  cancelStage(effect: EffectOf<'cancel_stage'>): void {
    const live = this.#live.get(effect.stage_id);
    this.#log.info({ event: 'stage_cancel', task_id: effect.task_id, stage_id: effect.stage_id, reason: effect.reason, running: live !== undefined }, 'stage_cancel');
    live?.controller.abort(effect.reason);
  }

  /** Stops every running Stage without applying any event; boot recovery fails them `restart` (AD-18). */
  async stop(): Promise<void> {
    this.#stopped = true;
    const live = [...this.#live.values()];
    for (const entry of live) entry.controller.abort('shutdown');
    await Promise.allSettled(live.map((entry) => entry.done));
  }

  async #deliver(stage: Stage, schema: OutputSchemaName, result: unknown, usage: StageUsage | null, fields: Record<string, unknown>): Promise<void> {
    const task = this.#options.store.getTask(stage.task_id);
    if (task === undefined) return;
    const output = schema === 'validator' && task.state === 'verifying' ? this.#withoutPriorVerdicts(task, result as ValidatorOutput) : result;
    const evidenceIds = task.state === 'verifying' ? this.#roundRows(task).map((row) => row.id) : [];
    let event = eventForOutput(schema, task.state, output, stage.id, usage, evidenceIds);
    let rows: EventRows | undefined;
    if (event === undefined) {
      const hook = this.#hooks.get(stage.role);
      try {
        const result = hook === undefined ? undefined : await hook({ task, stage, output, usage });
        if (result !== undefined && 'rows' in result) {
          event = result.event;
          rows = result.rows;
        } else {
          event = result;
        }
      } catch (error) {
        this.#log.error({ event: 'stage_output_hook_failed', ...fields, error: errorText(error) }, 'stage_output_hook_failed');
        event = undefined;
      }
    }
    if (event === undefined) {
      this.#log.warn({ event: 'stage_output_unhandled', ...fields, output_schema: schema }, 'stage_output_unhandled');
      await this.#options.coordinator.applyEvent(task.id, { type: 'stage_failed', stage_id: stage.id, reason: UNHANDLED_OUTPUT, usage });
      return;
    }
    const { store } = this.#options;
    const hookRows = rows;
    const parked = event.type === 'parked';
    // The output is stored with the event it mapped to, only when that event applies (AD-3, AD-21).
    await this.#options.coordinator.applyEvent(task.id, event, (t) => {
      store.setStageOutput(stage.id, output);
      hookRows?.(t);
      // `park` parks the lap's non-blocking findings unless a spent budget or a blocked Implementer turned it into `stuck` (AD-3).
      if (parked && store.getTask(t.id)?.state === 'evidencing') {
        // `criterion_id` as `AC<n>` when it names a live criterion; a repeat of a parked finding is skipped by the store (spec 1-17).
        const live = activeCriteria(store.criteriaOf(t.id)).map((criterion) => criterion.ac_no);
        const findings = (lastLapOf(store.stagesOfTask(t.id), stage.id, store.stageEventsOfTask(t.id))?.nonblocking ?? []).map((finding) => ({
          criterion_id: normalizeCriterionId(finding.criterion_id, live),
          note: finding.note,
        }));
        if (findings.length > 0) store.insertParkedFindings(t.id, stage.id, findings, (this.#options.clock ?? systemClock).now().toISOString());
      }
    });
  }

  /** The Evidence-mode output without verdicts on the previous Review's Evidence, which the brief lists only to compare with. */
  #withoutPriorVerdicts(task: Task, output: ValidatorOutput): ValidatorOutput {
    const { evidence } = this.#options;
    if (evidence === undefined || output.evidence_verdicts === undefined) return output;
    const prior = new Set(priorRows(evidence, task).map((row) => row.id));
    return { ...output, evidence_verdicts: output.evidence_verdicts.filter((verdict) => !prior.has(verdict.evidence_id)) };
  }

  /** The current rows of the round being produced (`review_round + 1`, AD-16). */
  #roundRows(task: Task): EvidenceRow[] {
    const evidence = this.#options.evidence;
    return evidence === undefined ? [] : currentRows(evidence.evidenceOf(task.id, task.review_round + 1));
  }

  async #fail(taskId: string, stageId: string, reason: string, error: unknown): Promise<void> {
    this.#log.error({ event: 'stage_launch_failed', task_id: taskId, stage_id: stageId, reason, error: errorText(error) }, 'stage_launch_failed');
    const detail = oneLineDetail(errorText(error));
    await this.#options.coordinator.applyEvent(taskId, { type: 'stage_failed', stage_id: stageId, reason, ...(detail === undefined ? {} : { detail }) });
  }

  /** Resolves the Role Config, stores its `retries`, materializes its files and builds the launch. */
  async #prepare(task: Task, stage: Stage): Promise<Launch> {
    const options = this.#options;
    const project = options.store.getProject(task.project_id);
    if (project === undefined) {
      throw new Error(`project ${task.project_id} does not exist`);
    }
    const configSha = task.config_sha;
    const resolved = await options.resolver.resolve(
      stage.role,
      configSha === null ? undefined : (path) => options.repo.readFile(project.name, configSha, path),
    );
    const config = options.config();
    const limits = roleLimits(stage.role, resolved.config, Object.hasOwn(config.roles, stage.role) ? config.roles[stage.role] : undefined);
    await options.coordinator.setStageRetries(stage.id, limits.retries);

    const cwd = this.#cwd(project, task, stage.role);
    if (stage.role !== INTAKE_ROLE && options.prepareWorkspace !== undefined) await options.prepareWorkspace(task, stage, cwd);
    if (!existsSync(cwd)) {
      throw new Error(`the working directory ${cwd} does not exist`);
    }
    // An Intake Stage keeps the draft environment even on a numbered draft (spec 1-14b): it has no worktree,
    // no Evidence and no Branch yet.
    const taskNo = stage.role === INTAKE_ROLE ? null : task.task_no;
    const prior = priorDir(options.dataDir, project.name, taskNo);
    // Rebuilt before every launch of a numbered Task: the previous Review round's Evidence (AD-7).
    if (taskNo !== null && options.evidence !== undefined) await buildPrior(options.evidence, prior, task);
    // Real paths, as claude sees them: rules on a symlinked home (macOS /var → /private/var) would never match.
    const realCwd = realPath(cwd);
    const vars: RoleVars = {
      ANTIPOD_HOME: realPath(options.home),
      WORKTREE: realCwd,
      ANTIPOD_PRIOR: realPath(prior),
      EVIDENCE_DIR: realPath(join(options.dataDir, taskNo === null ? join('evidence', project.name, '_draft') : evidenceTaskDir(project.name, taskNo))),
      OTHER_WORKTREES: this.#otherWorktrees(realCwd),
    };
    const files = await options.resolver.materialize(resolved, join(options.dataDir, 'stages', stage.id, 'role'), vars);
    const schema = resolved.config.output_schema;
    return {
      schema,
      spec: {
        stageId: stage.id,
        cwd,
        prompt: renderBrief(
          task,
          stage,
          limits,
          stage.role === INTAKE_ROLE ? await this.#intakeBrief(project, task) : this.#loopBrief(task, stage, project, await this.#demoStep(project, task, stage.role)),
        ),
        transcriptPath: this.transcriptPath(stage.id),
        outputSchema: OUTPUT_SCHEMAS[schema],
        settingsPath: files.settingsPath,
        mcpConfigPath: files.mcpConfigPath,
        systemPromptPath: files.systemPromptPath,
        permissionMode: resolved.config.permission_mode,
        maxTurns: limits.max_turns,
        timeoutMs: limits.timeout_ms,
        auth: config.agent.auth,
        env: this.#env(stage, taskNo, prior, config.agent.auth),
      },
    };
  }

  /** The Recipe at `config_sha` (AD-22), or undefined, with one notice per commit, when it cannot be read or is invalid (retro A7). */
  async #recipe(project: Project, task: Task): Promise<Recipe | undefined> {
    if (task.config_sha === null) return undefined;
    const recipe = await readRecipe(this.#options.repo, project.name, task.config_sha);
    if (recipe.ok) return recipe.recipe;
    await reportRecipe(this.#options.coordinator, this.#log, project.id, task.config_sha, recipe.reason);
    return undefined;
  }

  /** For the Evidence Producer, the step of the Recipe's `demo`, or null when it declares none (Owner decision 2026-11-30). */
  async #demoStep(project: Project, task: Task, role: string): Promise<string | null | undefined> {
    if (role !== EVIDENCE_PRODUCER_ROLE) return undefined;
    return (await this.#recipe(project, task))?.demo?.step ?? null;
  }

  /**
   * What the Intake brief is rendered from, all rows (AD-4, AD-21): the source, the current contract,
   * the questions, the last `intake.context_messages` Owner and bot messages, and the Evidence kinds of
   * the Recipe at `config_sha` (CAP-4). For a scratch draft also the Task its message is about, with its state
   * and how it was chosen, or else the open Tasks of the Project; and on a rerun the question and its answer.
   */
  async #intakeBrief(project: Project, task: Task): Promise<IntakeBrief> {
    const { store } = this.#options;
    const evidenceKinds: readonly string[] = (await this.#recipe(project, task))?.evidence_kinds ?? EVIDENCE_KINDS;
    const messages = store.intakeMessagesOf(task.id);
    const [source, ...rest] = messages;
    const limit = this.#options.config().intake?.context_messages ?? DEFAULT_CONTEXT_MESSAGES;
    const contract = store.latestContract(task.id);
    const from = messageSource(store, task.id);
    const target = from.target === undefined ? undefined : store.getTask(from.target);
    const numbered = target !== undefined && target.task_no !== null;
    // Only an Owner message may be about an open Task; an inbox file is a request for work.
    const open =
      contract !== undefined || numbered || source?.sender !== 'owner'
        ? []
        : shownCandidates(store.tasksInStates(TASK_STATES.filter((state) => !TERMINAL_STATES.includes(state))).filter((t) => t.project_id === project.id && t.id !== task.id));
    return {
      ...(!numbered
        ? {}
        : {
            target: {
              taskNo: target.task_no!,
              title: target.title ?? null,
              state: target.state,
              resumeState: target.resume_state,
              origin: from.origin ?? null,
              criteria: activeCriteria(sortedCriteria(store.criteriaOf(target.id))),
            },
          }),
      ...(open.length === 0 ? {} : { openTasks: open.map((t) => ({ taskNo: t.task_no!, title: t.title ?? null, state: t.state })) }),
      ...(from.answer === undefined ? {} : { answer: from.answer }),
      ...promotedOf(store, task),
      draftId: task.id,
      title: task.title ?? null,
      evidenceKinds,
      source,
      contract,
      criteria: sortedCriteria(store.criteriaOf(task.id)),
      questions: store.questionsOf(task.id),
      messages: limit === 0 ? [] : rest.slice(-limit),
    };
  }

  /** What a loop Role's brief is rendered from, all rows (AD-4, AD-21). */
  #loopBrief(task: Task, stage: Stage, project: Project, demoStep: string | null | undefined): LoopBrief {
    const { store, evidence, dataDir } = this.#options;
    const stages = store.stagesOfTask(task.id);
    const events = store.stageEventsOfTask(task.id);
    const title = task.title ?? null;
    const lastLap = lastLapOf(stages, stage.id, events);
    const cause = stage.role === 'triage' ? triageCause(events) : undefined;
    const round = this.#roundRows(task);
    const line = (row: EvidenceRow): EvidenceLine => ({
      id: row.id,
      criterion_id: row.criterion_id,
      kind: row.kind,
      caption: row.caption,
      degraded: row.degraded,
      before_of: row.before_of,
      file: realPath(join(dataDir, row.path)),
    });
    const refusal = stage.role === EVIDENCE_PRODUCER_ROLE ? evidenceRefusalOf(events, stages) : undefined;
    const rejected = refusal?.evidenceRejected ?? lastLap?.evidenceRejected;
    const correction = correctionOf(events);
    const ownPrior = task.task_no === null ? undefined : realPath(priorDir(dataDir, project.name, task.task_no));
    return {
      verifying: task.state === 'verifying',
      evidence: task.state === 'verifying' ? round.map(line) : [],
      prior:
        evidence === undefined || ownPrior === undefined
          ? []
          : priorRows(evidence, task).map((row) => ({
              evidence_id: row.id,
              criterion_id: row.criterion_id,
              kind: row.kind,
              caption: row.caption,
              degraded: row.degraded,
              file: join(ownPrior, evidenceFileName(row)),
            })),
      ...(ownPrior === undefined ? {} : { priorDir: ownPrior }),
      ...(correction === undefined ? {} : { correction }),
      ...(refusal === undefined ? {} : { refusal }),
      ...(rejected === undefined ? {} : { rejected: rejectedEvidence(rejected, round) }),
      role: stage.role,
      title,
      goal: store.latestContract(task.id)?.goal ?? null,
      branch: task.task_no === null ? null : branchName(task.task_no, task.slug ?? slugOf(title ?? 'task')),
      criteria: activeCriteria(sortedCriteria(store.criteriaOf(task.id))),
      ...(lastLap === undefined ? {} : { lastLap }),
      laps: lapsOf(stages),
      parked: store.parkedFindings(task.id).filter((finding) => finding.status === 'open'),
      budget: { used: task.budget_used, limit: task.budget_limit },
      budgetSpent: cause === 'budget_spent',
      blocked: cause === 'implementer_blocked',
      ...(demoStep === undefined ? {} : { demoStep }),
      ...(task.kind === 'bootstrap' ? { bootstrap: true } : {}),
    };
  }

  /** The Task worktree, or the Project's `_main` checkout for Intake (AD-4, AD-5). */
  #cwd(project: Project, task: Task, role: string): string {
    const base = join(this.#options.dataDir, 'worktrees', project.name);
    if (role === INTAKE_ROLE) return join(base, '_main');
    if (task.task_no === null) {
      throw new Error(`a ${role} Stage needs a Task number and a worktree`);
    }
    return join(base, String(task.task_no));
  }

  /** Every worktree directory of every Project but `own`. */
  #otherWorktrees(own: string): string[] {
    const root = join(this.#options.dataDir, 'worktrees');
    const dirs: string[] = [];
    const list = (dir: string): string[] => {
      try {
        return readdirSync(dir, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name);
      } catch {
        return [];
      }
    };
    for (const project of list(root)) {
      for (const tree of list(join(root, project))) {
        const dir = realPath(join(root, project, tree));
        if (dir !== own) dirs.push(dir);
      }
    }
    return dirs;
  }

  /**
   * The whole Stage env (AD-6, AD-14): `PATH` with `run/bin` first, `HOME`, `LANG`, `TMPDIR`,
   * `ANTIPOD_HOME`, `ANTIPOD_STAGE_ID`, `GIT_EDITOR=true`, the step contract's `ANTIPOD_TASK` and `ANTIPOD_PRIOR` (AD-7),
   * and in api-key mode `ANTHROPIC_API_KEY`. No other daemon variable and no secret.
   */
  #env(stage: Stage, taskNo: number | null, prior: string, auth: AgentAuth): Record<string, string> {
    const base = this.#options.baseEnv ?? process.env;
    const env: Record<string, string> = {};
    const path = base['PATH'];
    env['PATH'] = path === undefined || path === '' ? this.#options.runBin : `${this.#options.runBin}:${path}`;
    for (const key of STAGE_ENV_PASSTHROUGH) {
      const value = base[key];
      if (value !== undefined) env[key] = value;
    }
    env['ANTIPOD_HOME'] = this.#options.home;
    env['ANTIPOD_STAGE_ID'] = stage.id;
    // No git command a Stage runs ever waits on an editor: a rebase `--continue` keeps its message (spec 1-12).
    env['GIT_EDITOR'] = 'true';
    if (taskNo !== null) {
      env['ANTIPOD_TASK'] = String(taskNo);
      env['ANTIPOD_PRIOR'] = prior;
    }
    if (auth === 'api-key') {
      const key = readInstanceSecrets(this.#options.secretsDir)['ANTHROPIC_API_KEY'];
      if (key === undefined || key === '') {
        throw new Error('agent.auth is api-key but ANTHROPIC_API_KEY is not set in secrets/antipod.env');
      }
      env['ANTHROPIC_API_KEY'] = key;
    }
    return env;
  }
}

/** `path` with symlinks resolved; a path that does not exist yet keeps its missing tail on its real parent. */
export function realPath(path: string): string {
  if (existsSync(path)) return realpathSync(path);
  const parent = dirname(path);
  return parent === path ? path : join(realPath(parent), basename(path));
}

/** The rows an Intake brief is rendered from (AD-4). */
export interface IntakeBrief {
  draftId: string;
  title: string | null;
  evidenceKinds: readonly string[];
  /** The message or inbox file the draft came from. */
  source: IntakeMessageRow | undefined;
  contract: ContractRow | undefined;
  criteria: readonly CriterionRow[];
  questions: readonly DraftQuestionRow[];
  /** The latest Owner and bot messages after the source, oldest first. */
  messages: readonly IntakeMessageRow[];
  /** The Task the source is about (spec 1-14c): its state, how it was chosen (`TARGET_ORIGIN`), its active criteria. */
  target?: { taskNo: number; title: string | null; state: TaskState; resumeState?: TaskState | null; origin: string | null; criteria: readonly CriterionRow[] };
  /** With no target: the open numbered Tasks of the Project, newest first, at most 8 (spec 1-14c). */
  openTasks?: ReadonlyArray<{ taskNo: number; title: string | null; state: TaskState }>;
  /** On a rerun: the clarifying question Intake asked and the Owner's answer. */
  answer?: { question: string; answer: string };
  /** A draft promoted from a Parking Lot finding (spec 1-17): its source Task, the criterion it names when live, its note. */
  promoted?: { taskNo: number | null; title: string | null; pNo: number; criterion?: { acNo: number; text: string }; note: string };
}

/** The `promoted` part of an Intake brief, for a draft with `source_finding_id`; none otherwise. */
function promotedOf(store: Pick<Store, 'parkedFinding' | 'getTask' | 'criteriaOf'>, task: Task): { promoted?: NonNullable<IntakeBrief['promoted']> } {
  if (task.source_finding_id == null) return {};
  const finding = store.parkedFinding(task.source_finding_id);
  const source = finding === undefined ? undefined : store.getTask(finding.task_id);
  if (finding === undefined || source === undefined) return {};
  const match = /^AC(\d+)$/.exec(finding.criterion_id);
  const criterion = match === null ? undefined : activeCriteria(store.criteriaOf(source.id)).find((row) => row.ac_no === Number(match[1]));
  return {
    promoted: {
      taskNo: source.task_no,
      title: source.title ?? null,
      pNo: finding.p_no,
      ...(criterion === undefined ? {} : { criterion: { acNo: criterion.ac_no, text: criterion.text } }),
      note: finding.note,
    },
  };
}

/** How the brief says the target was chosen, by `TARGET_ORIGIN`. */
function targetOrigin(origin: string | null, taskNo: number, inReview: boolean): string {
  if (origin === 'reply:correction_prompt') return `The Owner sent the source as a reply to "What should change on #${taskNo}?"${inReview ? ' after reviewing it' : ''}.`;
  if (origin === 'reply:review_card' || origin === 'reply:review') return `The Owner sent the source as a reply to #${taskNo}'s Review.`;
  if (origin === 'reply:stuck_card') return `The Owner sent the source as a reply to #${taskNo}'s Stuck card ("Or reply to amend or drop a criterion.").`;
  if (origin === 'number') return `The source names #${taskNo}.`;
  if (origin === 'answer') return `The Owner picked #${taskNo} in answer to your question.`;
  return `The Owner sent the source as a reply to a message about #${taskNo}.`;
}

const SENDER_LABEL = { owner: 'Owner', bot: 'Antipode', inbox: 'Inbox file' } as const;

/** The Intake part of the brief: everything Intake reads, from rows only (AD-4, AD-21). */
export function renderIntakeBrief(brief: IntakeBrief): string {
  const lines = [
    '## Intake',
    '',
    `This draft's id is \`${brief.draftId}\`. The Project can produce these Evidence kinds: ${brief.evidenceKinds.join(', ')}.`,
    'Propose `required_evidence` only from that list. When the Owner asks for something no kind can show, give the closest kind',
    'and set `infeasible` to what was asked for and what you propose instead.',
    '',
  ];
  if (brief.source !== undefined) {
    lines.push(`### Source (${SENDER_LABEL[brief.source.sender]})`, '', brief.source.text, '');
  }
  const promoted = brief.promoted;
  if (promoted !== undefined) {
    const source = `#${promoted.taskNo ?? '?'}${promoted.title === null ? '' : ` ${promoted.title}`}`;
    lines.push('### Promoted finding', '', `The Owner promoted P${promoted.pNo} from the Parking Lot of ${source} to a Task of its own.`);
    if (promoted.criterion !== undefined) lines.push(`It was found against #${promoted.taskNo ?? '?'}'s AC${promoted.criterion.acNo}: ${promoted.criterion.text}`);
    lines.push(`Finding: ${promoted.note}`, '');
    if (brief.contract === undefined) lines.push('Draft it as a new Task: return exactly one `new_draft` and nothing else. Any other output drops the draft.', '');
  }
  const target = brief.target;
  if (target !== undefined) {
    lines.push(`### Target Task #${target.taskNo}`, '', targetOrigin(target.origin, target.taskNo, target.state === 'in_review' || (target.state === 'paused' && target.resumeState === 'in_review')));
    if (target.title !== null) lines.push(`Title: ${target.title}`);
    const paused = target.state === 'paused' && target.resumeState != null ? ` (paused while ${target.resumeState})` : '';
    const words = STATE_WORDS[target.state] === target.state ? '' : `, ${STATE_WORDS[target.state]}`;
    lines.push(`State: ${target.state}${paused}${words}`);
    lines.push('', ...criteriaLines(target.criteria), '');
  }
  if (brief.openTasks !== undefined && brief.openTasks.length > 0) {
    lines.push('### Open Tasks', '', ...brief.openTasks.map((t) => `- #${t.taskNo}${t.title === null ? '' : ` ${t.title}`} · ${t.state}`), '');
  }
  if (brief.answer !== undefined) {
    lines.push('### Your question', '', `You asked: ${brief.answer.question}`, `The Owner answered: ${brief.answer.answer}`, 'Act on the answer; do not ask again.', '');
  }
  if (brief.contract !== undefined) {
    lines.push(`### Current draft (version ${brief.contract.version})`, '');
    if (brief.title !== null) lines.push(`Title: ${brief.title}`);
    lines.push(`Goal: ${brief.contract.goal}`, '');
    for (const criterion of brief.criteria) {
      const flags = criterion.status === 'dropped' ? ' (dropped)' : criterion.infeasible_wanted === null ? '' : ` (can't evidence ${criterion.infeasible_wanted})`;
      lines.push(`- AC${criterion.ac_no} [${criterion.required_evidence}]${flags}: ${criterion.text}`);
    }
    lines.push('');
  }
  const answered = brief.questions.filter((question) => question.answer !== null);
  const open = brief.questions.filter((question) => question.answer === null);
  if (answered.length > 0) {
    lines.push('### Answered questions', '', ...answered.map((question) => `- Q${question.q_no} ${question.text} → ${question.answer}`), '');
  }
  if (open.length > 0) {
    lines.push('### Unanswered questions', '', ...open.map((question) => `- Q${question.q_no} ${question.text}`), '');
  }
  if (brief.messages.length > 0) {
    lines.push('### Recent messages', '', ...brief.messages.map((message) => `- ${SENDER_LABEL[message.sender]}: ${message.text}`), '');
  }
  lines.push('### What to return', '');
  const amend = (task: string) =>
    `- A change to the criteria (add, drop or rewrite one): one \`amendment\` with \`task\` ${task}, \`criteria\` the whole revised set (give \`ac\` for every criterion you keep; \`required_evidence\` only from the kinds above) and \`changes\`, one short line for the Owner such as "Drop AC2".`;
  const stop = (task: string) => `- Stopping the Task: one \`cancel\` with \`task\` ${task}.`;
  const split = '- With an `amendment` or a `cancel`, work the Owner wants as a separate Task: one `new_draft` alongside it.';
  if (target !== undefined) {
    if (target.state === 'in_review') {
      lines.push(`- A change that keeps these criteria: one \`correction\` with \`task\` ${target.taskNo} and \`note\`, the change in one or two sentences for the Implementer.`);
    }
    lines.push(amend(String(target.taskNo)), stop(String(target.taskNo)), split);
    if (brief.answer === undefined) {
      lines.push('- When you cannot tell which criteria the Owner means: a `question` with one quick answer per candidate (`AC1`, `AC2`), and one `not_actionable` instruction.');
    }
  } else {
    lines.push(
      brief.contract === undefined
        ? '- A request for work: one `new_draft` with a short title, the goal, numbered criteria and at most two questions (quick answers when the answer is closed).'
        : `- A revision of this draft: one \`new_draft\` with the whole revised contract; give \`ac\` for every criterion you keep. Answers to the questions go in a \`draft_reply\` with \`draft_id\` \`${brief.draftId}\`.`,
    );
    if (brief.openTasks !== undefined && brief.openTasks.length > 0) {
      lines.push(amend('the number of the Open Task it is about'), stop('that number'), split);
      if (brief.answer === undefined) {
        lines.push('- When the source is about one of the Open Tasks but you cannot tell which: a `question` with one quick answer per candidate, written `#n title`, and one `not_actionable` instruction.');
      }
    }
  }
  lines.push('- Nothing to do: one `not_actionable` with the reason.', '');
  return lines.join('\n');
}

/** The rows a loop Role's brief is rendered from (AD-4, AD-21). */
export interface LoopBrief {
  role: string;
  title: string | null;
  goal: string | null;
  /** `antipod/<task_no>-<slug>`; null before the Task has a number. */
  branch: string | null;
  /** Active criteria, `AC<n>` order. */
  criteria: readonly CriterionRow[];
  /** What ended the previous lap; absent before the first one. */
  lastLap?: LastLap;
  laps: readonly Lap[];
  /** Open Parking Lot findings. */
  parked: readonly ParkedFinding[];
  budget: { used: number; limit: number };
  /** A Triage deciding on a spent Iteration Budget (AD-3). */
  budgetSpent: boolean;
  /** A Triage deciding on a blocked Implementer: its `park` stops the Task like `stuck` (AD-3). */
  blocked: boolean;
  /** A Validator in Evidence mode (state `verifying`). */
  verifying?: boolean;
  /** The round's current Evidence rows, for the Validator in Evidence mode. */
  evidence?: readonly EvidenceLine[];
  /** `prior/index.json`: the previous Review round's Evidence (AD-7); empty in round 1. */
  prior?: readonly PriorEntry[];
  /** The real path of `ANTIPOD_PRIOR`. */
  priorDir?: string;
  /** The Owner's Correction this round answers, until the next Review: for the Evidence Producer and the Evidence-mode Validator (AD-8). */
  correction?: string;
  /** For the Evidence Producer: why the Task's latest Evidence was refused, if it was. */
  refusal?: EvidenceRefusal;
  /** Each Evidence artifact the last Evidence-mode Validator did not accept, with its note. */
  rejected?: readonly RejectedEvidence[];
  /** For the Evidence Producer: the Recipe's `demo` step, or null when the Recipe declares no Demo. */
  demoStep?: string | null;
  /** A bootstrap Task (AD-13): the Implementer makes one small visible change and nothing else. */
  bootstrap?: boolean;
}

/** One current Evidence row as the Evidence-mode brief lists it. */
export interface EvidenceLine {
  id: string;
  /** `AC<n>`. */
  criterion_id: string;
  kind: string;
  caption: string;
  degraded: string | null;
  /** The `evidence_id` of the before image this artifact is the after of. */
  before_of: string | null;
  /** Absolute real path of the file. */
  file: string;
}

export interface PriorEntry {
  evidence_id: string;
  criterion_id: string;
  kind: string;
  caption: string;
  degraded: string | null;
  /** Absolute path of its copy in `ANTIPOD_PRIOR`. */
  file: string;
}

export interface RejectedEvidence {
  evidence_id: string;
  /** `AC<n>` when the row is known. */
  criterion_id: string | null;
  note: string;
}

/** The note of an artifact the Validator gave no verdict for. */
export const NO_VERDICT_NOTE = 'the Validator gave no verdict for it';

/**
 * What the Implementer reads of a rejection (AD-8): every verdict that did not show its criterion, and
 * every current row of the round that got no verdict.
 */
export function rejectedEvidence(output: ValidatorOutput, rows: readonly EvidenceRow[]): RejectedEvidence[] {
  const criterion = new Map(rows.map((row) => [row.id, row.criterion_id]));
  const verdicts = output.evidence_verdicts ?? [];
  const lines: RejectedEvidence[] = verdicts
    .filter((verdict) => !verdict.shows_criterion)
    .map((verdict) => ({ evidence_id: verdict.evidence_id, criterion_id: criterion.get(verdict.evidence_id) ?? null, note: verdict.note }));
  for (const row of rows) {
    if (!verdicts.some((verdict) => verdict.evidence_id === row.id)) lines.push({ evidence_id: row.id, criterion_id: row.criterion_id, note: NO_VERDICT_NOTE });
  }
  return lines;
}

function criteriaLines(criteria: readonly CriterionRow[]): string[] {
  if (criteria.length === 0) return ['(no active criteria)'];
  return criteria.map((criterion) => `- AC${criterion.ac_no} [${criterion.required_evidence}]: ${criterion.text}`);
}

function findingLines(findings: ReadonlyArray<{ criterion_id: string; note: string }>): string[] {
  return findings.map((finding) => `- ${finding.criterion_id}: ${finding.note}`);
}

/** A code fence longer than any backtick run in `text`, so the text cannot close it early. */
export function fenceFor(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  return '`'.repeat(Math.max(3, longest + 1));
}

/** The last lap's blocking findings and failed test, as the Implementer and Triage briefs show them. */
function failureLines(lap: LastLap): string[] {
  const lines: string[] = [];
  if (lap.blocking.length > 0) lines.push('Blocking findings of the Validator:', ...findingLines(lap.blocking), '');
  if (lap.testFailure !== undefined) {
    const how = lap.testFailure.outcome === 'timeout' ? 'timed out' : `exited ${lap.testFailure.exit_code}`;
    const tail = lap.testFailure.log_tail ?? '';
    const fence = fenceFor(tail);
    lines.push(`The Recipe \`test\` step ${how}. The tail of its log:`, '', fence, tail, fence, '');
  }
  return lines;
}

/**
 * Integration after Accept failed (AD-13): the reason and its detail; for a conflict, how to rebase the
 * Branch with the narrow rebase permissions the Implementer has (Owner decision 2026-12-03).
 */
function integrationLines(note: IntegrationFailureNote): string[] {
  const head = `Integration after Accept failed (${note.reason})`;
  const lines = note.detail.includes('\n')
    ? [`${head}:`, '', fenceFor(note.detail), note.detail, fenceFor(note.detail), '']
    : [`${head}: ${note.detail}`, ''];
  if (note.reason === 'conflict') {
    lines.push(
      'Your Branch conflicts with `main`. Run `git rebase origin/main`, resolve each stop (edit the files, `git add` them),',
      'and finish with `git rebase --continue`. `git rebase --skip` and `git rebase --abort` are allowed too; nothing else rebases.',
      '',
    );
  }
  return lines;
}

/** What the Evidence Producer and Validator lap left for the Implementer (AD-8): a failed ingest or rejected Evidence. */
function evidenceLines(lap: EvidenceRefusal, rejected: readonly RejectedEvidence[] | undefined): string[] {
  const lines: string[] = [];
  if (lap.evidenceMissing !== undefined) lines.push(`The Evidence Producer's output was refused: ${lap.evidenceMissing}`, '');
  const output = lap.evidenceRejected;
  if (output !== undefined) {
    const items = rejected ?? rejectedEvidence(output, []);
    lines.push('The Validator rejected the Evidence:');
    if (output.verdict !== 'pass') lines.push(`- verdict: ${output.verdict}`);
    lines.push(...items.map((item) => `- ${item.evidence_id}${item.criterion_id === null ? '' : ` (${item.criterion_id})`}: ${item.note}`));
    lines.push(...findingLines(output.findings), '');
  }
  return lines;
}

/** One Evidence row of a brief; a caption or reason never breaks out of its line. */
function evidenceLine(id: string, row: Pick<EvidenceLine, 'criterion_id' | 'kind' | 'caption' | 'degraded' | 'file'>, beforeOf: string | null = null): string {
  const flat = (text: string): string => text.trim().replace(/\s+/g, ' ');
  const degraded = row.degraded === null ? '' : ` · degraded: ${flat(row.degraded)}`;
  const before = beforeOf === null ? '' : ` · before_of: ${beforeOf}`;
  return `- ${id} · ${row.criterion_id} · ${row.kind} · ${flat(row.caption)}${degraded}${before} · ${row.file}`;
}

function priorEntryLines(prior: readonly PriorEntry[]): string[] {
  return prior.map((entry) => evidenceLine(entry.evidence_id, entry));
}

/** The Evidence the Owner saw when they asked for the Correction (CAP-28), for the Implementer. */
function reviewedLines(prior: readonly PriorEntry[]): string[] {
  if (prior.length === 0) return [];
  return ['### Previous Evidence', '', 'What the Owner saw in the last Review, before the Correction; open the files it is about.', ...priorEntryLines(prior), ''];
}

/** What counts as before/after Evidence (AD-8, DESIGN `before-after-composite`), as the Producer and the Validator read it. */
const BEFORE_AFTER_FORMS = [
  '- a `composite`;',
  '- or a labelled pair in the same list, the after image with `before_of` naming the before one;',
  '- or, for a video, the new one with `before_of` naming the previous one.',
];

/** What the Evidence Producer must show after a Correction (CAP-22). */
function producerCorrectionLines(correction: string | undefined): string[] {
  if (correction === undefined) return [];
  return [
    '### Correction',
    '',
    `This round answers a Correction from the Owner: ${correction}`,
    '',
    'If it changed something visible, show that before and after against the previous Evidence:',
    ...BEFORE_AFTER_FORMS,
    'Without it the Validator rejects the Evidence.',
    '',
  ];
}

/** What the Evidence-mode Validator must check after a Correction (AD-8, CAP-22). */
function verifierCorrectionLines(correction: string | undefined, prior: readonly PriorEntry[]): string[] {
  if (correction === undefined) return [];
  return [
    '### Correction',
    '',
    `This round answers a Correction from the Owner: ${correction}`,
    '',
    'If it changed something visible, at least one artifact above must show that before and after against the previous Evidence:',
    ...BEFORE_AFTER_FORMS,
    'If none does, report a blocking finding that says what is missing, with verdict `blocking`.',
    'If it changed nothing visible, no before/after is needed.',
    '',
    ...(prior.length === 0 ? [] : ["The previous Review's Evidence, to compare with; give no verdict for it:", ...priorEntryLines(prior), '']),
  ];
}

function priorLines(brief: LoopBrief): string[] {
  const prior = brief.prior ?? [];
  if (prior.length === 0) return ['`ANTIPOD_PRIOR` is empty: this is the first Review round.', ''];
  return [
    `\`ANTIPOD_PRIOR\`${brief.priorDir === undefined ? '' : ` (${brief.priorDir})`} holds the previous Review's Evidence as \`<evidence_id>.<ext>\`, listed in \`prior/index.json\`:`,
    ...priorEntryLines(prior),
    '',
  ];
}

/**
 * The bootstrap's ask (AD-13): it checks the Recipe, not a feature, so the Implementer makes one small change
 * that every declared Evidence kind will show, and nothing else.
 */
function bootstrapLines(criteria: readonly CriterionRow[]): string[] {
  const kinds = [...new Set(criteria.map((criterion) => criterion.required_evidence))].join(', ');
  return [
    '### Bootstrap',
    '',
    `This Task checks that the Project's Recipe produces Evidence (${kinds}); it is never merged.`,
    'Make one small, visible change that every one of those Evidence kinds will show, and nothing else:',
    'no refactoring, no new features, no other files touched.',
    '',
  ];
}

/** What the Evidence Producer is told about the Demo (Owner decision 2026-11-30). */
function demoLines(step: string | null | undefined): string[] {
  if (step === undefined) return [];
  if (step === null) return ['The Recipe declares no Demo: return `demo: null`.', ''];
  return [
    `The Recipe declares a Demo: run \`antipod step ${step}\` and return \`demo\` with the file's \`name\` (relative to that step's`,
    "`ANTIPOD_OUT`) and `what_to_try`, one line on what the Owner should try. Return `demo: null` when this Task changes nothing the",
    'Owner can try. The Demo is not Evidence and needs no criterion.',
    '',
  ];
}

/** The loop part of the brief for the Implementer, Validator, Evidence Producer and Triage Roles (AD-4, AD-21, CAP-19). */
export function renderLoopBrief(brief: LoopBrief): string {
  const lines: string[] = ['## Task', ''];
  if (brief.title !== null) lines.push(`Title: ${brief.title}`);
  if (brief.goal !== null) lines.push(`Goal: ${brief.goal}`);
  if (brief.branch !== null) lines.push(`Branch: \`${brief.branch}\``);
  lines.push('', '### Acceptance criteria', '', ...criteriaLines(brief.criteria), '');
  const lap = brief.lastLap;
  switch (brief.role) {
    case 'implementer': {
      if (brief.bootstrap === true) lines.push(...bootstrapLines(brief.criteria));
      const blocked = lap?.implementer.status === 'blocked';
      const evidence = lap === undefined ? [] : evidenceLines(lap, brief.rejected);
      const corrected = lap?.correction !== undefined || lap?.integration !== undefined;
      if (lap !== undefined && (corrected || blocked || lap.blocking.length > 0 || lap.testFailure !== undefined || lap.triageReason !== undefined || evidence.length > 0)) {
        lines.push('### What the last lap left', '');
        // The Owner reviewed the last Review and asked for this change (CAP-28).
        if (lap.correction !== undefined) lines.push(`Correction from the Owner: ${lap.correction}`, '');
        if (lap.integration !== undefined) lines.push(...integrationLines(lap.integration));
        if (blocked) lines.push(`The previous Implementer reported itself blocked: ${lap.implementer.summary}`, '');
        lines.push(...failureLines(lap));
        if (lap.triageReason !== undefined) lines.push(`Triage's reason: ${lap.triageReason}`, '');
        lines.push(...evidence);
      }
      if (lap?.correction !== undefined) lines.push(...reviewedLines(brief.prior ?? []));
      if (brief.parked.length > 0) {
        lines.push('### Parked findings', '', 'These wait in the Parking Lot for the Owner; do not work on them.', ...brief.parked.map((p) => `- P${p.p_no} ${p.criterion_id}: ${p.note}`), '');
      }
      break;
    }
    case 'validator':
      if (brief.verifying === true) {
        const evidence = brief.evidence ?? [];
        lines.push(
          '### Evidence to judge',
          '',
          'This is Evidence mode. Open each file below and judge whether it shows its criterion; captions are claims, not proof.',
          'Return one `evidence_verdicts` entry per artifact, with its id. Verdict `pass` only when every artifact shows its criterion.',
          '',
        );
        if (evidence.length === 0) lines.push('(no Evidence)');
        for (const row of evidence) lines.push(evidenceLine(row.id, row, row.before_of));
        lines.push('', ...verifierCorrectionLines(brief.correction, brief.prior ?? []));
        break;
      }
      lines.push(
        '### What to judge',
        '',
        'Judge the Branch as it is in this worktree against every criterion above. Read the code and run Recipe steps;',
        'nothing anyone has said about the work counts as a verdict.',
        '',
      );
      if (brief.parked.length > 0) {
        lines.push('### Already parked', '', 'These findings already wait in the Parking Lot for the Owner: do not report them again.', ...brief.parked.map((p) => `- P${p.p_no} ${p.criterion_id}: ${p.note}`), '');
      }
      break;
    case 'evidence-producer':
      lines.push(
        '### What to produce',
        '',
        'At least one artifact for every criterion above, of the kind it requires (a `composite` also counts as a `screenshot` or `render`).',
        brief.bootstrap === true
          ? 'This is a bootstrap: every kind must really be produced, and an artifact marked `degraded` does not stand in for one.'
          : 'If you cannot produce that kind, give the closest one and mark it `degraded` with the reason; unmarked, it is refused.',
        'Each `name` is relative to the `ANTIPOD_OUT`',
        'of a step you ran (`antipod step evidence`); `antipod-evidence ... --out <ANTIPOD_OUT>/<file>` writes there too.',
        'Files are at most 50 MB; videos are .mp4 (or .mov, .m4v) of at most 60 s.',
        '',
        ...priorLines(brief),
        ...producerCorrectionLines(brief.correction),
        ...(brief.refusal === undefined ? [] : ['### Why the last Evidence was refused', '', ...evidenceLines(brief.refusal, brief.rejected)]),
        ...demoLines(brief.demoStep),
      );
      break;
    case 'triage': {
      if (lap?.implementer.status === 'blocked') lines.push('### The Implementer is blocked', '', lap.implementer.summary, '');
      if (lap !== undefined && (lap.blocking.length > 0 || lap.testFailure !== undefined)) lines.push('### What the last lap left', '', ...failureLines(lap));
      if (lap !== undefined && lap.nonblocking.length > 0) lines.push("### The Validator's non-blocking findings", '', ...findingLines(lap.nonblocking), '');
      lines.push('### Laps so far', '');
      if (brief.laps.length === 0) lines.push('(none)');
      for (const each of brief.laps) lines.push(`- Lap ${each.n} (${each.status}): ${each.summary}`);
      lines.push('', `Iteration Budget: ${brief.budget.used}/${brief.budget.limit} used.`, '');
      if (brief.budgetSpent) {
        lines.push(
          'The Iteration Budget is spent: whatever you decide, the Task stops here for the Owner, who can raise the budget,',
          'amend the criteria or cancel. Make `reason` the one line the Owner should read.',
          '',
        );
      } else if (brief.blocked) {
        lines.push(
          'The blocked work was never pushed or tested, so it cannot be parked: choose `rerun` or `stuck`.',
          'A `park` stops the Task for the Owner like `stuck`, with your reason.',
          '',
        );
      }
      break;
    }
    default:
      break;
  }
  return lines.join('\n');
}

/**
 * The Stage brief, rendered from rows only (AD-21): number, Role, attempt and how to run Recipe steps;
 * for Intake the draft (`renderIntakeBrief`), for the loop Roles the contract and what the loop left
 * (`renderLoopBrief`).
 */
export function renderBrief(task: Task, stage: Stage, limits: RoleLimits, context?: IntakeBrief | LoopBrief): string {
  const name = task.task_no === null ? 'a draft Task (no number yet)' : `Task #${task.task_no}`;
  if (context !== undefined && 'draftId' in context) {
    return [
      `# Antipode Stage brief`,
      '',
      `You are running the ${stage.role} Role for ${name}, attempt ${stage.attempt} of ${limits.retries + 1}.`,
      '',
      renderIntakeBrief(context),
      'Your final answer is the structured output the schema asks for.',
      '',
    ].join('\n');
  }
  return [
    `# Antipode Stage brief`,
    '',
    `You are running the ${stage.role} Role for ${name}, attempt ${stage.attempt} of ${limits.retries + 1}.`,
    '',
    ...(context === undefined ? [] : [renderLoopBrief(context)]),
    'Run Recipe steps only with `antipod step <name>`, for example `antipod step build`. It blocks until the step ends,',
    'exits with the step\'s exit code and prints the path of its log and of its output directory (`ANTIPOD_OUT`).',
    '',
    'Your final answer is the structured output the schema asks for.',
    '',
  ].join('\n');
}
