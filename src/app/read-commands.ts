import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { CardEnv } from '../adapters/telegram/cards/card.ts';
import { STATE_WORDS } from '../adapters/telegram/cards/card.ts';
import { PHOTO_KINDS } from '../adapters/telegram/cards/evidence-media.ts';
import { candidatesMessage, CONTROL_COPY, controlReply } from '../adapters/telegram/cards/controls.ts';
import { costReply, PICK_COST, projectCostText, taskCostText } from '../adapters/telegram/cards/cost.ts';
import { parkedMessages } from '../adapters/telegram/cards/parked.ts';
import {
  evidenceArchive,
  logReply,
  messageLink,
  PEEK_STATES,
  peekReply,
  PICK_EVIDENCE,
  PICK_LOG,
  PICK_PEEK,
  READ_COPY,
  roleName,
  RUNNING_STATES,
  STATUS_PLACES,
  statusReply,
  type LogAttachment,
  type LogEntry,
  type PeekVisual,
} from '../adapters/telegram/cards/read-replies.ts';
import type { CallbackCommand, CommandHandler, CommandInput } from '../adapters/telegram/poller.ts';
import { isMergedToMain, OPEN_REVIEW_STATES } from '../core/coordinator/scheduler.ts';
import { STAGE_ROLES } from '../core/coordinator/transitions.ts';
import { currentRows, extensionOf, MAX_UPLOAD_BYTES, VIDEO_EXTENSIONS } from '../core/domain/evidence.ts';
import { STAGE_RESTART } from '../core/domain/stage.ts';
import { projectDisplayName, TASK_STATES, type Project, type Task } from '../core/domain/task.ts';
import type { OutboxDraft } from '../core/domain/telegram.ts';
import type { AgentRunner } from '../core/ports/agent-runner.ts';
import type { Clock } from '../core/ports/clock.ts';
import type { EvidenceStore } from '../core/ports/evidence-store.ts';
import type { Store } from '../core/ports/store.ts';
import { resolveTarget } from './controls.ts';

export const PEEK_COMMAND = 'peek';
export const STATUS_COMMAND = 'status';
export const EVIDENCE_COMMAND = 'evidence';
export const LOG_COMMAND = 'log';
export const COST_COMMAND = 'cost';
export const PARKED_COMMAND = 'parked';

/** A file under `ANTIPOD_OUT` is shown by a Peek only once it is this old: closed, not half-written (AD-8). */
export const PEEK_SETTLE_MS = 2_000;
const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(['png', 'jpg', 'jpeg', 'webp']);
/** Telegram's `sendPhoto` limit; a bigger image is not shown. */
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const PEEK_VIDEO_EXTENSIONS: ReadonlySet<string> = new Set(VIDEO_EXTENSIONS);
/** Evidence kinds a Peek can show: images as photos, a screencast as a video. */
const VISUAL_EVIDENCE: ReadonlySet<string> = new Set([...PHOTO_KINDS, 'screencast']);
/** Coordinator-run steps have no `stage_id`; `/log` attaches their logs by name. */
const COORDINATOR_STEPS: readonly string[] = ['test', 'release'];

export interface ReadCommandsOptions {
  store: Pick<
    Store,
    | 'getTask'
    | 'taskByNo'
    | 'tasksInStates'
    | 'queuedTasks'
    | 'dependenciesOf'
    | 'getStage'
    | 'stagesOfTask'
    | 'stepRunsOfStage'
    | 'stepRunsOfTask'
    | 'latestCardOfTask'
    | 'listProjects'
    | 'costSamplesOfTask'
    | 'costSamplesOfProject'
    | 'latestUsageSample'
    | 'openParkedOfProject'
  >;
  /** The live stream of a running Stage (`AgentRunner.observe`, AD-8). */
  runner: Pick<AgentRunner, 'observe'>;
  /** Evidence rows: a Peek's fallback visual. */
  evidence: Pick<EvidenceStore, 'evidenceOf'>;
  /** `$ANTIPOD_HOME/data`: Stage transcripts, step logs and `ANTIPOD_OUT` live under it. */
  dataDir: string;
  clock: Clock;
  /** Queues a reply with its `callbacks` rows in one transaction (`TelegramMessenger.replyControl`). */
  reply: (chatId: number, render: (env: CardEnv) => OutboxDraft[]) => void;
}

