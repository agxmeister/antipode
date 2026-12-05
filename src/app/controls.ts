import {
  cancelClosedEdit,
  cancelConfirmEdit,
  cancelConfirmMessage,
  candidatesMessage,
  CONTROL_CANCEL,
  CONTROL_COPY,
  CONTROL_KEEP,
  controlReply,
  PICK_CANCEL,
} from '../adapters/telegram/cards/controls.ts';
import type { CardEnv } from '../adapters/telegram/cards/card.ts';
import { stateToast, type CallbackCommand, type CommandHandler, type CommandInput } from '../adapters/telegram/poller.ts';
import type { Coordinator } from '../core/coordinator/coordinator.ts';
import { ACTIVE_STATES, projectDisplayName, TASK_STATES, TERMINAL_STATES, type Project, type Task, type TaskState } from '../core/domain/task.ts';
import type { OutboxDraft, TelegramMessageRow } from '../core/domain/telegram.ts';
import type { Store } from '../core/ports/store.ts';

export const PAUSE_COMMAND = 'pause';
export const RESUME_COMMAND = 'resume';
export const CANCEL_COMMAND = 'cancel';
export type ControlCommand = typeof PAUSE_COMMAND | typeof RESUME_COMMAND | typeof CANCEL_COMMAND;

/** The Task states each command acts on (spec 1-14): `pause` ACTIVE minus `paused`, `resume` `paused`, `cancel` non-terminal. */
export const ACCEPTED_STATES: Readonly<Record<ControlCommand, readonly TaskState[]>> = {
  pause: ACTIVE_STATES.filter((state) => state !== 'paused'),
  resume: ['paused'],
  cancel: TASK_STATES.filter((state) => !TERMINAL_STATES.includes(state)),
};

/** Whether `command` acts on `task`: a numbered Task in an accepted state. Drafts never match; Discard handles them. */
export function accepts(command: ControlCommand, task: Task): boolean {
  return task.task_no !== null && ACCEPTED_STATES[command].includes(task.state);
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
  store: Pick<Store, 'getTask' | 'taskByNo' | 'tasksInStates'>;
  coordinator: Pick<Coordinator, 'pauseTask' | 'resumeTask' | 'cancelTask' | 'pauseProject' | 'resumeProject'>;
  /** Queues a reply with its `callbacks` rows in one transaction (`TelegramMessenger.replyControl`). */
  reply: (chatId: number, render: (env: CardEnv) => OutboxDraft[]) => void;
}

/**
 * The Owner controls (CAP-14, CAP-28 targeting): `/pause`, `/resume` and `/cancel` over one resolver, and the
 * candidate and cancel-confirm buttons. Each applies a generic Coordinator event (AD-3) and never runs Intake
 * (AD-9). Every reply is silent and answers the command message.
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
   * never applies: none of these messages is a Task's card).
   */
  callbacks(): Array<[string, CallbackCommand]> {
    const base = { states: ACCEPTED_STATES.cancel, stale: { redraw: () => false } };
    return [
      [
        PICK_CANCEL,
        {
          ...base,
          handle: ({ task, chatId, messageId }) => {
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

  #text(input: CommandInput, text: string, taskId: string | null = null): void {
    this.#reply(input.chatId, () => controlReply(text, input.messageId, taskId));
  }

  /**
   * The Task a command acts on, or undefined after replying why there is none: `No #x in Name.` for an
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

  /** `/cancel`: a Task by reply or number, else the single non-terminal Task, else `Which Task?`; then the confirmation. */
  #cancel(input: CommandInput): void {
    const project = input.project;
    if (project === undefined) return;
    const target = resolveTarget(this.#store, project, input.replyTo, input.args);
    if (target.kind === 'none') {
      const candidates = this.#store.tasksInStates(ACCEPTED_STATES.cancel).filter((task) => task.project_id === project.id && accepts(CANCEL_COMMAND, task));
      if (candidates.length === 0) {
        this.#text(input, CONTROL_COPY.nothingToCancel);
      } else if (candidates.length === 1) {
        this.#reply(input.chatId, (env) => cancelConfirmMessage(candidates[0]!, input.messageId, env));
      } else {
        this.#reply(input.chatId, (env) => candidatesMessage(candidates, input.messageId, env));
      }
      return;
    }
    const task = this.#accepted(input, project, target, CANCEL_COMMAND);
    if (task === undefined) return;
    this.#reply(input.chatId, (env) => cancelConfirmMessage(task, input.messageId, env));
  }
}
