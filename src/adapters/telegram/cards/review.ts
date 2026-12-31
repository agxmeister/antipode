import { join } from 'node:path';
import { REVIEW, REVIEW_CARD } from '../../../core/coordinator/transitions.ts';
import { activeCriteria } from '../../../core/domain/contract.ts';
import { currentRows, MAX_UPLOAD_BYTES, type DemoRow } from '../../../core/domain/evidence.ts';
import { lapsOf, reworkedAfterAccept } from '../../../core/domain/loop.ts';
import type { Task } from '../../../core/domain/task.ts';
import type { OutboxDraft, OutboxRow } from '../../../core/domain/telegram.ts';
import { clip, oneLine } from '../../../core/domain/text.ts';
import { CAPTION_LIMIT, escapeHtml, fit, keyboard, NO_KEYBOARD, textMessage, TEXT_LIMIT, visibleLength, type ButtonSpec, type CardEnv, type InlineKeyboard } from './card.ts';
import { PARKED_CARD_PROMOTE, PARKED_COPY, PARKED_LIST, promotionSuffix } from './parked.ts';
import { correctionPrompt } from './correction-prompt.ts';
import { costLine } from './cost.ts';
import { evidenceMedia } from './evidence-media.ts';
import { labelOf, RELEASE_LINES } from './release.ts';
import type { NoticeInput } from './index.ts';

export { REVIEW, REVIEW_CARD };

/** The outbox kind of the Demo message: silent, after the Evidence, before the card (EXPERIENCE). */
export const DEMO = 'demo';

/** Callback commands of the Review card (AD-9: Coordinator commands, never Intake). */
export const ACCEPT = 'accept';
export const UNDO_ACCEPT = 'undo_accept';
export const REQUEST_CHANGES = 'request_changes';

/** The state line after `Accept` (DESIGN `review-card`, EXPERIENCE Flow 2). */
export const ACCEPTED_LINE = '✅ Accepted · integrating';
/** A bootstrap's state lines (Owner decisions 2026-12-04): accepted with `[Undo]`, then the Project is active. */
export const BOOTSTRAP_ACCEPTED_LINE = '✅ Accepted';
export const PROJECT_ACTIVE_LINE = '✅ Project active';
/** The state line of a Review the Owner paused (EXPERIENCE State Patterns `Paused by Owner`). */
export const PAUSED_LINE = '⏸ Paused by you';
/** The state line of a Review whose Task was cancelled (EXPERIENCE State Patterns `Cancelled`). */
export const CANCELLED_LINE = 'Cancelled · branch kept';
/** The state line when a confirmed amendment restarts the Task from implementing (spec 1-14c; as on the Stuck card). */
export const AMENDED_LINE = '⏳ Amended · resuming';
/** The line under the title of a Review that follows Integration rework (EXPERIENCE State Patterns, FR-29). */
export const REREVIEW_LINE = 'Re-review: rebase needed changes after your Accept.';
/** Prose lines beyond the labels (DESIGN `review-card.maxProseLines`, FR-26). */
export const MAX_PROSE_LINES = 5;

const TITLE_MAX = 80;
const LINE_MAX = 200;

function line(text: string, max: number = LINE_MAX): string {
  return escapeHtml(clip(oneLine(text), max));
}

function numbered(input: NoticeInput, kind: string): { task: Task; taskNo: number } {
  const { task } = input;
  if (task === undefined || task.task_no === null) throw new Error(`notice ${kind} needs a numbered Task`);
  return { task, taskNo: task.task_no };
}

function roundOf(input: NoticeInput, task: Task): number {
  const round = input.effect.payload?.['round'];
  return typeof round === 'number' ? round : task.review_round;
}

/**
 * Row 1: `Accept` · `Request changes`; row 2, the Parking Lot: `🅿️ P${n} → Task` for each of 1–2 open findings, or one
 * `🅿️ Parked (${n}) →` from 3 on (spec 1-17). Every button is bound to the round (AD-10).
 */