/** Where a reply goes: the chat, and the message it answers (the command, or the tapped `Which Task?`). */
interface Answer {
  chatId: number;
  replyTo: number | undefined;
}

type TaskCommand = typeof PEEK_COMMAND | typeof EVIDENCE_COMMAND | typeof LOG_COMMAND | typeof COST_COMMAND;

const PICKS: Readonly<Record<TaskCommand, string>> = { peek: PICK_PEEK, evidence: PICK_EVIDENCE, log: PICK_LOG, cost: PICK_COST };

/** The size of a regular file at `path`; undefined when there is none. */
async function fileSize(path: string): Promise<number | undefined> {
  try {
    const info = await stat(path);
    return info.isFile() ? info.size : undefined;
  } catch {
    return undefined;
  }
}

/** Every regular file under `dir`, recursively; none when it does not exist. */
async function filesUnder(dir: string): Promise<Array<{ path: string; mtimeMs: number; size: number }>> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true, recursive: true });
  } catch {
    return [];
  }
  const files: Array<{ path: string; mtimeMs: number; size: number }> = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    try {
      const info = await stat(path);
      files.push({ path, mtimeMs: info.mtimeMs, size: info.size });
    } catch {
      // Gone since the listing: not shown.
    }
  }
  return files;
}

/**
 * The read-only commands (CAP-25, CAP-28 Peek and status, CAP-31, CAP-32, CAP-33): `/peek`, `/status`, `/evidence`, `/log`, `/cost` and `/parked`
 * over the `/cancel` resolver, and their `Which Task?` buttons. Each reads rows and files and queues one silent
 * reply group; none applies a Coordinator event, writes an effect or runs Intake.
 */
export class ReadCommands {
  readonly #store: ReadCommandsOptions['store'];
  readonly #runner: ReadCommandsOptions['runner'];
  readonly #evidence: ReadCommandsOptions['evidence'];
  readonly #dataDir: string;
  readonly #clock: Clock;
  readonly #reply: ReadCommandsOptions['reply'];

  constructor(options: ReadCommandsOptions) {
    this.#store = options.store;
    this.#runner = options.runner;
    this.#evidence = options.evidence;
    this.#dataDir = options.dataDir;
    this.#clock = options.clock;
    this.#reply = options.reply;
  }

