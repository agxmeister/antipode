import { existsSync } from 'node:fs';
import { parse as parseYaml } from 'yaml';
import { ANSWER, APPROVE, DISCARD, DRAFT_CARD, DROP, UNDO, USE_PROPOSAL } from '../adapters/telegram/cards/draft-card.ts';
import { INTAKE_REPLY } from '../adapters/telegram/cards/intake-reply.ts';
import { INTAKE_QUESTION, INTERPRETATION_CARD, MAX_QUICK_ANSWERS } from '../adapters/telegram/cards/interpretation-card.ts';
import { stateToast, type CallbackCommand, type InboundMessage } from '../adapters/telegram/poller.ts';
import type { Coordinator } from '../core/coordinator/coordinator.ts';
import { MAX_OPEN_QUESTIONS, recordAnswers, writeDraft, type DraftInput } from '../core/coordinator/drafts.ts';
import { amendRefused, amendRestarts, cancelRefused } from '../core/coordinator/transitions.ts';
import type { InterpretationRow } from '../core/domain/interpretation.ts';
import {
  activeCriteria,
  contractCommitMessage,
  contractFileSchema,
  contractPath,
  INBOX_DIR,
  INBOX_FILE,
  isCompleteContract,
  projectContract,
  slugOf,
  titleFromGoal,
  type IntakeMessageRow,
} from '../core/domain/contract.ts';
import type { EffectOf } from '../core/domain/effects.ts';
import type { Event } from '../core/domain/events.ts';
import { ulid } from '../core/domain/ids.ts';
import { stuckCause } from '../core/domain/loop.ts';
import { EVIDENCE_KINDS, type EvidenceKind } from '../core/domain/recipe.ts';
import { ownerInstructionSchema, type DraftQuestion, type Instruction } from '../core/domain/stage-output/index.ts';
import type { Stage, StageUsage } from '../core/domain/stage.ts';
import { TERMINAL_STATES, type Project, type Task, type TaskState } from '../core/domain/task.ts';
import type { TelegramMessageRow } from '../core/domain/telegram.ts';
import type { Clock } from '../core/ports/clock.ts';
import { silentLog, type Log } from '../core/ports/log.ts';
import type { Repo } from '../core/ports/repo.ts';
import type { Store } from '../core/ports/store.ts';
import { importFailed } from '../adapters/telegram/cards/failure.ts';
import { reportFailure, reportRecipe } from './failures.ts';
import { readRecipe } from './recipe-file.ts';
import type { HookResult, OutputHook } from './stages.ts';

/** Toasts of the Draft card buttons (EXPERIENCE: every tap is acknowledged; `Queued.` per Flow 1). */
export const TOAST = {
  answered: 'Answered.',
  proposal: 'Proposal used.',
  dropped: (acNo: number) => `Dropped AC${acNo}.`,
  queued: 'Queued.',
  discarded: 'Discarded.',
  restored: 'Restored.',
  noRecipe: "Can't approve: the Recipe on main can't be read.",
} as const;

