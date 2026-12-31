import type { CardEnv } from '../adapters/telegram/cards/card.ts';
import { correctionPrompt } from '../adapters/telegram/cards/correction-prompt.ts';
import {
  INTAKE_ANSWER,
  interpretationClosedEdit,
  INTERPRETATION_CONFIRM,
  INTERPRETATION_COPY,
  INTERPRETATION_EDIT,
} from '../adapters/telegram/cards/interpretation-card.ts';
import type { CallbackCommand, CallbackInput, CallbackResult } from '../adapters/telegram/poller.ts';
import type { Coordinator } from '../core/coordinator/coordinator.ts';
import { ulid } from '../core/domain/ids.ts';
import { questionPayloadSchema } from '../core/domain/interpretation.ts';
import { INTAKE_QUESTION, INTERPRETATION_CARD } from '../core/domain/notices.ts';
import type { OutboxDraft } from '../core/domain/telegram.ts';
import { silentLog, type Log } from '../core/ports/log.ts';
import type { Store } from '../core/ports/store.ts';
import type { Clock } from '../core/ports/clock.ts';
import { ANSWER_KEY, isOpenTask, MESSAGE_TARGET, TARGET_ORIGIN, TOAST } from './intake.ts';

export interface InterpretationsOptions {
  store: Pick<Store, 'getInterpretation' | 'getTask' | 'taskByNo' | 'insertIntakeMessage'>;
  coordinator: Pick<Coordinator, 'confirmInterpretation' | 'settleInterpretation' | 'createTask'>;
  /** Queues a reply or edit with its `callbacks` rows in one transaction (`TelegramMessenger.replyControl`). */
  reply: (chatId: number, render: (env: CardEnv) => OutboxDraft[]) => void;
  clock: Clock;
  log?: Log;
}

/**
 * The buttons of the Interpretation card and of Intake's clarifying question (AD-9, spec 1-14c): Coordinator
 * commands bound to their `interpretations` row, valid while it is `pending`; none runs Intake. `Confirm` applies
 * the instructions in one Coordinator call; `Edit` asks again with `What should change on #n?`; a quick answer
 * starts a fresh Intake run on the original message with the answer. A tap that cannot act gets `#n is ${state} now.`
 * and the tapped message loses its buttons (`redraw` never applies: neither is the target's card).
 */
export class Interpretations {
  readonly #store: InterpretationsOptions['store'];
  readonly #coordinator: InterpretationsOptions['coordinator'];
  readonly #reply: InterpretationsOptions['reply'];
  readonly #clock: Clock;
  readonly #log: Log;

  constructor(options: InterpretationsOptions) {
    this.#store = options.store;
    this.#coordinator = options.coordinator;
    this.#reply = options.reply;
    this.#clock = options.clock;
    this.#log = options.log ?? silentLog;
  }

  callbacks(): Array<[string, CallbackCommand]> {
    const stale = { redraw: () => false };
    return [
      [INTERPRETATION_CONFIRM, { stale, handle: (input) => this.#confirm(input) }],
      [INTERPRETATION_EDIT, { stale, handle: (input) => this.#edit(input) }],
      [INTAKE_ANSWER, { stale, handle: (input) => this.#answer(input) }],
    ];
  }

  #close(input: CallbackInput, kind: typeof INTERPRETATION_CARD | typeof INTAKE_QUESTION, taskId: string | null, text: string): void {
    const { chatId, messageId } = input;
    if (chatId !== undefined && messageId !== undefined) this.#reply(chatId, () => interpretationClosedEdit(kind, taskId, messageId, text));
  }

  /** `Confirm`: checked against the target's state and version at tap time and applied by the Coordinator; then `Confirmed`. */
  async #confirm(input: CallbackInput): Promise<CallbackResult> {
    const row = this.#store.getInterpretation(String(input.callback.args['interpretation_id']));
    if (row === undefined) return { stale: true };
    const result = await this.#coordinator.confirmInterpretation(row.id);
    this.#log.info({ event: 'interpretation_confirmed', task_id: row.target_task_id, interpretation_id: row.id, ok: result.ok }, 'interpretation_confirmed');
    if (!result.ok) return { stale: true };
    this.#close(input, INTERPRETATION_CARD, row.draft_id, INTERPRETATION_COPY.confirmed);
    return {};
  }

  /** `Edit`: the row becomes `edited`, the card `Edited`, and `What should change on #n?` asks again; its reply targets that Task. */
  async #edit(input: CallbackInput): Promise<CallbackResult> {
    const id = String(input.callback.args['interpretation_id']);
    const target = input.task;
    if (target === undefined || target.task_no === null || !isOpenTask(target, { id: target.project_id })) return { stale: true };
    const row = await this.#coordinator.settleInterpretation(id, 'confirm', 'edited');
    if (row === undefined) return { stale: true };
    const { chatId, messageId } = input;
    if (chatId !== undefined && messageId !== undefined) {
      this.#reply(chatId, () => [...interpretationClosedEdit(INTERPRETATION_CARD, row.draft_id, messageId, INTERPRETATION_COPY.edited), correctionPrompt(target.id, target.task_no!, target.review_round)]);
    }
    return {};
  }

  /**
   * A quick answer: the question becomes `Answer: …` with no buttons, and a fresh Intake run starts on the original
   * message with the question and the answer. An answer `#n` naming an open Task makes it the target; otherwise the
   * question's target stays. A tap on an answered question is stale.
   */
  async #answer(input: CallbackInput): Promise<CallbackResult> {
    const id = String(input.callback.args['interpretation_id']);
    const answer = String(input.callback.args['answer']);
    const row = await this.#coordinator.settleInterpretation(id, 'question', 'answered');
    if (row === undefined) {
      if (input.task !== undefined) return { stale: true };
      // No Task to name: the question only loses its buttons.
      const { chatId, messageId } = input;
      if (chatId !== undefined && messageId !== undefined) {
        this.#reply(chatId, () => [{ kind: INTAKE_QUESTION, target_message_id: messageId, payload: { method: 'editMessageReplyMarkup', params: { reply_markup: { inline_keyboard: [] } } } }]);
      }
      return { toast: TOAST.answered };
    }
    const payload = questionPayloadSchema.parse(row.payload);
    let target = row.target_task_id;
    let origin = payload.target_origin;
    const named = /^#(\d+)\b/.exec(answer.trim());
    const picked = named === null ? undefined : this.#store.taskByNo(row.project_id, Number(named[1]));
    if (isOpenTask(picked, { id: row.project_id })) {
      target = picked.id;
      origin = 'answer';
    }
    this.#close(input, INTAKE_QUESTION, target ?? row.draft_id, INTERPRETATION_COPY.answer(answer));
    const at = this.#clock.now().toISOString();
    await this.#coordinator.createTask({
      project_id: row.project_id,
      kind: 'feature',
      config_sha: payload.config_sha,
      intake: true,
      source: {
        text: payload.text,
        ...(target === null ? {} : { [MESSAGE_TARGET]: target, ...(origin === null ? {} : { [TARGET_ORIGIN]: origin }) }),
        [ANSWER_KEY]: { question: payload.question.text, answer },
      },
      rows: (task) => this.#store.insertIntakeMessage({ id: ulid(), task_id: task.id, sender: 'owner', text: payload.text, message_id: payload.message_id, at }),
    });
    return { toast: TOAST.answered };
  }
}
