import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { RoleConfigResolver, RoleVars } from '../adapters/claude-cli/role-config.ts';
import { INTAKE_ROLE, type Coordinator, type EventRows } from '../core/coordinator/coordinator.ts';
import { sortedCriteria } from '../core/coordinator/drafts.ts';
import { activeCriteria, branchName, slugOf } from '../core/domain/contract.ts';
import { correctionOf, evidenceRefusalOf, lapsOf, lastLapOf, normalizeCriterionId, triageCause } from '../core/domain/loop.ts';
import { EVIDENCE_KINDS, type Recipe } from '../core/domain/recipe.ts';
import type { EffectOf } from '../core/domain/effects.ts';
import type { Event } from '../core/domain/events.ts';
import { roleLimits, type RoleLimits } from '../core/domain/role.ts';
import { oneLineDetail, type Stage, type StageUsage } from '../core/domain/stage.ts';
import { OUTPUT_SCHEMAS, type OutputSchemaName, type TriageOutput, type ValidatorOutput, type ImplementerOutput } from '../core/domain/stage-output/index.ts';
import { shownCandidates, TASK_STATES, TERMINAL_STATES, type Project, type Task, type TaskState } from '../core/domain/task.ts';
import type { AgentAuth, AgentRunner, AgentRunSpec } from '../core/ports/agent-runner.ts';
import { silentLog, type Log } from '../core/ports/log.ts';
import type { Repo } from '../core/ports/repo.ts';
import type { Store } from '../core/ports/store.ts';
import type { Clock } from '../core/ports/clock.ts';
import type { EvidenceStore } from '../core/ports/evidence-store.ts';
import { currentRows, evidenceFileName, evidenceTaskDir, type EvidenceRow } from '../core/domain/evidence.ts';
import { errorFields, errorText } from '../core/domain/text.ts';
import { promotedOf, rejectedEvidence, renderBrief, type EvidenceLine, type IntakeBrief, type LoopBrief } from './briefs.ts';
import { systemClock } from './clock.ts';
import { buildPrior, EVIDENCE_PRODUCER_ROLE, priorDir, priorRows } from './evidence.ts';
import { messageSource } from './intake.ts';
import { reportRecipe } from './failures.ts';
import { readRecipe } from './recipe-file.ts';
import { readInstanceSecrets } from './secrets.ts';
import { LAUNCH, stageFailed, type StageRuns } from './stage-runs.ts';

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
  /** Where every Stage's background work runs (shared with the other handlers). */
  runs: StageRuns;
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
 * The `start_stage` handler (AD-3, AD-4, AD-6): resolve the Role Config, render
 * the brief, launch one `claude -p` through the `AgentRunner`, report `stage_started`, and map the
 * typed output to exactly one event. A launch that fails applies `stage_failed(launch)` itself.
 * Changes Task state only through the Coordinator.
 */
export class Stages {
  readonly #options: StagesOptions;
  readonly #log: Log;
  readonly #hooks = new Map<string, OutputHook>();

  constructor(options: StagesOptions) {
    this.#options = options;
    this.#log = options.log ?? silentLog;
  }

  /** Registers the output hook of `role`, replacing an earlier one. */
  setOutputHook(role: string, hook: OutputHook): void {
    this.#hooks.set(role, hook);
  }

  /** Ids of the agent Stages running in this process. */
  running(): string[] {
    return this.#options.runs.running('stage');
  }

  /** `data/stages/<stage_id>.jsonl`. */
  transcriptPath(stageId: string): string {
    return join(this.#options.dataDir, 'stages', `${stageId}.jsonl`);
  }

  /** The `start_stage` handler: resolves once the attempt is running (or has failed to launch). */
  async startStage(effect: EffectOf<'start_stage'>): Promise<void> {
    const { store, coordinator, runs } = this.#options;
    const stage = store.getStage(effect.stage_id);
    const fields = { task_id: effect.task_id, stage_id: effect.stage_id, role: effect.role, attempt: effect.attempt };
    if (runs.stopped) {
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
      await this.#launchFailed(task.id, stage.id, error);
      return;
    }
    // The Coordinator may have ended the Stage while the launch was prepared (pause, cancel).
    if (runs.stopped || store.getStage(stage.id)?.status !== 'starting') {
      const status = runs.stopped ? 'shutdown' : (store.getStage(stage.id)?.status ?? null);
      this.#log.info({ event: 'stage_launch_skipped', ...fields, status }, 'stage_launch_skipped');
      return;
    }

    let markLaunched!: () => void;
    const launched = new Promise<void>((resolveLaunched) => {
      markLaunched = resolveLaunched;
    });
    let started: Promise<unknown> = Promise.resolve();
    const done = runs.start({
      owner: 'stage',
      task_id: task.id,
      stage_id: stage.id,
      fields,
      work: async (signal) => {
        const result = await this.#options.runner.run(
          {
            ...launch.spec,
            onStarted: () => {
              // Enqueued synchronously, so it is applied before any result of this attempt.
              started = coordinator.applyEvent(task.id, { type: 'stage_started', stage_id: stage.id }).catch((error: unknown) => {
                this.#log.error({ event: 'stage_started_failed', ...fields, ...errorFields(error) }, 'stage_started_failed');
              });
              markLaunched();
            },
          },
          signal,
        );
        await started;
        return result;
      },
      apply: async (result) => {
        if (result.outcome === 'failed') {
          this.#log.warn({ event: 'stage_attempt_failed', ...fields, reason: result.reason, detail: result.detail }, 'stage_attempt_failed');
          // AD-4's detail is the exit/signal line or the failing output path; a timeout or max turns has none.
          const detail = result.reason === 'timeout' || result.reason === 'max_turns' ? undefined : oneLineDetail(result.detail);
          await coordinator.applyEvent(task.id, {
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
      unwritten: 'stall',
    });
    await Promise.race([launched, done]);
    await started;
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
        this.#log.error({ event: 'stage_output_hook_failed', ...fields, ...errorFields(error) }, 'stage_output_hook_failed');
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

  async #launchFailed(taskId: string, stageId: string, error: unknown): Promise<void> {
    this.#log.error({ event: 'stage_launch_failed', task_id: taskId, stage_id: stageId, reason: LAUNCH, ...errorFields(error) }, 'stage_launch_failed');
    await this.#options.coordinator.applyEvent(taskId, stageFailed(stageId, LAUNCH, errorText(error)));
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