function reviewKeyboard(task: Task, round: number, env: CardEnv): InlineKeyboard {
  const rows: ButtonSpec[][] = [
    [
      { text: 'Accept', command: ACCEPT, task_id: task.id, round },
      { text: 'Request changes', command: REQUEST_CHANGES, task_id: task.id, round },
    ],
  ];
  const open = env.store.parkedFindings(task.id).filter((finding) => finding.status === 'open');
  if (open.length >= 3) {
    rows.push([{ text: PARKED_COPY.cardList(open.length), command: PARKED_LIST, task_id: task.id, round }]);
  } else if (open.length > 0) {
    rows.push(open.map((finding) => ({ text: PARKED_COPY.cardPromote(finding.p_no), command: PARKED_CARD_PROMOTE, task_id: task.id, round, args: { finding_id: finding.id } })));
  }
  return keyboard(env, rows);
}

/** The first line of the latest Implementer `done` summary (Owner decision 2026-11-30). */
function changedLine(task: Task, env: CardEnv): string | undefined {
  const lap = lapsOf(env.store.stagesOfTask(task.id, 'implementer'))
    .filter((each) => each.status === 'done')
    .at(-1);
  const first = lap?.summary.split('\n').find((each) => each.trim() !== '');
  return first === undefined ? undefined : first;
}

/**
 * The Review card's text (DESIGN `review-card`): title, the `Re-review:` line when Integration after the
 * previous Accept sent the Task back, `Changed: …` from round 2 on, the contract goal,
 * the criteria strip (`⚠️` when any row of the criterion is Degraded), the open Parking Lot lines and the
 * cost line over the Task's samples; at most five prose lines, a block that does not apply omitted.
 */
export function reviewCardText(task: Task, taskNo: number, round: number, env: CardEnv): string {
  const { store } = env;
  const { head, goal } = proseOf(task, round, env);
  const blocks: string[][] = [[`<b>#${taskNo} · ${line(task.title ?? (task.kind === 'bootstrap' ? 'Bootstrap' : 'Untitled'), TITLE_MAX)}</b>`, ...head]];
  if (goal !== undefined) blocks.push([goal]);
  const rows = env.evidence === undefined ? [] : currentRows(env.evidence.evidenceOf(task.id, round));
  const criteria = activeCriteria(store.criteriaOf(task.id)).sort((a, b) => a.ac_no - b.ac_no);
  if (criteria.length > 0) {
    blocks.push([
      criteria
        .map((criterion) => {
          const degraded = rows.some((row) => row.criterion_id === `AC${criterion.ac_no}` && row.degraded !== null);
          return `AC${criterion.ac_no} ${degraded ? '⚠️' : '✅'}`;
        })
        .join(' '),
    ]);
  }
  const parked = parkedLines(task, round, env);
  if (parked.length > 0) blocks.push(parked);
  // The cost line closes the card, outside the prose budget; omitted while the Task has no samples (AD-12).
  const cost = costLine(store.costSamplesOfTask(task.id));
  if (cost !== undefined) blocks.push([cost]);
  let html = blocks.map((block) => block.join('\n')).join('\n\n');
  if (visibleLength(html) > TEXT_LIMIT) html = escapeHtml(clip(html.replace(/<[^>]*>/g, ''), TEXT_LIMIT));
  return html;
}

/** The prose lines above the criteria: `Re-review:` and `Changed:` under the title, and the goal. */
function proseOf(task: Task, round: number, env: CardEnv): { head: string[]; goal: string | undefined } {
  const head: string[] = [];
  if (round >= 2 && reworkedAfterAccept(env.store.stageEventsOfTask(task.id), round)) head.push(REREVIEW_LINE);
  const changed = round >= 2 ? changedLine(task, env) : undefined;
  if (changed !== undefined) head.push(`Changed: ${line(changed)}`);
  const goal = env.store.latestContract(task.id)?.goal;
  return { head, goal: goal !== undefined && goal.trim() !== '' ? line(goal) : undefined };
}

/**
 * The Parking Lot lines (DESIGN `review-card` item 4): every finding of the Task not dismissed, a promoted one with
 * ` → Drafting` or ` → Drafted #n` (spec 1-17), within the prose budget the lines above it leave.
 */