export interface IntakeOptions {
  store: Store;
  coordinator: Pick<
    Coordinator,
    | 'applyEvent'
    | 'createTask'
    | 'approveDraft'
    | 'answerQuestion'
    | 'useProposal'
    | 'dropCriterion'
    | 'requestInboxScan'
    | 'refreshCard'
    | 'correct'
    | 'notifyOnce'
    | 'notifyProjectOnce'
    | 'recordInterpretation'
  >;
  repo: Pick<Repo, 'fetch' | 'mainSha' | 'syncMain' | 'readFile' | 'listTree' | 'addTaskWorktree' | 'commitInWorktree'>;
  clock: Clock;
  /** Read on every use so a SIGHUP reload applies. */
  config: () => { git: { fetch_interval_ms: number } };
  log?: Log;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The key of a scratch draft's source naming the Task its Owner message is about (spec 1-14c). */
export const MESSAGE_TARGET = 'target';
/**
 * How that Task was chosen: `reply:<kind>` (a reply to a bot message of that kind about it), `number` (one `#n`
 * in the text) or `answer` (the Owner picked it in answer to Intake's question).
 */
export const TARGET_ORIGIN = 'target_origin';
/** The key of a rerun's source holding the clarifying question and the Owner's answer: `{question, answer}`. */
export const ANSWER_KEY = 'answer';
/** The key of a promoted draft's source naming its Parking Lot finding (spec 1-17), beside `tap`, the tapped message. */
export const FINDING_SOURCE = 'finding';
/** The key a Correction reply's target was stored under before spec 1-14c (spec 1-11); still read. */
export const CORRECTION_TARGET = 'correction_of';

/** The states of a draft: a reply to its Draft card revises it (CAP-7) instead of targeting it. */
const DRAFT_STATES: readonly TaskState[] = ['draft', 'awaiting_approval', 'discard_pending'];

/** The reply when a Correction went back to its Task (EXPERIENCE Flow 3). */
export function sentBack(taskNo: number): string {
  return `Sent back to #${taskNo}.`;
}

/** What a scratch draft's creation recorded about its Owner message (spec 1-14c). */
export interface MessageSource {
  /** The Task the message is about. */
  target?: string;
  /** How the target was chosen (`TARGET_ORIGIN`). */
  origin?: string;
  /** On a rerun after a clarifying question: the question and the Owner's answer. */
  answer?: { question: string; answer: string };
  /** A promoted draft: the Parking Lot finding it drafts from (spec 1-17). */
  finding?: string;
}

/** The source a scratch draft's `new_draft` event recorded: its target, how it was chosen, and an answer on a rerun. */
export function messageSource(store: Pick<Store, 'stageEventsOfTask'>, taskId: string): MessageSource {
  const created = store.stageEventsOfTask(taskId).find((row) => row.event_type === 'new_draft');
  if (created === undefined) return {};
  const source = (JSON.parse(created.payload) as { source?: Record<string, unknown> }).source ?? {};
  const target = source[MESSAGE_TARGET] ?? source[CORRECTION_TARGET];
  const origin = source[TARGET_ORIGIN] ?? (typeof source[CORRECTION_TARGET] === 'string' ? 'reply:correction_prompt' : undefined);
  const answer = source[ANSWER_KEY] as { question?: unknown; answer?: unknown } | undefined;
  const finding = source[FINDING_SOURCE];
  return {
    ...(typeof finding === 'string' ? { finding } : {}),
    ...(typeof target === 'string' ? { target } : {}),
    ...(typeof origin === 'string' ? { origin } : {}),
    ...(typeof answer?.question === 'string' && typeof answer.answer === 'string' ? { answer: { question: answer.question, answer: answer.answer } } : {}),
  };
}

/** The Task a scratch draft's Owner message is about, as its creation recorded it (spec 1-11, 1-14c). Undefined for any other draft. */
export function correctionTarget(store: Pick<Store, 'stageEventsOfTask'>, taskId: string): string | undefined {
  return messageSource(store, taskId).target;
}

/** A numbered, non-terminal Task of `project` (spec 1-14c targeting). */
export function isOpenTask(task: Task | undefined, project: Pick<Project, 'id'>): task is Task {
  return task !== undefined && task.project_id === project.id && task.task_no !== null && !TERMINAL_STATES.includes(task.state);
}

/**
 * The Task an Owner message is about (spec 1-14c): a reply to any bot message about an open Task of this Project
 * (a Draft card reply that reached here is not a revision only once its Task left the draft states), else exactly
 * one `#n` in the text naming one, else none.
 */
export function messageTarget(
  store: Pick<Store, 'getTask' | 'taskByNo' | 'stagesOfTask' | 'interpretationOfStage'>,
  project: Pick<Project, 'id'>,
  reply: TelegramMessageRow | undefined,
  text: string,
): { task: Task; origin: string } | undefined {
  // The Interpretation card is recorded under its scratch draft: its target is the row's (spec 1-14c).
  if (reply?.kind === INTERPRETATION_CARD && reply.task_id !== null) {
    const row = store
      .stagesOfTask(reply.task_id)
      .map((stage) => store.interpretationOfStage(stage.id))
      .find((r) => r?.target_task_id != null);
    const task = row?.target_task_id == null ? undefined : store.getTask(row.target_task_id);
    if (isOpenTask(task, project)) return { task, origin: `reply:${INTERPRETATION_CARD}` };
  }
  if (reply?.task_id != null) {
    const task = store.getTask(reply.task_id);
    if (isOpenTask(task, project) && !(reply.kind === DRAFT_CARD && DRAFT_STATES.includes(task.state))) return { task, origin: `reply:${reply.kind}` };
  }
  const numbers = new Set([...text.matchAll(/(?<![\w#])#(\d+)\b/g)].map((match) => Number(match[1])));
  if (numbers.size !== 1) return undefined;
  const task = store.taskByNo(project.id, [...numbers][0]!);
  return isOpenTask(task, project) ? { task, origin: 'number' } : undefined;
}

function question(value: DraftQuestion): { text: string; quick_answers: string[] } {
  return typeof value === 'string' ? { text: value, quick_answers: [] } : { text: value.text, quick_answers: value.quick_answers ?? [] };
}

/**
 * Intake drafts from text and the inbox (CAP-6..9; AD-5, AD-9, AD-21), in the composition root: routes
 * Owner text to `new_draft` or `draft_reply`, maps Intake output to rows and `draft_ready`, imports
 * inbox files, runs the Draft card's button commands, and the Branch effects of approval. Every Task
 * change goes through the Coordinator.
 */
export class Intake {
  readonly #store: Store;
  readonly #coordinator: IntakeOptions['coordinator'];
  readonly #repo: IntakeOptions['repo'];
  readonly #clock: Clock;
  readonly #config: IntakeOptions['config'];
  readonly #log: Log;
  /** Monotonic time of each Project's last scan request. */
  readonly #lastScan = new Map<string, number>();

  constructor(options: IntakeOptions) {
    this.#store = options.store;
    this.#coordinator = options.coordinator;
    this.#repo = options.repo;
    this.#clock = options.clock;
    this.#config = options.config;
    this.#log = options.log ?? silentLog;
  }

  #now(): string {
    return this.#clock.now().toISOString();
  }

  /** `origin/main` of the Project's clone, or null when it cannot be read. */
  async #mainSha(project: Project): Promise<string | null> {
    try {
      return (await this.#repo.mainSha(project.name)) ?? null;
    } catch (error) {
      this.#log.warn({ event: 'main_sha_unreadable', project_id: project.id, error: errorText(error) }, 'main_sha_unreadable');
      return null;
    }
  }

  /** The Evidence kinds of the Recipe at `sha` (AD-22), or the reason it cannot be read or is invalid. */
  async #evidenceKinds(project: Project, sha: string): Promise<{ kinds: EvidenceKind[] } | { reason: string }> {
    const recipe = await readRecipe(this.#repo, project.name, sha);
    return recipe.ok ? { kinds: recipe.recipe.evidence_kinds } : { reason: recipe.reason };
  }

  /** `#evidenceKinds`, or `fallback` with one notice per commit when the Recipe gives none (retro A7). */
  async #evidenceKindsOr(project: Project, sha: string | null, fallback: readonly EvidenceKind[]): Promise<EvidenceKind[]> {
    if (sha === null) return [...fallback];
    const result = await this.#evidenceKinds(project, sha);
    if ('kinds' in result) return result.kinds;
    await reportRecipe(this.#coordinator, this.#log, project.id, sha, result.reason);
    return [...fallback];
  }

  #message(taskId: string, sender: IntakeMessageRow['sender'], text: string, messageId: number | null = null): IntakeMessageRow {
    return { id: ulid(), task_id: taskId, sender, text, message_id: messageId, at: this.#now() };
  }

  /**
   * Owner text that is not a command (CAP-7): a reply to a Draft card revises that draft, anything else
   * is a `new_draft` with its own scratch draft and Intake Stage. A reply while the discard is pending
   * undoes it first; a reply while Intake is revising the draft is recorded, and that run's `draft_ready`
   * carries it so Intake reruns with it. Any other text starts Intake on a scratch draft whose source names
   * the Task it is about (`messageTarget`), when there is one (CAP-10, CAP-28).
   */
  async onText(input: InboundMessage): Promise<void> {
    const { project } = input;
    const text = input.text.trim();
    if (project === undefined || text === '') return;
    const reply = input.replyTo;
    if (reply?.kind === DRAFT_CARD && reply.task_id !== null) {
      let task = this.#store.getTask(reply.task_id);
      if (task?.project_id === project.id) {
        if (task.state === 'discard_pending') {
          await this.#coordinator.applyEvent(task.id, { type: 'undone' });
          task = this.#store.getTask(task.id);
        }
        if (task?.state === 'draft' && this.#store.latestContract(task.id) !== undefined) {
          this.#store.insertIntakeMessage(this.#message(task.id, 'owner', text, input.messageId));
          return;
        }
        if (task?.state === 'awaiting_approval') {
          const result = await this.#coordinator.applyEvent(task.id, { type: 'draft_reply', text }, (t) =>
            this.#store.insertIntakeMessage(this.#message(t.id, 'owner', text, input.messageId)),
          );
          if (result.applied) return;
        }
      }
    }
    const target = messageTarget(this.#store, project, reply, text);
    const configSha = await this.#mainSha(project);
    await this.#coordinator.createTask({
      project_id: project.id,
      kind: 'feature',
      config_sha: configSha,
      intake: true,
      source: { text, ...(target === undefined ? {} : { [MESSAGE_TARGET]: target.task.id, [TARGET_ORIGIN]: target.origin }) },
      rows: (task) => this.#store.insertIntakeMessage(this.#message(task.id, 'owner', text, input.messageId)),
    });
  }

  /**
   * The Intake output hook (AD-9): `new_draft` writes the next contract version and its questions,
   * `draft_reply` naming this draft records answers, both ending in `draft_ready`; `not_actionable`
   * cancels a scratch draft silently (a revised draft goes back to its card). On a scratch draft from an Owner
   * message: a `question` with quick answers on the first run goes out alone (`#ask`); a `correction` alone
   * applies to its Task (`#correct`); an `amendment` or `cancel`, with any `new_draft`, waits on an Interpretation
   * card (`#interpret`). Any other mix, or a `draft_reply` naming another draft, is unhandled. A draft promoted from a
   * Parking Lot finding takes exactly one `new_draft` on its first run; any other output cancels it, which reopens the
   * finding, with no question and no reply (spec 1-17).
   */
  readonly outputHook: OutputHook = async ({ task, stage, output, usage }): Promise<Event | HookResult | undefined> => {
    const parsed = ownerInstructionSchema.safeParse(output);
    if (!parsed.success || task.state !== 'draft') return undefined;
    const { instructions } = parsed.data;
    let newDraft: Extract<(typeof instructions)[number], { kind: 'new_draft' }> | undefined;
    let draftReply: Extract<(typeof instructions)[number], { kind: 'draft_reply' }> | undefined;
    let notActionable = false;
    let correction: Extract<Instruction, { kind: 'correction' }> | undefined;
    let amendment: Extract<Instruction, { kind: 'amendment' }> | undefined;
    let cancel: Extract<Instruction, { kind: 'cancel' }> | undefined;
    for (const instruction of instructions) {
      if (instruction.kind === 'new_draft') newDraft = instruction;
      else if (instruction.kind === 'draft_reply') draftReply = instruction;
      else if (instruction.kind === 'not_actionable') notActionable = true;
      else if (instruction.kind === 'correction') correction = instruction;
      else if (instruction.kind === 'amendment') amendment = instruction;
      else cancel = instruction;
    }
    const hasContract = this.#store.latestContract(task.id) !== undefined;
    // A promoted finding's first run (spec 1-17): exactly one `new_draft`, or the draft is retired and the finding reopens.
    const promoted = task.source_finding_id != null && !hasContract;
    if (promoted && !(instructions.length === 1 && newDraft !== undefined)) return { type: 'cancel', stage_id: stage.id, usage };
    const source = hasContract || promoted ? {} : messageSource(this.#store, task.id);
    const message = hasContract || promoted ? undefined : this.#ownerMessage(task.id);
    // A clarifying question on a first message: nothing else from this output acts. A rerun never asks again.
    const asked = parsed.data.question;
    if (message !== undefined && source.answer === undefined && asked !== undefined && (asked.quick_answers ?? []).length > 0) {
      return this.#ask(task, stage, usage, message, source, { text: asked.text, quick_answers: asked.quick_answers ?? [] });
    }
    if (amendment !== undefined || cancel !== undefined) {
      if (hasContract || message === undefined || draftReply !== undefined || notActionable || correction !== undefined) return undefined;
      if (amendment !== undefined && cancel !== undefined) return undefined;
      return this.#interpret(task, stage, usage, message, instructions, amendment, cancel);
    }
    if (correction !== undefined) {
      if (instructions.length > 1 || hasContract) return undefined;
      return this.#correct(task, stage, usage, correction);
    }
    // Owner replies that arrived after this run launched are not in its brief: Intake reruns with them.
    // The row, not the launch-time object, holds `started_at`.
    const startedAt = this.#store.getStage(stage.id)?.started_at ?? stage.started_at;
    const started = startedAt === null ? undefined : Date.parse(startedAt);
    const replies = started === undefined || !hasContract ? [] : this.#store.intakeMessagesOf(task.id).filter((m) => m.sender === 'owner' && Date.parse(m.at) > started);
    const ready: Event = { type: 'draft_ready', stage_id: stage.id, usage, ...(replies.length === 0 ? {} : { reply: replies.map((m) => m.text).join('\n\n') }) };
    if (notActionable) {
      if (newDraft !== undefined || draftReply !== undefined) return undefined;
      return hasContract ? ready : { type: 'cancel', stage_id: stage.id, usage };
    }
    if (draftReply !== undefined && draftReply.draft_id !== task.id) return undefined;
    if (newDraft === undefined && !hasContract) return undefined;
    const project = this.#store.getProject(task.project_id);
    if (project === undefined) return undefined;
    const evidenceKinds = await this.#evidenceKindsOr(project, task.config_sha, EVIDENCE_KINDS);
    let draft: DraftInput | undefined;
    if (newDraft !== undefined) {
      const questions = newDraft.questions.map(question);
      if (parsed.data.question !== undefined && source.answer === undefined) questions.push(question(parsed.data.question));
      draft = { title: newDraft.title, goal: newDraft.goal, criteria: newDraft.criteria, questions: questions.slice(0, MAX_OPEN_QUESTIONS) };
    }
    const answers = draftReply?.answers ?? [];
    return {
      event: ready,
      rows: () => {
        const at = this.#now();
        // Answers first: a revision replaces only the questions still open after them.
        if (answers.length > 0) recordAnswers(this.#store, task.id, answers);
        if (draft !== undefined) writeDraft(this.#store, task.id, draft, evidenceKinds, at);
      },
    };
  };

  /**
   * A Correction (AD-9, CAP-28): `correction{note}` on the Task of this Project it names, applied directly
   * with no confirmation; then the scratch draft is cancelled silently, and the Owner's message gets
   * `Sent back to #n.`, or `#n is ${state} now.` when the Task is no longer in review. Unhandled when the
   * Project has no such Task.
   */
  async #correct(task: Task, stage: Stage, usage: StageUsage | null, correction: Extract<Instruction, { kind: 'correction' }>): Promise<Event | undefined> {
    const target = this.#store.taskByNo(task.project_id, correction.task);
    if (target === undefined) return undefined;
    const result = await this.#coordinator.correct(target.id, correction.note);
    const now = this.#store.getTask(target.id) ?? target;
    const text = result.applied ? sentBack(correction.task) : stateToast(now);
    this.#log.info({ event: 'correction_read', task_id: target.id, draft_id: task.id, stage_id: stage.id, applied: result.applied }, 'correction_read');
    // Keyed by the Stage: a replayed hook never answers twice.
    await this.#coordinator.notifyOnce(task.id, INTAKE_REPLY, stage.id, { text, target_task_id: target.id });
    return { type: 'cancel', stage_id: stage.id, usage };
  }

  /** The Owner message a scratch draft came from: its first Intake message, when the Owner sent it (not an inbox file). */
  #ownerMessage(taskId: string): IntakeMessageRow | undefined {
    const first = this.#store.intakeMessagesOf(taskId)[0];
    return first?.sender === 'owner' ? first : undefined;
  }

  /**
   * A clarifying question (spec 1-14c, EXPERIENCE `Ambiguous Owner Message`): a pending `question` row bound to the
   * target, if any, and its silent question card keyed by the Stage; then the scratch draft is cancelled silently.
   * The answer starts a fresh Intake run on the original message (`Interpretations`).
   */
  async #ask(
    task: Task,
    stage: Stage,
    usage: StageUsage | null,
    message: IntakeMessageRow,
    source: MessageSource,
    asked: { text: string; quick_answers: readonly string[] },
  ): Promise<Event> {
    const target = source.target === undefined ? undefined : this.#store.getTask(source.target);
    const at = this.#now();
    const row: InterpretationRow = {
      id: ulid(),
      stage_id: stage.id,
      draft_id: task.id,
      project_id: task.project_id,
      kind: 'question',
      target_task_id: target?.id ?? null,
      payload: {
        text: message.text,
        message_id: message.message_id,
        config_sha: task.config_sha,
        question: { text: asked.text, quick_answers: asked.quick_answers.slice(0, MAX_QUICK_ANSWERS) },
        target_origin: source.origin ?? null,
      },
      contract_version: target === undefined ? null : (this.#store.latestContract(target.id)?.version ?? null),
      status: 'pending',
      created_at: at,
      updated_at: at,
    };
    await this.#coordinator.recordInterpretation(row, INTAKE_QUESTION);
    this.#log.info({ event: 'intake_question', task_id: target?.id, draft_id: task.id, stage_id: stage.id }, 'intake_question');
    return { type: 'cancel', stage_id: stage.id, usage };
  }

  /**
   * An `amendment` or `cancel`, with any `new_draft` (AD-9, spec 1-14c), on the open Task of this Project it names:
   * a pending `confirm` row and its Interpretation card keyed by the Stage, then the scratch draft is cancelled
   * silently. Refused with no card (`#n is ${state} now.`) where the Coordinator would refuse it. Unhandled when no
   * such Task exists, or when the amended criteria use a kind outside the Recipe's `evidence_kinds` or are infeasible.
   */
  async #interpret(
    task: Task,
    stage: Stage,
    usage: StageUsage | null,
    message: IntakeMessageRow,
    instructions: readonly Instruction[],
    amendment: Extract<Instruction, { kind: 'amendment' }> | undefined,
    cancel: Extract<Instruction, { kind: 'cancel' }> | undefined,
  ): Promise<Event | undefined> {
    const named = (amendment ?? cancel)!.task;
    const project = this.#store.getProject(task.project_id);
    const target = this.#store.taskByNo(task.project_id, named);
    if (project === undefined || target === undefined || target.task_no === null) return undefined;
    const evidenceKinds = await this.#evidenceKindsOr(project, task.config_sha, EVIDENCE_KINDS);
    if (amendment?.criteria.some((c) => c.infeasible !== undefined || !evidenceKinds.includes(c.required_evidence)) === true) return undefined;
    // A draft being revised or already discarded is never named by `cancel` (as `/cancel`, controls `NOT_CANCELLABLE`).
    const refused =
      TERMINAL_STATES.includes(target.state) ||
      (amendment !== undefined ? amendRefused(target) : cancelRefused(target) || target.state === 'draft' || target.state === 'discard_pending');
    if (refused) {
      this.#log.info({ event: 'interpretation_refused', task_id: target.id, draft_id: task.id, stage_id: stage.id, state: target.state }, 'interpretation_refused');
      // Keyed by the Stage: a replayed hook never answers twice.
      await this.#coordinator.notifyOnce(task.id, INTAKE_REPLY, stage.id, { text: stateToast(target), target_task_id: target.id });
      return { type: 'cancel', stage_id: stage.id, usage };
    }
    const at = this.#now();
    const row: InterpretationRow = {
      id: ulid(),
      stage_id: stage.id,
      draft_id: task.id,
      project_id: task.project_id,
      kind: 'confirm',
      target_task_id: target.id,
      payload: {
        text: message.text,
        message_id: message.message_id,
        config_sha: task.config_sha,
        instructions: [...instructions],
        target_state: target.state,
        restarts: amendment !== undefined && amendRestarts(target, stuckCause(this.#store.stageEventsOfTask(target.id))),
        evidence_kinds: evidenceKinds,
      },
      contract_version: this.#store.latestContract(target.id)?.version ?? null,
      status: 'pending',
      created_at: at,
      updated_at: at,
    };
    await this.#coordinator.recordInterpretation(row, INTERPRETATION_CARD);
    this.#log.info({ event: 'interpretation_read', task_id: target.id, draft_id: task.id, stage_id: stage.id }, 'interpretation_read');
    return { type: 'cancel', stage_id: stage.id, usage };
  }

  /** Requests a fetch and inbox scan of every registered Project at boot and every `git.fetch_interval_ms` (AD-5). */
  async tick(): Promise<void> {
    const mono = this.#clock.monotonicMs();
    const interval = this.#config().git.fetch_interval_ms;
    for (const project of this.#store.listProjects()) {
      if (project.repo_url === null) continue;
      const last = this.#lastScan.get(project.id);
      if (last !== undefined && mono - last < interval) continue;
      this.#lastScan.set(project.id, mono);
      try {
        await this.#coordinator.requestInboxScan(project.id);
      } catch (error) {
        this.#log.error({ event: 'inbox_scan_request_failed', project_id: project.id, error: errorText(error) }, 'inbox_scan_request_failed');
      }
    }
  }

  /**
   * The `scan_inbox` handler (AD-5, CAP-6): fetch, fast-forward `_main`, then offer every new
   * `.antipod/inbox/*.yaml|*.md` on `main`. A `(path, blob_sha)` already recorded is never offered
   * again; a new blob at a path whose Task is still open waits; one whose Task is terminal is a new draft.
   */
  async scanInbox(effect: EffectOf<'scan_inbox'>): Promise<void> {
    const project = this.#store.getProject(effect.project_id);
    if (project === undefined || project.repo_url === null) return;
    const fields = { project_id: project.id };
    try {
      await this.#repo.fetch(project.name);
    } catch (error) {
      this.#log.warn({ event: 'inbox_fetch_failed', ...fields, error: errorText(error) }, 'inbox_fetch_failed');
      return;
    }
    const sha = await this.#mainSha(project);
    if (sha === null) return;
    await this.#repo.syncMain(project.name).catch((error: unknown) => {
      this.#log.warn({ event: 'main_sync_failed', ...fields, error: errorText(error) }, 'main_sync_failed');
    });
    const entries = await this.#repo.listTree(project.name, sha, INBOX_DIR);
    const evidenceKinds = await this.#evidenceKindsOr(project, sha, []);
    for (const entry of entries) {
      if (!INBOX_FILE.test(entry.path) || this.#store.getContractSource(project.id, entry.path, entry.blob_sha) !== undefined) continue;
      const open = this.#store.contractSourcesAt(project.id, entry.path).some((row) => {
        const task = this.#store.getTask(row.task_id);
        return task !== undefined && !TERMINAL_STATES.includes(task.state);
      });
      if (open) continue;
      try {
        const text = await this.#repo.readFile(project.name, sha, entry.path);
        if (text === undefined) continue;
        await this.#import(project, sha, entry, text, evidenceKinds);
        this.#log.info({ event: 'inbox_imported', ...fields, path: entry.path, blob_sha: entry.blob_sha }, 'inbox_imported');
      } catch (error) {
        // One bad file never stops the others; it is offered again at the next scan, and the Owner is told once.
        this.#log.error({ event: 'inbox_import_failed', ...fields, path: entry.path, blob_sha: entry.blob_sha, error: errorText(error) }, 'inbox_import_failed');
        await reportFailure(this.#coordinator, this.#log, fields, `inbox:${entry.path}:${entry.blob_sha}`, importFailed(entry.path), error);
      }
    }
  }

  /** A complete Task Contract becomes rows and a Draft card with no Stage; any other file goes through Intake. */
  async #import(project: Project, sha: string, entry: { path: string; blob_sha: string }, text: string, evidenceKinds: readonly EvidenceKind[]): Promise<void> {
    const at = this.#now();
    const source = { path: entry.path, blob_sha: entry.blob_sha };
    const recordSource = (task: Task): void => {
      this.#store.insertContractSource({ project_id: project.id, ...source, task_id: task.id, created_at: at });
      this.#store.insertIntakeMessage(this.#message(task.id, 'inbox', `${entry.path}\n\n${text}`));
    };
    if (entry.path.endsWith('.yaml')) {
      let document: unknown;
      try {
        document = parseYaml(text);
      } catch {
        document = undefined;
      }
      const file = contractFileSchema.safeParse(document);
      if (file.success && isCompleteContract(file.data, evidenceKinds)) {
        const contract = file.data;
        await this.#coordinator.createTask({
          project_id: project.id,
          kind: 'feature',
          config_sha: sha,
          ready: true,
          source,
          ...(contract.iteration_budget === undefined ? {} : { budget_limit: contract.iteration_budget }),
          rows: (task) => {
            recordSource(task);
            const criteria = activeCriteria(contract.criteria.map((c) => ({ ...c, status: c.status ?? 'active' }))).map((c) => ({
              text: c.text,
              required_evidence: c.required_evidence as EvidenceKind,
            }));
            writeDraft(this.#store, task.id, { title: contract.title, goal: contract.goal, criteria, questions: [], depends_on: contract.depends_on }, evidenceKinds, at);
          },
        });
        return;
      }
    }
    await this.#coordinator.createTask({ project_id: project.id, kind: 'feature', config_sha: sha, intake: true, source, rows: recordSource });
  }

  /** The `prepare_branch` handler: Branch `antipod/<task_no>-<slug>` and worktree from `config_sha` (AD-5). Idempotent. */
  async prepareBranch(effect: EffectOf<'prepare_branch'>): Promise<string> {
    const task = this.#store.getTask(effect.task_id);
    if (task === undefined || task.task_no === null) throw new Error(`task ${effect.task_id} has no number`);
    const project = this.#store.getProject(task.project_id);
    if (project === undefined) throw new Error(`project ${task.project_id} does not exist`);
    const base = task.config_sha ?? (await this.#mainSha(project));
    if (base === null) throw new Error(`${project.name} has no main to branch from`);
    return this.#repo.addTaskWorktree(project.name, task.task_no, task.slug ?? slugOf(task.title ?? 'task'), base);
  }

  /**
   * The launch gate in front of a non-Intake Stage (spec 1-8 follow-up): the Implementer of a feature Task
   * launches on a Branch holding the latest contract version; any other Stage gets its worktree back when
   * `cwd` is missing. Both steps are idempotent, so every Implementer launch (retries included) re-checks
   * the contract and commits only when the Branch lacks it. A throw names the step, and the Stage runner
   * turns it into a `launch` failure the Stuck card shows.
   */
  async prepareWorkspace(task: Task, stage: Stage, cwd: string): Promise<void> {
    const contract = stage.role === 'implementer' && task.kind === 'feature';
    if (!contract && existsSync(cwd)) return;
    try {
      if (contract) await this.commitContract({ kind: 'commit_contract', task_id: task.id });
      else await this.prepareBranch({ kind: 'prepare_branch', task_id: task.id });
    } catch (error) {
      throw new Error(`${contract ? 'contract commit' : 'Branch setup'} failed: ${errorText(error)}`, { cause: error });
    }
  }

  /**
   * The `commit_contract` handler (AD-21): writes `.antipod/tasks/<task_no>.yaml` from the rows and
   * commits `antipod: contract v<version>` on the Branch, removing the source inbox file while it is
   * still the imported blob (so only the first commit does, and a newer blob there is kept). Commits nothing when the Branch already holds this version.
   */
  async commitContract(effect: EffectOf<'commit_contract'>): Promise<void> {
    const task = this.#store.getTask(effect.task_id);
    const contract = this.#store.latestContract(effect.task_id);
    if (task === undefined || contract === undefined || task.task_no === null) return;
    const worktree = await this.prepareBranch({ kind: 'prepare_branch', task_id: task.id });
    const yaml = projectContract({
      task_no: task.task_no,
      version: contract.version,
      title: task.title ?? titleFromGoal(contract.goal),
      goal: contract.goal,
      depends_on: contract.depends_on,
      criteria: this.#store.criteriaOf(task.id),
    });
    const source = this.#store.contractSourceOfTask(task.id);
    const removals = source === undefined ? [] : [{ path: source.path, blob_sha: source.blob_sha }];
    const commit = await this.#repo.commitInWorktree(worktree, { [contractPath(task.task_no)]: yaml }, removals, contractCommitMessage(contract.version));
    this.#log.info({ event: 'contract_committed', task_id: task.id, version: contract.version, commit: commit ?? null }, 'contract_committed');
  }

  /**
   * The Draft card's redraw payload: from the rows, with `Discarded` for a discarded draft. Undefined for a
   * Task cancelled any other way, which the card cannot show: it then only loses its buttons.
   */
  #redrawPayload(task: Task): Record<string, unknown> | undefined {
    if (task.state !== 'cancelled') return {};
    const entry = this.#store.stageEventsOfTask(task.id).findLast((row) => row.status === 'applied' && row.to_state === 'cancelled');
    return entry?.from_state === 'discard_pending' ? { closed: 'discarded' } : undefined;
  }

  /**
   * The Draft card's buttons (AD-9, AD-10): Coordinator commands bound to the states they act in. A tap that
   * cannot act names the Task's state and redraws the card (EXPERIENCE.md → Stale button).
   */
  callbacks(): Array<[string, CallbackCommand]> {
    const open = ['awaiting_approval'] as const;
    const stale = { stale: true };
    const redraw = {
      redraw: async (task: Task) => {
        const payload = this.#redrawPayload(task);
        return payload !== undefined && (await this.#coordinator.refreshCard(task.id, DRAFT_CARD, task.state, payload));
      },
    };
    const argNumber = (args: Record<string, unknown>, key: string): number => Number(args[key]);
    return [
      [
        ANSWER,
        {
          states: open,
          stale: redraw,
          handle: async ({ callback, task }) => {
            const ok = await this.#coordinator.answerQuestion(task!.id, argNumber(callback.args, 'q_no'), String(callback.args['answer']));
            return ok ? { toast: TOAST.answered } : stale;
          },
        },
      ],
      [
        USE_PROPOSAL,
        {
          states: open,
          stale: redraw,
          handle: async ({ callback, task }) => ((await this.#coordinator.useProposal(task!.id, argNumber(callback.args, 'ac_no'))) ? { toast: TOAST.proposal } : stale),
        },
      ],
      [
        DROP,
        {
          states: open,
          stale: redraw,
          handle: async ({ callback, task }) => {
            const acNo = argNumber(callback.args, 'ac_no');
            return (await this.#coordinator.dropCriterion(task!.id, acNo)) ? { toast: TOAST.dropped(acNo) } : stale;
          },
        },
      ],
      [
        APPROVE,
        {
          states: open,
          stale: redraw,
          handle: async ({ task }) => {
            const project = this.#store.getProject(task!.project_id);
            if (project === undefined) return stale;
            // `config_sha` and feasibility come from the current `main`, not the last periodic fetch.
            await this.#repo.fetch(project.name).catch((error: unknown) => {
              this.#log.warn({ event: 'approve_fetch_failed', project_id: project.id, error: errorText(error) }, 'approve_fetch_failed');
            });
            const sha = (await this.#mainSha(project)) ?? task!.config_sha;
            const recipe = sha === null ? undefined : await this.#evidenceKinds(project, sha);
            if (recipe === undefined || !('kinds' in recipe)) return { toast: TOAST.noRecipe };
            const result = await this.#coordinator.approveDraft(task!.id, { config_sha: sha, evidence_kinds: recipe.kinds });
            return { toast: result.ok ? TOAST.queued : `Can't approve: ${result.reason}` };
          },
        },
      ],
      [
        DISCARD,
        {
          states: open,
          stale: redraw,
          handle: async ({ task }) => ((await this.#coordinator.applyEvent(task!.id, { type: 'discarded' })).applied ? { toast: TOAST.discarded } : stale),
        },
      ],
      [
        UNDO,
        {
          states: ['discard_pending'],
          stale: redraw,
          handle: async ({ task }) => ((await this.#coordinator.applyEvent(task!.id, { type: 'undone' })).applied ? { toast: TOAST.restored } : stale),
        },
      ],
    ];
  }
}
