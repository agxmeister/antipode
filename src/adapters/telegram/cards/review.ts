import { join } from 'node:path';
import { REVIEW, REVIEW_CARD } from '../../../core/coordinator/transitions.ts';
import { activeCriteria } from '../../../core/domain/contract.ts';
import { currentRows, MAX_UPLOAD_BYTES, type DemoRow } from '../../../core/domain/evidence.ts';
import { lapsOf, reworkedAfterAccept } from '../../../core/domain/loop.ts';
import type { Task } from '../../../core/domain/task.ts';
import type { OutboxDraft } from '../../../core/domain/telegram.ts';
import { CAPTION_LIMIT, clip, escapeHtml, fit, keyboard, NO_KEYBOARD, textMessage, TEXT_LIMIT, visibleLength, type CardEnv, type InlineKeyboard } from './card.ts';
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
  return escapeHtml(clip(text.trim().replace(/\s+/g, ' '), max));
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

/** Row 1: `Accept` · `Request changes`, bound to the round (AD-10). */
function reviewKeyboard(task: Task, round: number, env: CardEnv): InlineKeyboard {
  return keyboard(env, [
    [
      { text: 'Accept', command: ACCEPT, task_id: task.id, round },
      { text: 'Request changes', command: REQUEST_CHANGES, task_id: task.id, round },
    ],
  ]);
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
  const prose: string[] = [];
  const head = [`<b>#${taskNo} · ${line(task.title ?? (task.kind === 'bootstrap' ? 'Bootstrap' : 'Untitled'), TITLE_MAX)}</b>`];
  if (round >= 2 && reworkedAfterAccept(store.stageEventsOfTask(task.id), round)) {
    head.push(REREVIEW_LINE);
    prose.push('rereview');
  }
  const changed = round >= 2 ? changedLine(task, env) : undefined;
  if (changed !== undefined) {
    head.push(`Changed: ${line(changed)}`);
    prose.push('changed');
  }
  const blocks: string[][] = [head];
  const goal = store.latestContract(task.id)?.goal;
  if (goal !== undefined && goal.trim() !== '') {
    blocks.push([line(goal)]);
    prose.push('goal');
  }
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
  const parked = store.parkedFindings(task.id).filter((finding) => finding.status === 'open');
  if (parked.length > 0) {
    const room = MAX_PROSE_LINES - prose.length;
    const shown = parked.length <= room ? parked : parked.slice(0, Math.max(0, room - 1));
    const lines = shown.map((finding) => `🅿️ P${finding.p_no} ${line(finding.note)}`);
    if (shown.length < parked.length) lines.push(`🅿️ … and ${parked.length - shown.length} more parked`);
    blocks.push(lines);
  }
  // The cost line closes the card, outside the prose budget; omitted while the Task has no samples (AD-12).
  const cost = costLine(store.costSamplesOfTask(task.id));
  if (cost !== undefined) blocks.push([cost]);
  let html = blocks.map((block) => block.join('\n')).join('\n\n');
  if (visibleLength(html) > TEXT_LIMIT) html = escapeHtml(clip(html.replace(/<[^>]*>/g, ''), TEXT_LIMIT));
  return html;
}

/** The round's Demo: a file captioned `Demo · what_to_try`, or over 50 MB the same line as text (DESIGN `Demo message`). */
function demoDraft(task: Task, demo: DemoRow, round: number, dataDir: string): OutboxDraft {
  const what = demo.what_to_try.trim().replace(/\s+/g, ' ');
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
 * (`Cancelled · branch kept`) and `amended` (`⏳ Amended · resuming`) append their state line with no keyboard. Nothing is rendered when the round's
 * card was never sent.
 */
export function renderReviewCard(input: NoticeInput, env: CardEnv): OutboxDraft[] {
  const { task, taskNo } = numbered(input, REVIEW_CARD);
  const round = roundOf(input, task);
  const mode = input.effect.payload?.['mode'];
  const sent = env.store.latestCardOutbox(task.id, round);
  if (sent === undefined || sent.kind !== REVIEW_CARD || sent.status === 'failed') return [];
  const text = String(sent.payload.params['text'] ?? '');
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