function parkedLines(task: Task, round: number, env: CardEnv): string[] {
  const parked = env.store.parkedFindings(task.id).filter((finding) => finding.status !== 'dismissed');
  if (parked.length === 0) return [];
  const prose = proseOf(task, round, env);
  const room = MAX_PROSE_LINES - prose.head.length - (prose.goal === undefined ? 0 : 1);
  const shown = parked.length <= room ? parked : parked.slice(0, Math.max(0, room - 1));
  const lines = shown.map((finding) => `🅿️ P${finding.p_no} ${line(finding.note)}${escapeHtml(promotionSuffix(finding, env.store))}`);
  if (shown.length < parked.length) lines.push(`🅿️ … and ${parked.length - shown.length} more parked`);
  return lines;
}

/**
 * The card text as sent, with its Parking Lot block rendered again from the rows, so every later edit shows where
 * each finding stands. A card whose block cannot be found (clipped), or whose rebuilt text would exceed the limit, keeps its text.
 */
function withParkedLines(text: string, task: Task, round: number, env: CardEnv): string {
  const blocks = text.split('\n\n');
  // The last such block: the Parking Lot follows the goal, which could start with the same glyph.
  const at = blocks.findLastIndex((block) => block.startsWith('🅿️ '));
  if (at < 0) return text;
  const lines = parkedLines(task, round, env);
  if (lines.length === 0) blocks.splice(at, 1);
  else blocks[at] = lines.join('\n');
  const rebuilt = blocks.join('\n\n');
  // Suffixes can push a card fitted to the limit past it; Telegram would refuse the edit.
  return visibleLength(rebuilt) > TEXT_LIMIT ? text : rebuilt;
}

/** The newest render of the card sent as `sentId` that Telegram did not refuse: the send, or an edit aimed at it. */
function lastRender(env: CardEnv, task: Task, round: number, sentId: string): OutboxRow | undefined {
  return env.store
    .outboxOfTask(task.id, REVIEW_CARD)
    .filter((row) => row.round === round && row.status !== 'failed' && (row.id === sentId || row.target_outbox_id === sentId))
    .at(-1);
}

function hasButtons(row: OutboxRow | undefined): boolean {
  const markup = row?.payload.params['reply_markup'] as { inline_keyboard?: unknown[] } | undefined;
  return (markup?.inline_keyboard?.length ?? 0) > 0;
}

/** The round's Demo: a file captioned `Demo · what_to_try`, or over 50 MB the same line as text (DESIGN `Demo message`). */
function demoDraft(task: Task, demo: DemoRow, round: number, dataDir: string): OutboxDraft {
  const what = oneLine(demo.what_to_try);
  if (demo.bytes > MAX_UPLOAD_BYTES) {
    return textMessage(DEMO, fit((field) => `Demo · ${field} · file too large, not sent`, what, TEXT_LIMIT), { task_id: task.id, round });
  }
  return {
    kind: DEMO,
    task_id: task.id,
    round,
    payload: { method: 'sendDocument', params: { document: { file_path: join(dataDir, demo.path) }, caption: fit((field) => `Demo · ${field}`, what, CAPTION_LIMIT) } },
  };
}

/**
 * The Review group (AD-10, EXPERIENCE `Evidence message`, `Demo message`, `Review card`), queued in one
 * outbox transaction: one silent media message per current Evidence row of the round, the Demo, then the
 * loud Review card with `Accept` · `Request changes`.
 */
export function renderReview(input: NoticeInput, env: CardEnv): OutboxDraft[] {
  const { task, taskNo } = numbered(input, REVIEW);
  const round = roundOf(input, task);
  const drafts = evidenceMedia(task, taskNo, round, env);
  const demo = env.evidence?.demoOf(task.id, round);
  if (demo !== undefined && env.dataDir !== undefined) drafts.push(demoDraft(task, demo, round, env.dataDir));
  drafts.push(textMessage(REVIEW_CARD, reviewCardText(task, taskNo, round, env), { task_id: task.id, round, reply_markup: reviewKeyboard(task, round, env) }));
  return drafts;
}