  commands(): Array<[string, CommandHandler]> {
    return [
      [PEEK_COMMAND, (input) => (input.stale ? undefined : this.#taskCommand(input, PEEK_COMMAND))],
      [STATUS_COMMAND, (input) => this.#status(input)],
      [EVIDENCE_COMMAND, (input) => this.#taskCommand(input, EVIDENCE_COMMAND)],
      [LOG_COMMAND, (input) => this.#taskCommand(input, LOG_COMMAND)],
      [COST_COMMAND, (input) => this.#cost(input)],
      [PARKED_COMMAND, (input) => this.#parked(input)],
    ];
  }

  /** No `states`: a tap always answers, as a reply to the `Which Task?` message. */
  callbacks(): Array<[string, CallbackCommand]> {
    return (Object.keys(PICKS) as TaskCommand[]).map((command) => [
      PICKS[command],
      {
        handle: async ({ task, chatId, messageId }) => {
          if (task !== undefined && chatId !== undefined) await this.#run(command, { chatId, replyTo: messageId }, task);
          return {};
        },
      },
    ]);
  }

  #text(answer: Answer, text: string, taskId: string | null = null): void {
    this.#reply(answer.chatId, () => controlReply(text, answer.replyTo, taskId));
  }

  /** The Tasks of the Project a command with no target picks from. */
  #candidates(project: Project, command: TaskCommand): Task[] {
    const tasks = this.#store.tasksInStates(command === PEEK_COMMAND ? PEEK_STATES : TASK_STATES).filter((task) => task.project_id === project.id && task.task_no !== null);
    if (command === PEEK_COMMAND) return tasks;
    if (command === EVIDENCE_COMMAND) return tasks.filter((task) => task.review_round >= 1);
    return tasks.filter((task) => this.#store.stagesOfTask(task.id).length > 0);
  }

  /** Targeting as `/cancel`: reply → `#n` → the single candidate → `Which Task?`. */
  async #taskCommand(input: CommandInput, command: TaskCommand): Promise<void> {
    const project = input.project;
    if (project === undefined) return;
    const answer: Answer = { chatId: input.chatId, replyTo: input.messageId };
    const target = resolveTarget(this.#store, project, input.replyTo, input.args);
    if (target.kind === 'unknown') {
      this.#text(answer, CONTROL_COPY.unknown(target.label, projectDisplayName(project.name)));
      return;
    }
    // An unnumbered draft has no `#n` to show: a reply to its card counts as no target.
    if (target.kind === 'task' && target.task.task_no !== null) {
      await this.#run(command, answer, target.task);
      return;
    }
    const candidates = this.#candidates(project, command);
    if (candidates.length === 1) {
      await this.#run(command, answer, candidates[0]!);
    } else if (candidates.length > 1) {
      this.#reply(input.chatId, (env) => candidatesMessage(candidates, input.messageId, env, PICKS[command]));
    } else if (command === PEEK_COMMAND) {
      const next = this.#store.queuedTasks().find((task) => task.project_id === project.id && task.task_no !== null);
      this.#text(answer, next === undefined ? READ_COPY.nothingRunning : READ_COPY.nextUp(next.task_no as number));
    } else {
      this.#text(answer, command === EVIDENCE_COMMAND ? READ_COPY.noEvidence : READ_COPY.noLogs);
    }
  }

  async #run(command: TaskCommand, answer: Answer, task: Task): Promise<void> {
    // Re-read: a tapped button names a Task that may have moved on since `Which Task?`.
    const current = this.#store.getTask(task.id) ?? task;
    if (command === PEEK_COMMAND) await this.#peek(answer, current);
    else if (command === EVIDENCE_COMMAND) this.#evidenceArchive(answer, current);
    else if (command === COST_COMMAND) this.#taskCost(answer, current);
    else await this.#log(answer, current);
  }

  // ------------------------------------------------------------------------------------------- /peek

  /** A Peek reads ephemeral data and records nothing (AD-8). */
  async #peek(answer: Answer, task: Task): Promise<void> {
    if (!PEEK_STATES.includes(task.state)) {
      this.#text(answer, READ_COPY.nothingToPeek(task.task_no as number, task.state), task.id);
      return;
    }
    const stage = task.current_stage_id === null ? undefined : this.#store.getStage(task.current_stage_id);
    const observed = stage === undefined ? undefined : this.#runner.observe(stage.id);
    const first = observed?.last_text.split('\n').find((line) => line.trim() !== '');
    const now = this.#clock.now().getTime();
    const started = stage?.started_at ?? stage?.created_at;
    const elapsedMs = observed?.elapsed_ms ?? (started == null ? 0 : now - Date.parse(started));
    const visual = await this.#peekVisual(task, stage?.id, now);
    const role = stage?.role ?? STAGE_ROLES[task.state] ?? task.state;
    this.#reply(answer.chatId, () => peekReply({ task, role, line: first ?? STATE_WORDS[task.state], elapsedMs, visual }, answer.replyTo));
  }

  /**
   * The newest closed image or video (mtime over 2 s old) under `ANTIPOD_OUT` of the current Stage's newest
   * step run, else the newest current visual Evidence row of the Task, else none (AD-8).
   */
  async #peekVisual(task: Task, stageId: string | undefined, now: number): Promise<PeekVisual | undefined> {
    const run = stageId === undefined ? undefined : this.#store.stepRunsOfStage(stageId)[0];
    if (run !== undefined) {
      const newest = (await filesUnder(join(this.#dataDir, 'steps', run.id, 'out')))
        .filter((file) => {
          const ext = extensionOf(file.path);
          // A file Telegram would refuse (empty, or over the photo or upload limit) is skipped, not sent.
          const sendable = IMAGE_EXTENSIONS.has(ext) ? file.size <= MAX_PHOTO_BYTES : PEEK_VIDEO_EXTENSIONS.has(ext) && file.size <= MAX_UPLOAD_BYTES;
          return sendable && file.size > 0 && file.mtimeMs < now - PEEK_SETTLE_MS;
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs)[0];
      if (newest !== undefined) return { file_path: newest.path, video: PEEK_VIDEO_EXTENSIONS.has(extensionOf(newest.path)) };
    }
    for (let round = task.review_round + 1; round >= 1; round--) {
      const row = currentRows(this.#evidence.evidenceOf(task.id, round))
        .filter((each) => VISUAL_EVIDENCE.has(each.kind))
        .at(-1);
      if (row !== undefined) return { file_path: join(this.#dataDir, row.path), video: row.kind === 'screencast' };
    }
    return undefined;
  }

  // ----------------------------------------------------------------------------------------- /status

  #status(input: CommandInput): void {
    const project = input.project;
    if (project === undefined) return;
    const all = this.#store.tasksInStates(TASK_STATES).filter((task) => task.task_no !== null);
    const tasks = all.filter((task) => task.project_id === project.id);
    const links = new Map<string, string>();
    for (const task of tasks) {
      if (STATUS_PLACES[task.state]?.group !== 'needs_you') continue;
      const card = this.#store.latestCardOfTask(task.id);
      const link = card === undefined || card.chat_id !== input.chatId ? undefined : messageLink(card.chat_id, card.message_id);
      if (link !== undefined) links.set(task.id, link);
    }
    const elsewhere = this.#store
      .listProjects()
      .filter((other) => other.id !== project.id && other.telegram_chat_id !== null)
      .map((other) => ({
        name: projectDisplayName(other.name),
        running: all.filter((task) => task.project_id === other.id && RUNNING_STATES.includes(task.state)).length,
      }));
    const openReviews = all.filter((task) => OPEN_REVIEW_STATES.includes(task.state)).length;
    const blockers = new Map<string, number[]>();
    for (const task of tasks) {
      if (task.state !== 'waiting_on_dependencies') continue;
      const waiting = this.#store.dependenciesOf(task.id).filter((dep) => !isMergedToMain(dep));
      blockers.set(task.id, waiting.flatMap((dep) => (dep.task_no === null ? [] : [dep.task_no])).sort((a, b) => a - b));
    }
    this.#reply(input.chatId, () => statusReply({ tasks, links, elsewhere, openReviews, blockers }, input.messageId));
  }

  // ------------------------------------------------------------------------------------------- /cost

  /**
   * `/cost` (CAP-31, AD-12): targeted like the other read commands (reply → `#n`), one Task's Stage samples;
   * with no target, the Project's window, top Tasks and total. Reads `cost_samples` and `usage_samples` only.
   */
  #cost(input: CommandInput): void {
    const project = input.project;
    if (project === undefined) return;
    const answer: Answer = { chatId: input.chatId, replyTo: input.messageId };
    const target = resolveTarget(this.#store, project, input.replyTo, input.args);
    if (target.kind === 'unknown') {
      this.#text(answer, CONTROL_COPY.unknown(target.label, projectDisplayName(project.name)));
      return;
    }
    // An unnumbered draft has no `#n` to show: a reply to its card counts as no target.
    if (target.kind === 'task' && target.task.task_no !== null) {
      this.#taskCost(answer, target.task);
      return;
    }
    const samples = this.#store.costSamplesOfProject(project.id);
    const tasks = new Map(this.#store.tasksInStates(TASK_STATES).filter((task) => task.project_id === project.id).map((task) => [task.id, task]));
    const latest = this.#store.latestUsageSample();
    const now = this.#clock.now();
    this.#reply(answer.chatId, (env) => costReply(projectCostText({ samples, tasks, latest, now }, env), answer.replyTo));
  }

  #taskCost(answer: Answer, task: Task): void {
    const samples = this.#store.costSamplesOfTask(task.id);
    this.#reply(answer.chatId, () => costReply(taskCostText(task, samples), answer.replyTo, task.id));
  }

  // ----------------------------------------------------------------------------------------- /parked

  /**
   * `/parked` (CAP-33, spec 1-17): one silent message per open finding of every Task of the Project, cancelled Tasks
   * included, `task_no` then `P${n}` order, each with `→ Task` · `Dismiss`; `Parking Lot is empty.` when there is none.
   */
  #parked(input: CommandInput): void {
    const project = input.project;
    if (project === undefined) return;
    const findings = this.#store.openParkedOfProject(project.id);
    this.#reply(input.chatId, (env) => parkedMessages(findings, input.messageId, env));
  }

  // --------------------------------------------------------------------------------------- /evidence

  #evidenceArchive(answer: Answer, task: Task): void {
    if (task.review_round < 1) {
      this.#text(answer, READ_COPY.taskNoEvidence(task.task_no as number), task.id);
      return;
    }
    this.#reply(answer.chatId, (env) => evidenceArchive(task, answer.replyTo, env));
  }

  // -------------------------------------------------------------------------------------------- /log

  /**
   * One line per Stage attempt, then the files that exist, in time order: each Stage transcript
   * (`data/stages/<id>.jsonl`) and step log (`data/steps/<run>/log`). Never a link (NFR-5).
   */
  async #log(answer: Answer, task: Task): Promise<void> {
    const now = this.#clock.now().getTime();
    const stages = this.#store.stagesOfTask(task.id);
    const entries: LogEntry[] = stages.map((stage) => {
      const start = Date.parse(stage.started_at ?? stage.created_at);
      const end = stage.ended_at === null ? now : Date.parse(stage.ended_at);
      return { role: stage.role, status: stage.status, reason: stage.reason, durationMs: Math.max(0, end - start) };
    });
    const candidates: Array<{ at: string; file_path: string; caption: string }> = [];
    const runIds = new Set<string>();
    for (const stage of stages) {
      // A restart relaunches the same attempt (AD-18): the interrupted transcript says so, or the two captions would match.
      const interrupted = stage.reason === STAGE_RESTART ? ' · restart' : '';
      candidates.push({ at: stage.created_at, file_path: join(this.#dataDir, 'stages', `${stage.id}.jsonl`), caption: `${roleName(stage.role)} · attempt ${stage.attempt}${interrupted}` });
      for (const run of this.#store.stepRunsOfStage(stage.id)) {
        runIds.add(run.id);
        candidates.push({ at: run.started_at, file_path: join(this.#dataDir, 'steps', run.id, 'log'), caption: `${run.step} log` });
      }
    }
    for (const step of COORDINATOR_STEPS) {
      for (const run of this.#store.stepRunsOfTask(task.id, step)) {
        if (runIds.has(run.id)) continue;
        runIds.add(run.id);
        candidates.push({ at: run.started_at, file_path: join(this.#dataDir, 'steps', run.id, 'log'), caption: `${run.step} log` });
      }
    }
    // Stable: a Stage's transcript stays before the step runs it started.
    candidates.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const files: LogAttachment[] = [];
    for (const candidate of candidates) {
      const size = await fileSize(candidate.file_path);
      // Telegram refuses an empty upload and one over its limit; only files that exist and fit are attached.
      if (size !== undefined && size > 0 && size <= MAX_UPLOAD_BYTES) files.push({ file_path: candidate.file_path, caption: candidate.caption });
    }
    this.#reply(answer.chatId, () => logReply(task, entries, files, answer.replyTo));
  }
}
