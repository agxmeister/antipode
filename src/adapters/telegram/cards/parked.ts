import { PARKED_FINDING } from '../../../core/coordinator/coordinator.ts';
import { REVIEW_CARD } from '../../../core/coordinator/transitions.ts';
import type { ParkedFinding } from '../../../core/domain/loop.ts';
import type { OutboxDraft } from '../../../core/domain/telegram.ts';
import { clip, oneLine } from '../../../core/domain/text.ts';
import type { Store } from '../../../core/ports/store.ts';
import { escapeHtml, keyboard, NO_KEYBOARD, textMessage, type CardEnv, type InlineKeyboard } from './card.ts';
import type { NoticeInput } from './index.ts';

export { PARKED_FINDING };

/** `→ Task` and `Dismiss` on a `/parked` message: bound to the finding's Task with no states (spec 1-17). */
export const PARKED_PROMOTE = 'parked_promote';
export const PARKED_DISMISS = 'parked_dismiss';
/** `🅿️ P${n} → Task` on the Review card: bound to `in_review` and the round (spec 1-17). */
export const PARKED_CARD_PROMOTE = 'parked_card_promote';
/** `🅿️ Parked (${n}) →` on the Review card: sends the Parked list of that Task only (Sprint Change Proposal 2026-12-22, 4.8). */
export const PARKED_LIST = 'parked_list';

/** Owner-facing copy of the Parking Lot (EXPERIENCE `Parked list`, DESIGN `Parked list`). */
export const PARKED_COPY = {
  empty: 'Parking Lot is empty.',
  promote: '→ Task',
  dismiss: 'Dismiss',
  drafting: '→ Drafting',
  drafted: (taskNo: number) => `→ Drafted #${taskNo}`,
  notDrafted: '→ Not drafted',
  dismissed: 'Dismissed',
  cardPromote: (pNo: number) => `🅿️ P${pNo} → Task`,
  cardList: (open: number) => `🅿️ Parked (${open}) →`,
  stale: (pNo: number, status: 'promoted' | 'dismissed') => `P${pNo} is ${status} now.`,
} as const;

const NOTE_MAX = 300;

/** `🅿️ P${n} ${finding} (from #${task-id})`, escaped. */
export function findingText(finding: ParkedFinding, store: Pick<Store, 'getTask'>): string {
  const taskNo = store.getTask(finding.task_id)?.task_no;
  const note = clip(oneLine(finding.note), NOTE_MAX);
  return escapeHtml(`🅿️ P${finding.p_no} ${note} (from #${taskNo ?? '?'})`);
}

/**
 * Where a promoted finding stands, as the suffix of its line on the Review card: ` → Drafting` until its draft is
 * numbered, then ` → Drafted #n`; empty for any other finding.
 */
export function promotionSuffix(finding: ParkedFinding, store: Pick<Store, 'draftOfFinding'>): string {
  if (finding.status !== 'promoted') return '';
  const draft = store.draftOfFinding(finding.id);
  return ` ${draft?.task_no == null ? PARKED_COPY.drafting : PARKED_COPY.drafted(draft.task_no)}`;
}

/**
 * The state line of a tapped `/parked` message, from the rows: `→ Drafting` or `→ Drafted #n` while promoted,
 * `Dismissed`, or `→ Not drafted` for a finding open again after its promotion made no draft.
 */
export function findingStateLine(finding: ParkedFinding, store: Pick<Store, 'draftOfFinding'>): string {
  if (finding.status === 'dismissed') return PARKED_COPY.dismissed;
  if (finding.status === 'open') return PARKED_COPY.notDrafted;
  return promotionSuffix(finding, store).trim();
}

/** One silent `/parked` message per finding, each with `→ Task` · `Dismiss`, replying to `replyTo`. */
export function parkedMessages(findings: readonly ParkedFinding[], replyTo: number | undefined, env: CardEnv): OutboxDraft[] {
  if (findings.length === 0) return [textMessage(PARKED_FINDING, escapeHtml(PARKED_COPY.empty), { reply_to: replyTo })];
  return findings.map((finding) =>
    textMessage(PARKED_FINDING, findingText(finding, env.store), {
      task_id: finding.task_id,
      reply_to: replyTo,
      reply_markup: findingKeyboard(finding, env),
    }),
  );
}

/** `→ Task` · `Dismiss` of a `/parked` message, bound to the finding. */
function findingKeyboard(finding: ParkedFinding, env: CardEnv): InlineKeyboard {
  return keyboard(env, [
    [
      { text: PARKED_COPY.promote, command: PARKED_PROMOTE, task_id: finding.task_id, args: { finding_id: finding.id } },
      { text: PARKED_COPY.dismiss, command: PARKED_DISMISS, task_id: finding.task_id, args: { finding_id: finding.id } },
    ],
  ]);
}

/**
 * The edit of a `/parked` message to the finding's state line. No buttons, except for a finding open again after
 * its promotion made no draft: `→ Not drafted` keeps `→ Task` · `Dismiss` (Sprint Change Proposal 2026-12-24).
 */
export function findingStateEdit(finding: ParkedFinding, messageId: number, env: CardEnv): OutboxDraft {
  const text = `${findingText(finding, env.store)}\n\n${escapeHtml(findingStateLine(finding, env.store))}`;
  const reply_markup = finding.status === 'open' ? findingKeyboard(finding, env) : NO_KEYBOARD;
  return {
    kind: PARKED_FINDING,
    task_id: finding.task_id,
    target_message_id: messageId,
    payload: { method: 'editMessageText', params: { text, reply_markup } },
  };
}

/**
 * `PARKED_FINDING` (payload `{finding_id, chat_id, message_id}`): the tapped `/parked` message, edited to the
 * finding's state from the rows. Nothing when the tap was on a Review card (its own redraw shows the state), or
 * in another chat than the Project's.
 */
export function renderParkedFinding(input: NoticeInput, env: CardEnv): OutboxDraft[] {
  const payload = input.effect.payload ?? {};
  const findingId = payload['finding_id'];
  const chatId = payload['chat_id'];
  const messageId = payload['message_id'];
  if (typeof findingId !== 'string' || typeof chatId !== 'number' || typeof messageId !== 'number') {
    throw new Error(`notice ${PARKED_FINDING} needs payload.finding_id, chat_id and message_id`);
  }
  const finding = env.store.parkedFinding(findingId);
  if (finding === undefined) return [];
  const project = input.task === undefined ? undefined : env.store.getProject(input.task.project_id);
  if (project?.telegram_chat_id !== chatId) return [];
  if (env.store.getTelegramMessage(chatId, messageId)?.kind === REVIEW_CARD) return [];
  return [findingStateEdit(finding, messageId, env)];
}
