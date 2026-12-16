import { z } from 'zod';

const count = z.int().nonnegative().nullable();
const isoTimestamp = z.iso.datetime({ offset: true });

/**
 * One row of `cost_samples` (AD-12, migration 0016): what one Stage attempt used, at most one per Stage.
 * `share` is the five-hour utilization the Stage added, `weekly_share` the same on the weekly window;
 * null when it is not known (no reading on either side, an estimate, or a reset in between).
 */
export const costSampleSchema = z.object({
  stage_id: z.string().min(1),
  task_id: z.string().min(1),
  project_id: z.string().min(1),
  role: z.string().min(1),
  input_tokens: count,
  output_tokens: count,
  cache_read_input_tokens: count,
  cache_creation_input_tokens: count,
  cost_usd: z.number().nonnegative().nullable(),
  duration_ms: count,
  share: z.number().nullable(),
  weekly_share: z.number().nullable(),
  created_at: isoTimestamp,
});
export type CostSample = z.infer<typeof costSampleSchema>;

/** Where a `usage_samples` row came from: the `WindowReader`, or the core estimator over `cost_samples`. */
export const USAGE_SOURCES = ['reading', 'estimate'] as const;
export const usageSourceSchema = z.enum(USAGE_SOURCES);
export type UsageSource = z.infer<typeof usageSourceSchema>;

/** One row of `usage_samples` (AD-12): both windows as read or estimated at `taken_at`. */
export const usageSampleSchema = z.object({
  id: z.string().min(1),
  five_hour_utilization: z.number().nonnegative(),
  five_hour_resets_at: isoTimestamp,
  weekly_utilization: z.number().nonnegative(),
  weekly_resets_at: isoTimestamp,
  source: usageSourceSchema,
  taken_at: isoTimestamp,
});
export type UsageSample = z.infer<typeof usageSampleSchema>;

/**
 * The tokens a sample counts (Owner decision 2026-12-15): input + output + cache creation. Cache reads
 * are stored but not counted. Unknown fields count as zero.
 */
export function countedTokens(sample: Pick<CostSample, 'input_tokens' | 'output_tokens' | 'cache_creation_input_tokens'>): number {
  return (sample.input_tokens ?? 0) + (sample.output_tokens ?? 0) + (sample.cache_creation_input_tokens ?? 0);
}
