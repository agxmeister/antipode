import {
  cancelClosedEdit,
  cancelConfirmEdit,
  cancelConfirmMessage,
  candidatesEdit,
  candidatesMessage,
  CONTROL_CANCEL,
  CONTROL_COPY,
  CONTROL_KEEP,
  controlReply,
  discardEdit,
  discardReply,
  PICK_CANCEL,
  TASK_CANDIDATES,
} from '../adapters/telegram/cards/controls.ts';
import type { CardEnv } from '../adapters/telegram/cards/card.ts';
import type { Coordinator } from '../core/coordinator/coordinator.ts';
import { cancelRefused, UNCANCELLABLE_STATES } from '../core/coordinator/transitions.ts';
import { stateToast } from '../core/domain/state-words.ts';
import { ACTIVE_STATES, projectDisplayName, TASK_STATES, TERMINAL_STATES, type Project, type Task, type TaskState } from '../core/domain/task.ts';
import type { OutboxDraft, TelegramMessageRow } from '../core/domain/telegram.ts';
import type { CallbackCommand, CommandHandler, CommandInput } from '../core/ports/messenger.ts';
import type { Store } from '../core/ports/store.ts';

export const PAUSE_COMMAND = 'pause';
export const RESUME_COMMAND = 'resume';
export const CANCEL_COMMAND = 'cancel';
export type ControlCommand = typeof PAUSE_COMMAND | typeof RESUME_COMMAND | typeof CANCEL_COMMAND;

/**
 * States `/cancel` never names: a draft under revision or already discarded (the open draft, `awaiting_approval`,
 * is discarded instead), and the states from Integration on (`UNCANCELLABLE_STATES`).
 */
const NOT_CANCELLABLE: readonly TaskState[] = ['draft', 'discard_pending', ...UNCANCELLABLE_STATES];

/**
 * The Task states each command acts on (specs 1-14, 1-14b): `pause` ACTIVE minus `paused`, `resume` `paused`,
 * `cancel` the non-terminal states but `NOT_CANCELLABLE`.
 */
export const ACCEPTED_STATES: Readonly<Record<ControlCommand, readonly TaskState[]>> = {
  pause: ACTIVE_STATES.filter((state) => state !== 'paused'),
  resume: ['paused'],
  cancel: TASK_STATES.filter((state) => !TERMINAL_STATES.includes(state) && !NOT_CANCELLABLE.includes(state)),
};

/**
 * Whether `command` acts on `task`: a numbered Task in an accepted state; `cancel` also refuses a Task paused
 * from Integration (`cancelRefused`, the Coordinator's own rule).
 */
export function accepts(command: ControlCommand, task: Task): boolean {
  if (task.task_no === null || !ACCEPTED_STATES[command].includes(task.state)) return false;
  return command !== CANCEL_COMMAND || !cancelRefused(task);
}

/** The Task a command names: one Task, an argument naming none (`label` as typed, without `#`), or nothing named. */
export type Target = { kind: 'task'; task: Task } | { kind: 'unknown'; label: string } | { kind: 'none' };

/**
 * EXPERIENCE Task targeting, steps 1 and 2: a reply to a bot message about a Task of this Project, else the
 * first argument as a Task number (`12` or `#12`). Step 3 (the matching Tasks) is the caller's.
 */
