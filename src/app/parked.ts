import type { CardEnv } from '../adapters/telegram/cards/card.ts';
import { findingStateEdit, PARKED_CARD_PROMOTE, PARKED_COPY, PARKED_DISMISS, PARKED_LIST, PARKED_PROMOTE, parkedMessages } from '../adapters/telegram/cards/parked.ts';
import { REVIEW_CARD } from '../adapters/telegram/cards/review.ts';
import type { CallbackCommand, CallbackInput, CallbackResult } from '../adapters/telegram/poller.ts';
import type { Coordinator, FindingResult } from '../core/coordinator/coordinator.ts';
import type { ParkedFinding } from '../core/domain/loop.ts';
import type { Task } from '../core/domain/task.ts';
import type { OutboxDraft } from '../core/domain/telegram.ts';
import { silentLog, type Log } from '../core/ports/log.ts';
import type { Repo } from '../core/ports/repo.ts';
import type { Store } from '../core/ports/store.ts';

export interface ParkedOptions {
  store: Pick<Store, 'parkedFinding' | 'parkedFindings' | 'getProject' | 'getTask' | 'draftOfFinding'>;
  coordinator: Pick<Coordinator, 'promoteFinding' | 'dismissFinding' | 'refreshCard'>;
  /** `origin/main` of the Project's clone: the promoted draft's `config_sha`, as for Owner text. */
  repo: Pick<Repo, 'mainSha'>;
  log?: Log;
  /** Queues messages with their `callbacks` rows in one transaction (`TelegramMessenger.replyControl`). */
  reply: (chatId: number, render: (env: CardEnv) => OutboxDraft[]) => void;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The Parking Lot's buttons (CAP-33, spec 1-17): `→ Task` and `Dismiss` on a `/parked` message, `🅿️ P${n} → Task` and
 * `🅿️ Parked (${n}) →` on the Review card. Promotion and dismissal are Coordinator commands, never Intake (AD-9);
 * neither changes the source Task's state. A tap on a finding that is no longer `open` toasts its status and redraws
 * the tapped message from the rows.
 */
export class Parked {
  readonly #store: ParkedOptions['store'];
  readonly #coordinator: ParkedOptions['coordinator'];
  readonly #repo: ParkedOptions['repo'];
  readonly #log: Log;
  readonly #reply: ParkedOptions['reply'];

  constructor(options: ParkedOptions) {
    this.#store = options.store;
    this.#coordinator = options.coordinator;
    this.#repo = options.repo;
    this.#log = options.log ?? silentLog;
    this.#reply = options.reply;
  }

  callbacks(): Array<[string, CallbackCommand]> {
    return [
      // Bound to the finding's Task with no states: a finding can be promoted whatever its Task's state.
      [PARKED_PROMOTE, { handle: (input) => this.#onFinding(input, 'promote', 'list') }],
      [PARKED_DISMISS, { handle: (input) => this.#onFinding(input, 'dismiss', 'list') }],
      // Bound to `in_review` and the round, like the card's first row; a tap that cannot act gets the Review answer.
      [PARKED_CARD_PROMOTE, { states: ['in_review'], handle: (input) => this.#onFinding(input, 'promote', 'card') }],
      [
        PARKED_LIST,
        {
          states: ['in_review'],
          handle: ({ task, chatId, messageId }) => {
            if (task === undefined || chatId === undefined) return {};
            const open = this.#store.parkedFindings(task.id).filter((finding) => finding.status === 'open');
            this.#reply(chatId, (env) => parkedMessages(open, messageId, env));
            return {};
          },
        },
      ],
    ];
  }

  async #onFinding({ callback, task, chatId, messageId }: CallbackInput, action: 'promote' | 'dismiss', on: 'list' | 'card'): Promise<CallbackResult> {
    const findingId = callback.args['finding_id'];
    const finding = typeof findingId === 'string' ? this.#store.parkedFinding(findingId) : undefined;
    if (finding === undefined || task === undefined || chatId === undefined || messageId === undefined) return {};
    if (finding.status !== 'open') return this.#stale(finding, task, chatId, messageId, on);
    const tap = { chat_id: chatId, message_id: messageId };
    let result: FindingResult;
    if (action === 'promote') {
      result = await this.#coordinator.promoteFinding(finding.id, tap, await this.#mainSha(task));
    } else {
      result = await this.#coordinator.dismissFinding(finding.id, tap);
    }
    if (result.ok) return {};
    const now = this.#store.parkedFinding(finding.id) ?? finding;
    return this.#stale(now, task, chatId, messageId, on);
  }

  /** `P${n} is promoted now.` or `P${n} is dismissed now.`, after redrawing the tapped message from the rows. */
  async #stale(finding: ParkedFinding, task: Task, chatId: number, messageId: number, on: 'list' | 'card'): Promise<CallbackResult> {
    if (finding.status === 'open') return {};
    if (on === 'card') {
      const current = this.#store.getTask(task.id) ?? task;
      await this.#coordinator.refreshCard(current.id, REVIEW_CARD, 'in_review', { mode: 'parked', round: current.review_round });
    } else {
      this.#reply(chatId, () => [findingStateEdit(finding, messageId, this.#store)]);
    }
    return { toast: PARKED_COPY.stale(finding.p_no, finding.status) };
  }

  /** `origin/main` of the Task's Project, or null when it cannot be read. */
  async #mainSha(task: Task): Promise<string | null> {
    const project = this.#store.getProject(task.project_id);
    if (project === undefined) return null;
    try {
      return (await this.#repo.mainSha(project.name)) ?? null;
    } catch (error) {
      this.#log.warn({ event: 'main_sha_unreadable', project_id: project.id, error: errorText(error) }, 'main_sha_unreadable');
      return null;
    }
  }
}