/** The state line of the card after Integration (EXPERIENCE `Review card`, Owner decisions 2026-12-03). */
function releaseLine(mode: 'released' | 'merged' | 'release_failed' | 'left', label: string | undefined): string {
  if (mode === 'released') return RELEASE_LINES.released(label);
  if (mode === 'merged') return RELEASE_LINES.merged;
  if (mode === 'release_failed') return RELEASE_LINES.failed;
  return RELEASE_LINES.left;
}

/**
 * An in-place edit of the round's Review card (DESIGN `review-card`): `accepted` appends the state line and
 * shows `[Undo]` until `undo_expires_at`; `restore` brings back the card as sent with Row 1; `settled` keeps
 * the state line with no keyboard; `changes` removes the keyboard and sends the Correction prompt;
 * `released` (`📦 Released <label>`), `merged` (no release step), `release_failed` and `left` (`Leave it`)
 * replace the Accepted state line with the Release outcome; `paused` (`⏸ Paused by you`) and `cancelled`
 * (`Cancelled · branch kept`) and `amended` (`⏳ Amended · resuming`) append their state line with no keyboard; `parked`
 * redraws a card still in Review with both rows after a finding changed (spec 1-17). Every mode renders the Parking
 * Lot lines from the rows. Nothing is rendered when the round's card was never sent.
 */
export function renderReviewCard(input: NoticeInput, env: CardEnv): OutboxDraft[] {
  const { task, taskNo } = numbered(input, REVIEW_CARD);
  const round = roundOf(input, task);
  const mode = input.effect.payload?.['mode'];
  const sent = env.store.latestCardOutbox(task.id, round);
  if (sent === undefined || sent.kind !== REVIEW_CARD || sent.status === 'failed') return [];
  const text = withParkedLines(String(sent.payload.params['text'] ?? ''), task, round, env);
  let html = text;
  let markup: InlineKeyboard = NO_KEYBOARD;
  // A bootstrap is never integrated: Accept reads `✅ Accepted`, and once released `✅ Project active` (AD-13).
  const bootstrap = task.kind === 'bootstrap';
  if (mode === 'accepted') {
    html = `${text}\n\n${bootstrap ? BOOTSTRAP_ACCEPTED_LINE : ACCEPTED_LINE}`;
    markup = keyboard(env, [[{ text: 'Undo', command: UNDO_ACCEPT, task_id: task.id, round, expires_at: task.undo_expires_at }]]);
  } else if (mode === 'settled') {
    html = `${text}\n\n${bootstrap ? PROJECT_ACTIVE_LINE : ACCEPTED_LINE}`;
  } else if (mode === 'restore') {
    markup = reviewKeyboard(task, round, env);
  } else if (mode === 'parked') {
    // A finding was promoted, dismissed, drafted or reopened: only a card still in Review keeps its rows of buttons.
    if (task.state !== 'in_review' || round !== task.review_round) return [];
    // After `Request changes` the card stays without buttons while the Task is still in Review.
    if (hasButtons(lastRender(env, task, round, sent.id))) markup = reviewKeyboard(task, round, env);
  } else if (mode === 'released' || mode === 'merged' || mode === 'release_failed' || mode === 'left') {
    html = `${text}\n\n${releaseLine(mode, labelOf(input.effect.payload))}`;
  } else if (mode === 'paused') {
    html = `${text}\n\n${PAUSED_LINE}`;
  } else if (mode === 'cancelled') {
    html = `${text}\n\n${CANCELLED_LINE}`;
  } else if (mode === 'amended') {
    html = `${text}\n\n${AMENDED_LINE}`;
  } else if (mode !== 'changes') {
    throw new Error(`notice ${REVIEW_CARD} has no known payload.mode`);
  }
  const edit: OutboxDraft = { kind: REVIEW_CARD, task_id: task.id, round, target_outbox_id: sent.id, payload: { method: 'editMessageText', params: { text: html, reply_markup: markup } } };
  return mode === 'changes' ? [edit, correctionPrompt(task.id, taskNo, round)] : [edit];
}
