import type { Effect, EffectRow } from '../domain/effects.ts';
import { AntipodError } from '../domain/errors.ts';
import { stageIdOf, type CreationEventType, type Event, type IgnoreReason } from '../domain/events.ts';
import { pausedByProject, stuckCause, triageCause, type ParkedFinding, type ParkedStatus } from '../domain/loop.ts';
import type { EvidenceKind } from '../domain/recipe.ts';
import { ulid } from '../domain/ids.ts';
import { confirmPayloadSchema, type InterpretationRow } from '../domain/interpretation.ts';
import type { Instruction } from '../domain/stage-output/owner-instruction.ts';
import type { Clock } from '../ports/clock.ts';
import { silentLog, type Log } from '../ports/log.ts';
import type { Store } from '../ports/store.ts';
import { ACTIVE_STATES, projectSchema, taskSchema, waitingReasonSchema, type Project, type Task, type TaskKind, type TaskState, type WaitingReason } from '../domain/task.ts';
import { approvalRefusal, bootstrapDraft, bumpContract, resolveDependencies, writeDraft } from './drafts.ts';
import { DEFAULT_STAGE_RETRIES, DRAFT_CARD, REVIEW_CARD, transition, type TransitionContext } from './transitions.ts';

/** The Intake Role, whose Stage a draft runs in state `draft` (AD-9). */
export const INTAKE_ROLE = 'intake';

/**
 * A Parking Lot finding's message after a tap (CAP-33, spec 1-17), payload `{finding_id, chat_id, message_id}`: the
 * tapped message, edited to the finding's state read from the rows (`→ Drafting`, `→ Drafted #n`, `→ Not drafted`,
 * `Dismissed`); with `→ Not drafted` the finding is open again and the message gets `→ Task` · `Dismiss` back. Its
 * `task_id` is the finding's Task. A tap on a Review card is shown by the card's own redraw instead.
 */
export const PARKED_FINDING = 'parked_finding';

/** The message a finding button was tapped on, recorded in its promotion's `new_draft` source. */
export interface FindingTap {
  chat_id: number;
  message_id: number;
}

/** How a finding command ended: applied, or refused because the finding is no longer `open` (its status now). */
export type FindingResult = { ok: true; draft?: Task } | { ok: false; status: ParkedStatus | undefined };

/** The configurable part of the FSM, read on every event so a SIGHUP reload applies at once. */
export interface CoordinatorPolicy {
  limits: { iteration_budget: number; undo_accept_ms: number; undo_discard_ms: number };
  roles: Readonly<Record<string, { retries: number }>>;
}

export interface CoordinatorOptions {
  store: Store;
  clock: Clock;
  policy: () => CoordinatorPolicy;
  log?: Log;
  newId?: () => string;
  /** Called after every committed transaction that inserted effects; the executor's `notify`. */
  onEffectsCommitted?: () => void;
}

export type ApplyResult =
  | { applied: true; state: TaskState; effects: number }
  | { applied: false; ignored: IgnoreReason };

export interface CreateTaskInput {
  project_id: string;
  kind: TaskKind;
  budget_limit?: number;
  config_sha?: string | null;
  /** What a `new_draft` came from, recorded in its creation event: `{text}` or `{path, blob_sha}`. */
  source?: Record<string, unknown>;
  /** Starts the Intake Stage of a `draft` Task in the same transaction (AD-9). */
  intake?: boolean;
  /** The Parking Lot finding a promotion drafts from (CAP-33); stored as `tasks.source_finding_id`. */
  source_finding_id?: string;
  /** Applies `draft_ready` at once: a complete contract file needs no Stage (AD-5). */
  ready?: boolean;
  /** Rows written with the Task, inside its creation transaction (contract, source, Owner message). */
  rows?: (task: Task) => void;
  /**
   * A bootstrap's declared Evidence kinds, in Recipe order (AD-13): its contract v1 gets one criterion per
   * kind and its Branch is prepared. Registration always passes them; a bootstrap made without them has neither.
   */
  evidence_kinds?: readonly EvidenceKind[];
}

/** Writes rows that belong to an event, inside its transaction, only when the event is applied. */
export type EventRows = (task: Task) => void;

export type ApprovalResult = { ok: true; task_no: number } | { ok: false; reason: string };

/** How `Confirm` on an Interpretation card ended: applied (with the new draft, if any) or refused as stale. */
export type ConfirmResult = { ok: true; draft?: Task } | { ok: false };

export class TaskNotFoundError extends AntipodError {
  constructor(taskId: string) {
    super('task_not_found', `task ${taskId} does not exist`);
  }
}

export class ProjectNotFoundError extends AntipodError {
  constructor(projectId: string) {
    super('project_not_found', `project ${projectId} does not exist`);
  }
}

/**
 * The only writer of Task state (AD-3). Every call enters one in-process serial queue; the work
 * itself is synchronous and runs in one `Store.transaction`. Nothing here calls an adapter.
 */