export function resolveTarget(store: Pick<Store, 'getTask' | 'taskByNo'>, project: Project, replyTo: TelegramMessageRow | undefined, args: string): Target {
  if (replyTo?.task_id != null) {
    const task = store.getTask(replyTo.task_id);
    if (task !== undefined && task.project_id === project.id) return { kind: 'task', task };
  }
  const arg = args.split(/\s+/)[0] ?? '';
  if (arg === '') return { kind: 'none' };
  const match = /^#?(\d+)$/.exec(arg);
  const task = match === null ? undefined : store.taskByNo(project.id, Number(match[1]));
  return task === undefined ? { kind: 'unknown', label: arg.replace(/^#/, '') } : { kind: 'task', task };
}

export interface ControlsOptions {
  store: Pick<Store, 'getTask' | 'taskByNo' | 'tasksInStates' | 'rendersOfMessage'>;
  coordinator: Pick<Coordinator, 'applyEvent' | 'pauseTask' | 'resumeTask' | 'cancelTask' | 'pauseProject' | 'resumeProject'>;
  /** Queues a reply with its `callbacks` rows in one transaction (`TelegramMessenger.replyControl`). */
  reply: (chatId: number, render: (env: CardEnv) => OutboxDraft[]) => void;
}

/**
 * The Owner controls (CAP-14, CAP-28 targeting): `/pause`, `/resume` and `/cancel` over one resolver, and the
 * candidate and cancel-confirm buttons. Each applies a generic Coordinator event (AD-3), or `discarded` for an
 * open draft named by `/cancel`, and never runs Intake (AD-9). Every reply is silent and answers the command message.
 */
export class Controls {
  readonly #store: ControlsOptions['store'];
  readonly #coordinator: ControlsOptions['coordinator'];
  readonly #reply: ControlsOptions['reply'];

  constructor(options: ControlsOptions) {
    this.#store = options.store;
    this.#coordinator = options.coordinator;
    this.#reply = options.reply;
  }

  commands(): Array<[string, CommandHandler]> {
    return [
      [PAUSE_COMMAND, (input) => this.#pauseOrResume(input, PAUSE_COMMAND)],
      [RESUME_COMMAND, (input) => this.#pauseOrResume(input, RESUME_COMMAND)],
      [CANCEL_COMMAND, (input) => this.#cancel(input)],
    ];
  }

  /**
   * Bound to the `/cancel` states, so a stale tap gets `#n is ${state} now.` and loses its buttons (`redraw`
   * never applies: none of these messages is a Task's card); `Which Task?` keeps the candidates that can still act.
   */
  callbacks(): Array<[string, CallbackCommand]> {
    const base = { states: ACCEPTED_STATES.cancel, stale: { redraw: () => false } };
    return [
      [
        PICK_CANCEL,
        {
          ...base,
          stale: { ...base.stale, redrawMessage: (task, chatId, messageId) => this.#redrawCandidates(task, chatId, messageId) },
          handle: async ({ task, chatId, messageId }) => {
            // A Task paused from Integration is in an accepted state but refuses `cancel`: no confirmation.
            if (!accepts(CANCEL_COMMAND, task!)) return { stale: true };
            if (task!.state === 'awaiting_approval') {
              // A draft is discarded at once; the `Which Task?` message becomes the discard reply.
              const discarded = await this.#discard(task!);
              if (discarded === undefined) return { stale: true };
              if (chatId !== undefined && messageId !== undefined) this.#reply(chatId, (env) => discardEdit(discarded, messageId, env));
              return {};
            }
            if (chatId !== undefined && messageId !== undefined) this.#reply(chatId, (env) => cancelConfirmEdit(task!, messageId, env));
            return {};
          },
        },
      ],
      [
        CONTROL_CANCEL,
        {
          ...base,
          handle: async ({ task, chatId, messageId }) => {
            // A draft never gets a confirmation; `cancel` would skip its Undo.
            if (task!.state === 'awaiting_approval' || !accepts(CANCEL_COMMAND, task!)) return { stale: true };
            if (!(await this.#coordinator.cancelTask(task!.id)).applied) return { stale: true };
            if (chatId !== undefined && messageId !== undefined) this.#reply(chatId, () => cancelClosedEdit(task!, messageId, 'cancelled'));
            return { toast: CONTROL_COPY.cancelledToast };
          },
        },
      ],
      [
        CONTROL_KEEP,
        {
          ...base,
          handle: ({ task, chatId, messageId }) => {
            if (chatId !== undefined && messageId !== undefined) this.#reply(chatId, () => cancelClosedEdit(task!, messageId, 'kept'));
            return {};
          },
        },
      ],
    ];
  }

  /** The Project's Tasks `/cancel` accepts now. */
  #cancellable(projectId: string): Task[] {
    return this.#store.tasksInStates(ACCEPTED_STATES.cancel).filter((task) => task.project_id === projectId && accepts(CANCEL_COMMAND, task));
  }

  /** `Which Task?` again with the Tasks that can still be cancelled; left alone once it shows something newer (another candidate's confirmation). */
  #redrawCandidates(tapped: Task, chatId: number, messageId: number): boolean {
    if (this.#store.rendersOfMessage(chatId, messageId).at(-1)?.kind === TASK_CANDIDATES) {
      this.#reply(chatId, (env) => candidatesEdit(this.#cancellable(tapped.project_id), messageId, CONTROL_COPY.nothingToCancel, env));
    }
    return true;
  }

  #text(input: CommandInput, text: string, taskId: string | null = null): void {
    this.#reply(input.chatId, () => controlReply(text, input.messageId, taskId));
  }

  /**
   * The Task a command acts on, or undefined after replying why there is none: `No Task #x in Name.` for an
   * argument naming no Task, `#n is ${state} now.` for a Task the command does not accept.
   */
  #accepted(input: CommandInput, project: Project, target: Exclude<Target, { kind: 'none' }>, command: ControlCommand): Task | undefined {
    if (target.kind === 'unknown') {
      this.#text(input, CONTROL_COPY.unknown(target.label, projectDisplayName(project.name)));
      return undefined;
    }
    if (!accepts(command, target.task)) {
      this.#text(input, stateToast(target.task), target.task.id);
      return undefined;
    }
    return target.task;
  }

  /** A refused event: where the Task is now, re-read after the Coordinator saw it change. */
  #refused(input: CommandInput, task: Task): void {
    const current = this.#store.getTask(task.id) ?? task;
    this.#text(input, stateToast(current), task.id);
  }

  /**
   * Discards an open draft (`discarded`, as the Draft card's `Discard`): the Task as the event left it, or
   * undefined when the Coordinator refused or the Task cannot be re-read. Never builds `Undo` from the pre-event Task.
   */
  async #discard(task: Task): Promise<Task | undefined> {
    if (!(await this.#coordinator.applyEvent(task.id, { type: 'discarded' })).applied) return undefined;
    const current = this.#store.getTask(task.id);
    return current?.state === 'discard_pending' ? current : undefined;
  }

  /** `/cancel` acting on `task`: an open draft is discarded with a reply carrying `Undo`; any other Task gets the confirmation. */
  async #cancelOne(input: CommandInput, task: Task): Promise<void> {
    if (task.state !== 'awaiting_approval') {
      this.#reply(input.chatId, (env) => cancelConfirmMessage(task, input.messageId, env));
      return;
    }
    const discarded = await this.#discard(task);
    if (discarded === undefined) {
      this.#refused(input, task);
      return;
    }
    this.#reply(input.chatId, (env) => discardReply(discarded, input.messageId, env));
  }

  /** `/pause` and `/resume`: a Task by reply or number; with neither, the Project (AD-3 Project pause). */
  async #pauseOrResume(input: CommandInput, command: typeof PAUSE_COMMAND | typeof RESUME_COMMAND): Promise<void> {
    const project = input.project;
    if (project === undefined) return;
    const name = projectDisplayName(project.name);
    const target = resolveTarget(this.#store, project, input.replyTo, input.args);
    if (target.kind === 'none') {
      if (command === PAUSE_COMMAND) {
        await this.#coordinator.pauseProject(project.id);
        this.#text(input, CONTROL_COPY.projectPaused(name));
      } else {
        await this.#coordinator.resumeProject(project.id);
        this.#text(input, CONTROL_COPY.projectResumed(name));
      }
      return;
    }
    const task = this.#accepted(input, project, target, command);
    if (task === undefined) return;
    const result = command === PAUSE_COMMAND ? await this.#coordinator.pauseTask(task.id) : await this.#coordinator.resumeTask(task.id);
    if (!result.applied) {
      this.#refused(input, task);
      return;
    }
    const taskNo = task.task_no as number;
    this.#text(input, command === PAUSE_COMMAND ? CONTROL_COPY.taskPaused(taskNo) : CONTROL_COPY.taskResumed(taskNo), task.id);
  }

  /**
   * `/cancel`: a Task by reply or number, else the single cancellable Task, else `Which Task?`; then the
   * confirmation, or for an open draft the discard.
   */
  async #cancel(input: CommandInput): Promise<void> {
    const project = input.project;
    if (project === undefined) return;
    const target = resolveTarget(this.#store, project, input.replyTo, input.args);
    if (target.kind === 'none') {
      const candidates = this.#cancellable(project.id);
      if (candidates.length === 0) {
        this.#text(input, CONTROL_COPY.nothingToCancel);
      } else if (candidates.length === 1) {
        await this.#cancelOne(input, candidates[0]!);
      } else {
        this.#reply(input.chatId, (env) => candidatesMessage(candidates, input.messageId, env));
      }
      return;
    }
    const task = this.#accepted(input, project, target, CANCEL_COMMAND);
    if (task === undefined) return;
    await this.#cancelOne(input, task);
  }
}
