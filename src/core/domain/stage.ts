import { z } from 'zod';

export const STAGE_STATUSES = ['starting', 'running', 'succeeded', 'failed', 'cancelled'] as const;
export const stageStatusSchema = z.enum(STAGE_STATUSES);
export type StageStatus = z.infer<typeof stageStatusSchema>;

/** Statuses in which a Stage's events are still applied (AD-3). */
export const LIVE_STAGE_STATUSES: readonly StageStatus[] = ['starting', 'running'];

/**
 * One row of `stages`: one attempt of one Stage. Role `test` is the Coordinator-run Recipe
 * `test` step (state `testing`), tracked as a Stage so its result events carry a `stage_id` and
 * a crash during it recovers like any other Stage (AD-18).
 */
export const stageSchema = z.object({
  id: z.string().min(1),
  task_id: z.string().min(1),
  role: z.string().min(1),
  attempt: z.int().positive(),
  status: stageStatusSchema,
  /** `failed(<reason>)` or `cancelled(<reason>)`; null otherwise. */
  reason: z.string().nullable(),
  created_at: z.iso.datetime(),
  started_at: z.iso.datetime().nullable(),
  ended_at: z.iso.datetime().nullable(),
  /**
   * `retries` of the resolved Role Config, stored when the Stage is launched so the synchronous
   * retry rule reads it (AD-4, AD-15); null until then, and for the `test` step.
   */
  retries: z.int().nonnegative().nullish(),
  /**
   * The one-line detail of a `failed` attempt (AD-4): the launch error message, `exit <code>: …`,
   * or the first failing output path; null or absent when the failure had none.
   */
  detail: z.string().nullish(),
  /**
   * The attempt's typed output, stored with the event it mapped to (AD-21: briefs are rendered from
   * rows): Implementer summary and status, Validator findings, Triage reason, or the test step's
   * `TestOutput`. Absent until then, and for an attempt that failed.
   */
  output: z.unknown().optional(),
});
export type Stage = z.infer<typeof stageSchema>;

export type StagePatch = Partial<Pick<Stage, 'status' | 'reason' | 'started_at' | 'ended_at' | 'retries' | 'detail'>>;

/**
 * The `stage_failed` reason boot recovery gives a Stage the daemon left `starting` or `running` (AD-18):
 * not a failure of the Stage, so its relaunch keeps the attempt number and uses no retry.
 */
export const STAGE_RESTART = 'restart';

/** The most characters a Stage failure detail keeps (AD-4). */
export const STAGE_DETAIL_MAX = 200;

/**
 * A Stage failure detail as AD-4 stores it: one line (newlines and runs of whitespace collapse to
 * one space), clipped to 199 characters plus `…` past {@link STAGE_DETAIL_MAX}; empty → undefined.
 */
export function oneLineDetail(text: string | null | undefined): string | undefined {
  const line = (text ?? '').replace(/\s+/g, ' ').trim();
  if (line === '') return undefined;
  if (line.length <= STAGE_DETAIL_MAX) return line;
  // Counted in UTF-16 units, as the event schema's `max(200)` counts; a split surrogate pair is dropped.
  const cut = line.slice(0, STAGE_DETAIL_MAX - 1);
  return `${/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut}…`;
}

const count = z.int().nonnegative().nullable();

/**
 * Tokens, estimated cost and wall time of one Stage attempt, read from the final `result` message
 * of its stream (AD-4, AD-12). A field is null when the message did not give it.
 */
export const stageUsageSchema = z.strictObject({
  input_tokens: count,
  output_tokens: count,
  cache_read_input_tokens: count,
  cache_creation_input_tokens: count,
  cost_usd: z.number().nonnegative().nullable(),
  duration_ms: count,
});
export type StageUsage = z.infer<typeof stageUsageSchema>;

export function isLiveStage(stage: Stage | undefined): stage is Stage {
  return stage !== undefined && LIVE_STAGE_STATUSES.includes(stage.status);
}