export class Coordinator {
  readonly #store: Store;
  readonly #clock: Clock;
  readonly #policy: () => CoordinatorPolicy;
  readonly #log: Log;
  readonly #newId: () => string;
  #onEffectsCommitted: () => void;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(options: CoordinatorOptions) {
    this.#store = options.store;
    this.#clock = options.clock;
    this.#policy = options.policy;
    this.#log = options.log ?? silentLog;
    this.#newId = options.newId ?? ulid;
    this.#onEffectsCommitted = options.onEffectsCommitted ?? (() => {});
  }

  /** Replaces the post-commit hook; used by the composition root once the executor exists. */
  onEffectsCommitted(hook: () => void): void {
    this.#onEffectsCommitted = hook;
  }

  /** Resolves once every call queued so far has settled; nothing is left to run against the store. */
  idle(): Promise<void> {
    return this.#tail.then(() => undefined);
  }

  /** Runs `fn` after everything queued before it; the queue never stalls on a failure. */
  #enqueue<T>(fn: () => T): Promise<T> {
    const run = this.#tail.then(fn, fn);
    this.#tail = run.catch(() => undefined);
    return run;
  }

  #now(): string {
    return this.#clock.now().toISOString();
  }

  /**
   * Inserts a Project; `repoUrl` is the remote it was registered from (null outside registration),
   * `exclusiveCapabilities` the exclusive host capabilities its Recipe names (AD-11).
   */
  createProject(name: string, repoUrl: string | null = null, exclusiveCapabilities: readonly string[] = []): Promise<Project> {
    return this.#enqueue(() =>
      this.#store.transaction(() => {
        const project = projectSchema.parse({
          id: this.#newId(),
          name,
          paused_at: null,
          telegram_chat_id: null,
          repo_url: repoUrl,
          exclusive_capabilities: [...exclusiveCapabilities],
          created_at: this.#now(),
        });
        this.#store.insertProject(project);
        return project;
      }),
    );
  }

  /** `new_draft` (kind `feature`, state `draft`) or `bootstrap_created` (kind `bootstrap`, state `queued`). */
  createTask(input: CreateTaskInput): Promise<Task> {
    return this.#enqueue(() => {
      const created = this.#store.transaction(() => this.#createNow(input));
      if (created.effects > 0) {
        this.#onEffectsCommitted();
      }
      return created.task;
    });
  }

  /** `createTask`'s work, inside the caller's transaction. */
  #createNow(input: CreateTaskInput): { task: Task; effects: number } {
    if (this.#store.getProject(input.project_id) === undefined) {
      throw new ProjectNotFoundError(input.project_id);
    }
    const now = this.#now();
    const bootstrap = input.kind === 'bootstrap';
    const creation: CreationEventType = bootstrap ? 'bootstrap_created' : 'new_draft';
    if (bootstrap && (input.intake === true || input.ready === true)) {
      throw new Error('a bootstrap Task has no draft');
    }
    const task: Task = taskSchema.parse({
      id: this.#newId(),
      project_id: input.project_id,
      kind: input.kind,
      task_no: bootstrap ? this.#store.nextTaskNo(input.project_id) : null,
      state: bootstrap ? 'queued' : 'draft',
      current_stage_id: null,
      budget_used: 0,
      budget_limit: input.budget_limit ?? this.#policy().limits.iteration_budget,
      review_round: 0,
      resume_state: null,
      stuck_reason: null,
      waiting_reason: null,
      undo_expires_at: null,
      config_sha: input.config_sha ?? null,
      source_finding_id: input.source_finding_id ?? null,
      created_at: now,
      updated_at: now,
    });
    this.#store.insertTask(task);
    let stageId: string | null = null;
    if (input.intake === true && input.ready !== true) {
      // The `[*] --> draft` arrow starts Intake like any entry to a Stage state (AD-3, AD-9).
      stageId = this.#newId();
      this.#store.insertStage({ id: stageId, task_id: task.id, role: INTAKE_ROLE, attempt: 1, status: 'starting', reason: null, created_at: now, started_at: null, ended_at: null });
      this.#store.updateTask(task.id, { current_stage_id: stageId, updated_at: now });
    }
    this.#store.appendStageEvent({
      id: this.#newId(),
      task_id: task.id,
      stage_id: stageId,
      event_type: creation,
      payload: JSON.stringify(input.source === undefined ? { type: creation } : { type: creation, source: input.source }),
      status: 'applied',
      ignore_reason: null,
      from_state: null,
      to_state: task.state,
      created_at: now,
    });
    let effects = 0;
    if (stageId !== null) {
      this.#insertEffect(task.id, { kind: 'start_stage', stage_id: stageId, task_id: task.id, role: INTAKE_ROLE, attempt: 1 });
      effects++;
    }
    if (bootstrap && input.evidence_kinds !== undefined) {
      // Contract v1 and its Branch, in the `bootstrap_created` transaction; no contract file is committed (AD-13).
      writeDraft(this.#store, task.id, bootstrapDraft(input.evidence_kinds), input.evidence_kinds, now);
      this.#insertEffect(task.id, { kind: 'prepare_branch', task_id: task.id });
      effects++;
    }
    input.rows?.(task);
    if (input.ready === true) {
      const ready = this.#applyNow(task.id, { type: 'draft_ready' });
      if (ready.applied) effects += ready.effects;
    }
    return { task: this.#store.getTask(task.id) ?? task, effects };
  }

  /**
   * `approved` (CAP-9): refused with the reason while a question is open, a criterion is infeasible
   * against `evidence_kinds`, or a dependency is missing, a bootstrap Task or a cycle; the card then
   * shows the reason. Applied, it records the dependencies in the same transaction.
   */
  approveDraft(taskId: string, approval: { config_sha: string | null; evidence_kinds: readonly EvidenceKind[] }): Promise<ApprovalResult> {
    return this.#enqueue(() => {
      const result = this.#store.transaction((): ApprovalResult & { effects: number } => {
        const task = this.#requireTask(taskId);
        if (task.state !== 'awaiting_approval') {
          return { ok: false, reason: 'this draft is no longer open', effects: 0 };
        }
        const refusal = approvalRefusal(this.#store, task, approval.evidence_kinds);
        if (refusal !== undefined) {
          this.#insertEffect(task.id, { kind: 'notify', notice_kind: DRAFT_CARD, task_id: task.id, payload: { refusal } });
          return { ok: false, reason: refusal, effects: 1 };
        }
        const deps = resolveDependencies(this.#store, task);
        if ('refusal' in deps) {
          this.#insertEffect(task.id, { kind: 'notify', notice_kind: DRAFT_CARD, task_id: task.id, payload: { refusal: deps.refusal } });
          return { ok: false, reason: deps.refusal, effects: 1 };
        }
        const applied = this.#applyNow(task.id, { type: 'approved', config_sha: approval.config_sha, evidence_kinds: [...approval.evidence_kinds] });
        if (!applied.applied) {
          return { ok: false, reason: 'this draft is no longer open', effects: 0 };
        }
        for (const id of deps.ids) this.#store.insertDependency(task.id, id);
        const numbered = this.#requireTask(task.id);
        return { ok: true, task_no: numbered.task_no as number, effects: applied.effects };
      });
      if (result.effects > 0) this.#onEffectsCommitted();
      const { effects: _effects, ...outcome } = result;
      return outcome;
    });
  }

  /** A quick-answer tap (AD-9): records the answer on the draft row and re-renders the card; no Stage. */
  answerQuestion(taskId: string, qNo: number, answer: string): Promise<boolean> {
    return this.#draftCommand(taskId, () => this.#store.answerQuestion(taskId, qNo, answer));
  }

  /** `Use proposal`: the infeasible criterion takes Intake's substitute (CAP-8); the contract version is bumped. */
  useProposal(taskId: string, acNo: number): Promise<boolean> {
    return this.#draftCommand(taskId, (now) => {
      const criterion = this.#store.criteriaOf(taskId).find((row) => row.ac_no === acNo);
      if (criterion === undefined || criterion.status !== 'active' || criterion.infeasible_proposal === null) return false;
      this.#store.saveCriterion({ ...criterion, infeasible_wanted: null, infeasible_proposal: null });
      bumpContract(this.#store, taskId, now);
      return true;
    });
  }

  /** `Drop ACn`: the criterion keeps its number with `status = dropped` (AD-16); the contract version is bumped. */
  dropCriterion(taskId: string, acNo: number): Promise<boolean> {
    return this.#draftCommand(taskId, (now) => {
      const criterion = this.#store.criteriaOf(taskId).find((row) => row.ac_no === acNo);
      if (criterion === undefined || criterion.status !== 'active') return false;
      this.#store.saveCriterion({ ...criterion, status: 'dropped' });
      bumpContract(this.#store, taskId, now);
      return true;
    });
  }

  /** `Raise budget +2` on the Stuck card (CAP-13): `budget_raised(n)`, back to `implementing`; the run it starts uses one of the `n` units (AD-3). */
  raiseBudget(taskId: string, amount: number): Promise<ApplyResult> {
    return this.applyEvent(taskId, { type: 'budget_raised', amount });
  }

  /**
   * `Confirm cancel` (CAP-13): `cancel` from any non-terminal state but `integrating`, `merged`, `release_failed`
   * and a pause from `integrating` (`cancelRefused`); the current Stage is cancelled, the Branch kept (AD-3).
   */
  cancelTask(taskId: string): Promise<ApplyResult> {
    return this.applyEvent(taskId, { type: 'cancel' });
  }

  /** `/pause` on one Task (CAP-14): `pause` from `ACTIVE` minus `paused`, storing `resume_state` (AD-3). */
  pauseTask(taskId: string): Promise<ApplyResult> {
    return this.applyEvent(taskId, { type: 'pause' });
  }

  /** `/resume` on one Task (CAP-14): `resume` back to `resume_state` (AD-3); it also passes a Project hold (AD-11). */
  resumeTask(taskId: string): Promise<ApplyResult> {
    return this.applyEvent(taskId, { type: 'resume' });
  }

  /**
   * Project `/pause` (AD-3): sets `projects.paused_at` (an already paused Project keeps its first time) and
   * applies `pause{by: 'project'}` to every Task of the Project in `ACTIVE` minus `paused`, in one
   * transaction. Resolves the number of Tasks paused.
   */
  pauseProject(projectId: string): Promise<number> {
    return this.#enqueue(() => {
      const result = this.#store.transaction(() => {
        const project = this.#store.getProject(projectId);
        if (project === undefined) throw new ProjectNotFoundError(projectId);
        if (project.paused_at === null) this.#store.setProjectPaused(projectId, this.#now());
        let paused = 0;
        let effects = 0;
        for (const task of this.#store.tasksInStates(ACTIVE_STATES.filter((state) => state !== 'paused'))) {
          if (task.project_id !== projectId) continue;
          const applied = this.#applyNow(task.id, { type: 'pause', by: 'project' });
          if (!applied.applied) continue;
          paused++;
          effects += applied.effects;
        }
        return { paused, effects };
      });
      if (result.effects > 0) this.#onEffectsCommitted();
      return result.paused;
    });
  }

  /**
   * Project `/resume` (AD-3): clears `projects.paused_at` and applies `resume{by: 'project'}` to the Tasks
   * Project pause paused (`pausedByProject`), never to a Task paused one by one. Resolves the number resumed.
   */
  resumeProject(projectId: string): Promise<number> {
    return this.#enqueue(() => {
      const result = this.#store.transaction(() => {
        if (this.#store.getProject(projectId) === undefined) throw new ProjectNotFoundError(projectId);
        this.#store.setProjectPaused(projectId, null);
        let resumed = 0;
        let effects = 0;
        for (const task of this.#store.tasksInStates(['paused'])) {
          if (task.project_id !== projectId || !pausedByProject(this.#store.stageEventsOfTask(task.id))) continue;
          const applied = this.#applyNow(task.id, { type: 'resume', by: 'project' });
          if (!applied.applied) continue;
          resumed++;
          effects += applied.effects;
        }
        return { resumed, effects };
      });
      if (result.effects > 0) this.#onEffectsCommitted();
      return result.resumed;
    });
  }

  /** `Accept` on the Review card (CAP-27): `accepted`, opening the undo window (AD-3). */
  accept(taskId: string): Promise<ApplyResult> {
    return this.applyEvent(taskId, { type: 'accepted' });
  }

  /** `Undo` on the Accepted card: `undone` back to `in_review` in the same round, only while the window is open (AD-3). */
  undoAccept(taskId: string): Promise<ApplyResult> {
    return this.applyEvent(taskId, { type: 'undone' });
  }

  /** A Correction Intake read from the Owner (AD-9, CAP-28): `correction{note}`, back to `implementing` with no budget unit (AD-3). */
  correct(taskId: string, note: string): Promise<ApplyResult> {
    return this.applyEvent(taskId, { type: 'correction', note });
  }

  /**
   * Stores an Intake Stage's Interpretation (spec 1-14c) and queues its card: one row per Stage, and one `notify`
   * of `noticeKind` on the scratch draft keyed by the Stage, `{interpretation_id}`; a replayed hook neither stores
   * nor sends twice. Resolves the stored row.
   */
  recordInterpretation(row: InterpretationRow, noticeKind: string): Promise<InterpretationRow> {
    return this.#enqueue(() => {
      const result = this.#store.transaction(() => {
        const stored = this.#store.interpretationOfStage(row.stage_id) ?? (this.#store.insertInterpretation(row), row);
        if (this.#store.latestNotify(stored.draft_id, noticeKind, stored.stage_id) !== undefined) return { stored, queued: false };
        this.#insertEffect(stored.draft_id, { kind: 'notify', notice_kind: noticeKind, task_id: stored.draft_id, payload: { interpretation_id: stored.id, key: stored.stage_id } });
        return { stored, queued: true };
      });
      if (result.queued) this.#onEffectsCommitted();
      return result.stored;
    });
  }

  /**
   * Settles a pending Interpretation of `kind` as `status` without applying anything: `edited` (the card's `Edit`)
   * or `answered` (a quick answer to a question). Resolves the row as it was, or undefined when it was not pending.
   */
  settleInterpretation(id: string, kind: InterpretationRow['kind'], status: 'edited' | 'answered'): Promise<InterpretationRow | undefined> {
    return this.#enqueue(() =>
      this.#store.transaction(() => {
        const row = this.#store.getInterpretation(id);
        if (row === undefined || row.kind !== kind || row.status !== 'pending') return undefined;
        this.#store.setInterpretationStatus(id, status, this.#now());
        return row;
      }),
    );
  }

  /**
   * `Confirm` on an Interpretation card (AD-9, spec 1-14c), in one transaction. The row must be pending and its
   * target still in the state and at the contract version the card showed; otherwise it becomes `stale` and nothing
   * applies. An amendment writes the next contract version from the revised criteria (the current goal and title)
   * and applies `amended`; a cancel applies `cancel`, or `discarded` to an open draft; an accompanying `new_draft`
   * becomes a Task with its rows and a Draft card (`draft_ready` at once, as an inbox contract).
   */
  confirmInterpretation(id: string): Promise<ConfirmResult> {
    return this.#enqueue(() => {
      const result = this.#store.transaction((): ConfirmResult & { effects: number } => {
        const row = this.#store.getInterpretation(id);
        if (row === undefined || row.kind !== 'confirm' || row.status !== 'pending' || row.target_task_id === null) return { ok: false, effects: 0 };
        const now = this.#now();
        const stale = (): ConfirmResult & { effects: number } => {
          this.#store.setInterpretationStatus(id, 'stale', now);
          return { ok: false, effects: 0 };
        };
        const payload = confirmPayloadSchema.parse(row.payload);
        const target = this.#store.getTask(row.target_task_id);
        const contract = target === undefined ? undefined : this.#store.latestContract(target.id);
        if (target === undefined || target.state !== payload.target_state || (contract?.version ?? null) !== row.contract_version) return stale();
        const of = <K extends Instruction['kind']>(kind: K) => payload.instructions.find((i): i is Extract<Instruction, { kind: K }> => i.kind === kind);
        const amendment = of('amendment');
        const newDraft = of('new_draft');
        let applied: ApplyResult;
        if (amendment !== undefined) {
          if (contract === undefined) return stale();
          const draft = { title: target.title ?? undefined, goal: contract.goal, criteria: amendment.criteria, questions: [] };
          applied = this.#applyNow(target.id, { type: 'amended' }, () => writeDraft(this.#store, target.id, draft, payload.evidence_kinds, now));
        } else if (of('cancel') !== undefined) {
          applied = this.#applyNow(target.id, target.state === 'awaiting_approval' ? { type: 'discarded' } : { type: 'cancel' });
        } else {
          return stale();
        }
        if (!applied.applied) return stale();
        let effects = applied.effects;
        let draft: Task | undefined;
        if (newDraft !== undefined) {
          const created = this.#createNow({
            project_id: row.project_id,
            kind: 'feature',
            config_sha: payload.config_sha,
            ready: true,
            source: { text: payload.text, interpretation_id: row.id },
            rows: (task) => {
              this.#store.insertIntakeMessage({ id: this.#newId(), task_id: task.id, sender: 'owner', text: payload.text, message_id: payload.message_id, at: now });
              const questions = newDraft.questions.map((q) => (typeof q === 'string' ? { text: q, quick_answers: [] } : { text: q.text, quick_answers: q.quick_answers ?? [] }));
              writeDraft(this.#store, task.id, { title: newDraft.title, goal: newDraft.goal, criteria: newDraft.criteria, questions }, payload.evidence_kinds, now);
            },
          });
          effects += created.effects;
          draft = created.task;
        }
        this.#store.setInterpretationStatus(id, 'confirmed', now);
        return { ok: true, effects, ...(draft === undefined ? {} : { draft }) };
      });
      if (result.effects > 0) this.#onEffectsCommitted();
      const { effects: _effects, ...outcome } = result;
      return outcome;
    });
  }

  /**
   * `→ Task` on a Parking Lot finding (CAP-33, AD-9), in one transaction: the finding goes `open → promoted`, and a
   * scratch draft is created with its Intake Stage as `createTask` does (`intake: true`), its `new_draft` source
   * `{finding, tap}` and `source_finding_id` set. The tapped message reads `→ Drafting`; a Review card in Review is
   * redrawn. Refused, changing nothing, when the finding is not `open`. The source Task's state is never touched.
   */
  promoteFinding(findingId: string, tap: FindingTap, configSha: string | null): Promise<FindingResult> {
    return this.#findingCommand(findingId, (finding, source) => {
      if (!this.#store.setParkedStatus(finding.id, 'open', 'promoted')) return undefined;
      const created = this.#createNow({
        project_id: source.project_id,
        kind: 'feature',
        config_sha: configSha,
        intake: true,
        source: { finding: finding.id, tap: { chat_id: tap.chat_id, message_id: tap.message_id } },
        source_finding_id: finding.id,
      });
      return { draft: created.task, effects: created.effects };
    }, tap);
  }

  /** `Dismiss` on a `/parked` message (CAP-33, AD-9): the finding goes `open → dismissed`; its row stays. */
  dismissFinding(findingId: string, tap: FindingTap): Promise<FindingResult> {
    return this.#findingCommand(findingId, (finding) => (this.#store.setParkedStatus(finding.id, 'open', 'dismissed') ? { effects: 0 } : undefined), tap);
  }

  /** A finding command: `change` returns undefined when the finding is not `open`; then nothing is written. */
  #findingCommand(findingId: string, change: (finding: ParkedFinding, source: Task) => { draft?: Task; effects: number } | undefined, tap: FindingTap): Promise<FindingResult> {
    return this.#enqueue(() => {
      const result = this.#store.transaction((): FindingResult & { effects: number } => {
        const finding = this.#store.parkedFinding(findingId);
        if (finding === undefined || finding.status !== 'open') return { ok: false, status: finding?.status, effects: 0 };
        const source = this.#requireTask(finding.task_id);
        const changed = change(finding, source);
        if (changed === undefined) return { ok: false, status: this.#store.parkedFinding(findingId)?.status, effects: 0 };
        const effects = changed.effects + this.#findingEffects(finding, source.id, changed.draft?.id ?? null, tap);
        return { ok: true, effects, ...(changed.draft === undefined ? {} : { draft: changed.draft }) };
      });
      if (result.effects > 0) this.#onEffectsCommitted();
      const { effects: _effects, ...outcome } = result;
      return outcome;
    });
  }

  /**
   * The edits that show a finding's new state: the tapped message (`PARKED_FINDING`) and, while the source Task is in
   * Review, its Review card (`mode: 'parked'`). `ownerTaskId` is the Task the effect rows belong to. Returns their number.
   */
  #findingEffects(finding: ParkedFinding, sourceId: string, ownerTaskId: string | null, tap: FindingTap | undefined): number {
    let effects = 0;
    const owner = ownerTaskId ?? sourceId;
    if (tap !== undefined) {
      this.#insertEffect(owner, { kind: 'notify', notice_kind: PARKED_FINDING, task_id: sourceId, payload: { finding_id: finding.id, chat_id: tap.chat_id, message_id: tap.message_id } });
      effects++;
    }
    const source = this.#store.getTask(sourceId);
    if (source?.state === 'in_review') {
      this.#insertEffect(owner, { kind: 'notify', notice_kind: REVIEW_CARD, task_id: sourceId, payload: { mode: 'parked', round: source.review_round } });
      effects++;
    }
    return effects;
  }

  /** The tap a promoted draft's `new_draft` source recorded, if it recorded one. */
  #tapOf(draftId: string): FindingTap | undefined {
    const created = this.#store.stageEventsOfTask(draftId).find((row) => row.event_type === 'new_draft');
    if (created === undefined) return undefined;
    const tap = (JSON.parse(created.payload) as { source?: { tap?: { chat_id?: unknown; message_id?: unknown } } }).source?.tap;
    return typeof tap?.chat_id === 'number' && typeof tap.message_id === 'number' ? { chat_id: tap.chat_id, message_id: tap.message_id } : undefined;
  }

  /**
   * After an event applied to a promoted draft (CAP-33, AD-9), in its transaction: its first `task_no` shows
   * `→ Drafted #n` on the finding's messages; its retirement before any number (`cancelled`, `task_no` null)
   * reopens the finding, `promoted → open`, and shows `→ Not drafted` with the `/parked` buttons back (on a Review
   * card, the plain line and its button). Returns the effects inserted.
   */
  #promotionHooks(before: Task): number {
    if (before.source_finding_id == null || before.task_no !== null) return 0;
    const after = this.#store.getTask(before.id);
    const finding = this.#store.parkedFinding(before.source_finding_id);
    if (after === undefined || finding === undefined) return 0;
    if (after.task_no !== null) {
      return this.#findingEffects(finding, finding.task_id, after.id, this.#tapOf(after.id));
    }
    if (after.state === 'cancelled' && before.state !== 'cancelled' && this.#store.setParkedStatus(finding.id, 'promoted', 'open')) {
      return this.#findingEffects(finding, finding.task_id, after.id, this.#tapOf(after.id));
    }
    return 0;
  }

  /** `Retry release` on the Release-failed notice: `retry_release` back to `merged`, which runs the release again (AD-13). */
  retryRelease(taskId: string): Promise<ApplyResult> {
    return this.applyEvent(taskId, { type: 'retry_release' });
  }

  /** `Leave it` on the Release-failed notice: `leave_it` to `released`; `main` stays merged, nothing is released (AD-13). */
  leaveIt(taskId: string): Promise<ApplyResult> {
    return this.applyEvent(taskId, { type: 'leave_it' });
  }

  /**
   * Re-renders a Task's card without an event (a button that only changes the keyboard, such as
   * `Cancel Task` asking for confirmation): queues one `notify` of `noticeKind` with `payload` while the
   * Task is in `state`. Resolves whether it queued.
   */
  refreshCard(taskId: string, noticeKind: string, state: TaskState, payload: Record<string, unknown>): Promise<boolean> {
    return this.#enqueue(() => {
      const queued = this.#store.transaction(() => {
        if (this.#requireTask(taskId).state !== state) return false;
        this.#insertEffect(taskId, { kind: 'notify', notice_kind: noticeKind, task_id: taskId, payload });
        return true;
      });
      if (queued) this.#onEffectsCommitted();
      return queued;
    });
  }

  /**
   * `Request changes` on the Review card (AD-10): no event, the card loses its buttons and the Correction prompt
   * goes out. `asked` when the round's newest card edit already did that, as for a second tap that arrived before
   * the edit (retro R7); `refused` when the Task is not in this round's Review any more.
   */
  requestChanges(taskId: string, round: number): Promise<'queued' | 'asked' | 'refused'> {
    return this.#enqueue(() => {
      const outcome = this.#store.transaction(() => {
        const task = this.#requireTask(taskId);
        if (task.state !== 'in_review' || task.review_round !== round) return 'refused' as const;
        const edits = this.#store.effectsOfTask(taskId).flatMap((row) => {
          const { effect } = row;
          if (row.status === 'failed' || effect.kind !== 'notify' || effect.notice_kind !== REVIEW_CARD || effect.payload?.['round'] !== round) return [];
          // `parked` redraws the card and keeps whatever buttons it has.
          return effect.payload['mode'] === 'parked' ? [] : [effect.payload['mode']];
        });
        if (edits.at(-1) === 'changes') return 'asked' as const;
        this.#insertEffect(taskId, { kind: 'notify', notice_kind: REVIEW_CARD, task_id: taskId, payload: { mode: 'changes', round } });
        return 'queued' as const;
      });
      if (outcome === 'queued') this.#onEffectsCommitted();
      return outcome;
    });
  }

  /**
   * Launches an agent on the Task's current Stage while its row is still `starting`: the Validator of an
   * `integrating` Stage after its rebase and test (AD-13). A `start_stage` effect, so the usage-window gate
   * holds it like any launch (AD-3). Resolves whether it queued; a Stage that ended meanwhile queues nothing.
   */
  launchCurrentStage(taskId: string, stageId: string): Promise<boolean> {
    return this.#enqueue(() => {
      const queued = this.#store.transaction(() => {
        const stage = this.#store.getStage(stageId);
        if (this.#requireTask(taskId).current_stage_id !== stageId || stage?.status !== 'starting') return false;
        this.#insertEffect(taskId, { kind: 'start_stage', stage_id: stageId, task_id: taskId, role: stage.role, attempt: stage.attempt });
        return true;
      });
      if (queued) this.#onEffectsCommitted();
      return queued;
    });
  }

  /** Queues one `scan_inbox` for the Project unless one is already pending (AD-5). Resolves whether it queued. */
  requestInboxScan(projectId: string): Promise<boolean> {
    return this.#enqueue(() => {
      const queued = this.#store.transaction(() => {
        if (this.#store.getProject(projectId) === undefined) throw new ProjectNotFoundError(projectId);
        const pending = this.#store.pendingEffects().some((row) => row.effect.kind === 'scan_inbox' && row.effect.project_id === projectId);
        if (pending) return false;
        this.#insertEffect(null, { kind: 'scan_inbox', project_id: projectId });
        return true;
      });
      if (queued) this.#onEffectsCommitted();
      return queued;
    });
  }

  /** A button command on a draft in `awaiting_approval`: `change` edits rows; when it did, the card is re-rendered. */
  #draftCommand(taskId: string, change: (now: string) => boolean): Promise<boolean> {
    return this.#enqueue(() => {
      const changed = this.#store.transaction(() => {
        const task = this.#requireTask(taskId);
        if (task.state !== 'awaiting_approval') return false;
        const now = this.#now();
        if (!change(now)) return false;
        this.#store.updateTask(taskId, { updated_at: now });
        this.#insertEffect(taskId, { kind: 'notify', notice_kind: DRAFT_CARD, task_id: taskId });
        return true;
      });
      if (changed) this.#onEffectsCommitted();
      return changed;
    });
  }

  #requireTask(taskId: string): Task {
    const task = this.#store.getTask(taskId);
    if (task === undefined) throw new TaskNotFoundError(taskId);
    return task;
  }

  /**
   * Applies one event to one Task: state, `stage_events` and `effects` in one transaction, then notifies
   * the executor. `rows` writes the rows that belong to the event (a draft's contract) in the same
   * transaction, only when the event is applied.
   */
  applyEvent(taskId: string, event: Event, rows?: EventRows): Promise<ApplyResult> {
    return this.#enqueue(() => {
      const result = this.#store.transaction(() => this.#applyNow(taskId, event, rows));
      if (result.applied && result.effects > 0) {
        this.#onEffectsCommitted();
      }
      return result;
    });
  }

  /**
   * Stores the failing scheduler gate as `tasks.waiting_reason` (AD-11). Not an event: no
   * `stage_events` row, and nothing is written when the value is unchanged. Resolves whether it wrote.
   */
  setWaitingReason(taskId: string, reason: WaitingReason | null): Promise<boolean> {
    const value = reason === null ? null : waitingReasonSchema.parse(reason);
    return this.#enqueue(() =>
      this.#store.transaction(() => {
        const task = this.#store.getTask(taskId);
        if (task === undefined) {
          throw new TaskNotFoundError(taskId);
        }
        if (task.waiting_reason === value) {
          return false;
        }
        this.#store.updateTask(taskId, { waiting_reason: value, updated_at: this.#now() });
        this.#log.debug({ event: 'waiting_reason_set', task_id: taskId, waiting_reason: value }, 'waiting_reason_set');
        return true;
      }),
    );
  }

  /**
   * Stores the resolved Role Config `retries` on a Stage attempt when it launches (AD-4, AD-15), so
   * the retry rule of its `stage_failed` reads it. Not an event: no `stage_events` row.
   */
  setStageRetries(stageId: string, retries: number): Promise<void> {
    return this.#enqueue(() =>
      this.#store.transaction(() => {
        this.#store.updateStage(stageId, { retries });
      }),
    );
  }

  /**
   * Queues one `notify` effect of `noticeKind` for a Task unless one with the same `key` already
   * exists in any status; `key` is stored as `payload.key`. Resolves whether it inserted.
   */
  notifyOnce(taskId: string, noticeKind: string, key: string, payload: Record<string, unknown> = {}): Promise<boolean> {
    return this.#enqueue(() => {
      const inserted = this.#store.transaction(() => {
        if (this.#store.getTask(taskId) === undefined) {
          throw new TaskNotFoundError(taskId);
        }
        if (this.#store.latestNotify(taskId, noticeKind, key) !== undefined) {
          return false;
        }
        this.#insertEffect(taskId, { kind: 'notify', notice_kind: noticeKind, task_id: taskId, payload: { ...payload, key } });
        return true;
      });
      if (inserted) {
        this.#onEffectsCommitted();
      }
      return inserted;
    });
  }

  /**
   * `notifyOnce` for a notice about a Project and no Task: one `notify` effect of `noticeKind` with
   * `project_id`, unless the Project already has one with the same `key` in any status. Resolves whether it inserted.
   */
  notifyProjectOnce(projectId: string, noticeKind: string, key: string, payload: Record<string, unknown> = {}): Promise<boolean> {
    return this.#enqueue(() => {
      const inserted = this.#store.transaction(() => {
        if (this.#store.getProject(projectId) === undefined) throw new ProjectNotFoundError(projectId);
        if (this.#store.latestProjectNotify(projectId, noticeKind, key) !== undefined) return false;
        this.#insertEffect(null, { kind: 'notify', notice_kind: noticeKind, project_id: projectId, payload: { ...payload, key } });
        return true;
      });
      if (inserted) this.#onEffectsCommitted();
      return inserted;
    });
  }

  /** One `back_online` effect per Project with an ACTIVE Task (AD-18). */
  backOnline(gapMs: number): Promise<number> {
    return this.#enqueue(() => {
      const count = this.#store.transaction(() => {
        const projects = this.#store.activeProjects();
        for (const project of projects) {
          this.#insertEffect(null, { kind: 'back_online', project_id: project.id, gap_ms: Math.round(gapMs) });
        }
        return projects.length;
      });
      if (count > 0) {
        this.#onEffectsCommitted();
      }
      return count;
    });
  }

  #context(task: Task): TransitionContext {
    const policy = this.#policy();
    return {
      now: this.#clock.now(),
      newId: this.#newId,
      retriesFor: (role) => policy.roles[role]?.retries ?? DEFAULT_STAGE_RETRIES,
      limits: policy.limits,
      nextTaskNo: () => this.#store.nextTaskNo(task.project_id),
      approvalRefusal: (event) => approvalRefusal(this.#store, task, event.evidence_kinds),
      hasContract: () => this.#store.latestContract(task.id) !== undefined,
      triageCause: () => triageCause(this.#store.stageEventsOfTask(task.id)),
      stuckCause: () => stuckCause(this.#store.stageEventsOfTask(task.id)),
    };
  }

  #applyNow(taskId: string, event: Event, rows?: EventRows): ApplyResult {
    const task = this.#store.getTask(taskId);
    if (task === undefined) {
      throw new TaskNotFoundError(taskId);
    }
    const stage = task.current_stage_id === null ? undefined : this.#store.getStage(task.current_stage_id);
    const now = this.#now();
    const outcome = transition(task, stage, event, this.#context(task));
    const stageId = stageIdOf(event) ?? task.current_stage_id ?? null;

    if (outcome.ignored !== undefined) {
      this.#store.appendStageEvent({
        id: this.#newId(),
        task_id: task.id,
        stage_id: stageId,
        event_type: event.type,
        payload: JSON.stringify(event),
        status: 'ignored',
        ignore_reason: outcome.ignored,
        from_state: task.state,
        to_state: null,
        created_at: now,
      });
      this.#log.debug(
        { event: 'event_ignored', task_id: task.id, stage_id: stageId, event_type: event.type, reason: outcome.ignored, state: task.state },
        'event_ignored',
      );
      return { applied: false, ignored: outcome.ignored };
    }

    if (outcome.stageUpdate !== undefined && stage !== undefined) {
      const update = outcome.stageUpdate;
      this.#store.updateStage(stage.id, {
        status: update.status,
        reason: update.reason,
        ...(update.detail === undefined ? {} : { detail: update.detail }),
        ...(update.status === 'running' ? { started_at: now } : { ended_at: now }),
      });
    }
    if (outcome.startStage !== undefined) {
      this.#store.insertStage({
        id: outcome.startStage.id,
        task_id: task.id,
        role: outcome.startStage.role,
        attempt: outcome.startStage.attempt,
        status: 'starting',
        reason: null,
        created_at: now,
        started_at: null,
        ended_at: null,
      });
    }
    this.#store.updateTask(task.id, { ...outcome.patch, state: outcome.next, updated_at: now });
    if (outcome.projectPatch !== undefined) {
      this.#store.setBootstrapAccepted(task.project_id, outcome.projectPatch.bootstrap_accepted_at);
    }
    this.#store.appendStageEvent({
      id: this.#newId(),
      task_id: task.id,
      stage_id: stageId,
      event_type: event.type,
      payload: JSON.stringify(event),
      status: 'applied',
      ignore_reason: null,
      from_state: task.state,
      to_state: outcome.next,
      created_at: now,
    });
    rows?.(task);
    let effects = 0;
    // The Stage's usage is recorded as an effect of its result event (AD-12); only for the current Stage,
    // so a stale event's usage is never counted. First, so the reading after it is taken promptly.
    const reported = stageIdOf(event);
    if ('usage' in event && event.usage != null && reported !== undefined && reported === task.current_stage_id) {
      this.#insertEffect(task.id, { kind: 'record_cost_sample', stage_id: reported });
      effects++;
    }
    for (const effect of outcome.effects) {
      this.#insertEffect(task.id, effect);
      effects++;
    }
    this.#log.debug(
      { event: 'event_applied', task_id: task.id, stage_id: stageId, event_type: event.type, from: task.state, to: outcome.next },
      'event_applied',
    );
    effects += this.#promotionHooks(task);
    let state = outcome.next;
    for (const derived of outcome.derived) {
      const inner = this.#applyNow(task.id, derived);
      if (inner.applied) {
        state = inner.state;
        effects += inner.effects;
      }
    }
    return { applied: true, state, effects };
  }

  #insertEffect(taskId: string | null, effect: Effect): void {
    const row: EffectRow = {
      effect_id: this.#newId(),
      task_id: taskId,
      kind: effect.kind,
      effect,
      status: 'pending',
      error: null,
      created_at: this.#now(),
      finished_at: null,
    };
    this.#store.insertEffect(row);
  }
}
