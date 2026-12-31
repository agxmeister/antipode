import { join } from 'node:path';
import { currentRows, inReviewOrder, type EvidenceRow } from '../../../core/domain/evidence.ts';
import type { Task } from '../../../core/domain/task.ts';
import type { OutboxDraft } from '../../../core/domain/telegram.ts';
import { oneLine } from '../../../core/domain/text.ts';
import { CAPTION_LIMIT, escapeHtml, fit, type CardEnv } from './card.ts';

/** The outbox kind of an Evidence message: silent, part of a Review sequence (AD-10). */
export const EVIDENCE = 'evidence';

/** Kinds Telegram shows as a photo; a screencast is a video; everything else goes as a file. */
export const PHOTO_KINDS: ReadonlySet<string> = new Set(['screenshot', 'composite', 'render']);

/**
 * The caption of one Evidence message (DESIGN `evidence-caption`): `<b>#n · ACn</b> ✅ caption`, or
 * `⚠️ caption · degraded: reason` for a Degraded row, clipped to Telegram's 1024 characters.
 */
export function evidenceCaption(taskNo: number, row: EvidenceRow): string {
  const label = `<b>#${taskNo} · ${escapeHtml(row.criterion_id)}</b>`;
  const caption = oneLine(row.caption);
  if (row.degraded === null) return fit((field) => `${label} ✅ ${field}`, caption, CAPTION_LIMIT);
  return fit((field) => `${label} ⚠️ ${field}`, `${caption} · degraded: ${oneLine(row.degraded)}`, CAPTION_LIMIT);
}

/** One Evidence row as one media message, uploaded from the data dir; never an album (DESIGN). */
export function evidenceMediaDraft(task: Task, taskNo: number, row: EvidenceRow, dataDir: string, round: number | null): OutboxDraft {
  const file = { file_path: join(dataDir, row.path) };
  const caption = evidenceCaption(taskNo, row);
  const payload = PHOTO_KINDS.has(row.kind)
    ? { method: 'sendPhoto' as const, params: { photo: file, caption } }
    : row.kind === 'screencast'
      ? { method: 'sendVideo' as const, params: { video: file, caption } }
      : { method: 'sendDocument' as const, params: { document: file, caption } };
  return { kind: EVIDENCE, task_id: task.id, round, payload };
}

/**
 * The media drafts of a round's current Evidence, before/after first, then by `AC<n>` (`inReviewOrder`).
 * None when the env has no Evidence store or data dir.
 */
export function evidenceMedia(task: Task, taskNo: number, round: number, env: CardEnv, draftRound: number | null = round): OutboxDraft[] {
  if (env.evidence === undefined || env.dataDir === undefined) return [];
  const dataDir = env.dataDir;
  return inReviewOrder(currentRows(env.evidence.evidenceOf(task.id, round))).map((row) => evidenceMediaDraft(task, taskNo, row, dataDir, draftRound));
}

/** The newest round, from `review_round + 1` down, that has current Evidence rows; undefined when none has. */
export function newestEvidenceRound(task: Task, env: CardEnv): number | undefined {
  if (env.evidence === undefined) return undefined;
  for (let round = task.review_round + 1; round >= 1; round--) {
    if (currentRows(env.evidence.evidenceOf(task.id, round)).length > 0) return round;
  }
  return undefined;
}
