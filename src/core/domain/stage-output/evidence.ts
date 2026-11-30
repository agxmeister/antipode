import { z } from 'zod';
import { EVIDENCE_KINDS } from '../recipe.ts';

/** One artifact the Evidence Producer made, `name` relative to `ANTIPOD_OUT` (AD-8). */
export const evidenceArtifactSchema = z.strictObject({
  name: z.string().min(1),
  criterion_id: z.string().min(1),
  kind: z.enum(EVIDENCE_KINDS),
  /** Why the artifact is weaker than the Required Evidence asked for; null when it is not. */
  degraded: z.string().nullable(),
  /** An `evidence_id` from `prior/index.json`, or the `name` of another screenshot in this list. */
  before_of: z.string().min(1).optional(),
  caption: z.string().min(1),
});
export type EvidenceArtifact = z.infer<typeof evidenceArtifactSchema>;

/**
 * The Demo the Evidence Producer made with the Recipe's `demo` step: a file the Owner can try, `name`
 * relative to `ANTIPOD_OUT` like an artifact's, and one line on what to try (Owner decision 2026-11-30).
 */
export const evidenceDemoSchema = z.strictObject({
  name: z.string().min(1),
  what_to_try: z.string().min(1),
});
export type EvidenceDemo = z.infer<typeof evidenceDemoSchema>;

/**
 * What an Evidence Producer Stage returns (AD-8). `demo` is null, or absent, when the Recipe declares no
 * Demo or the Task changes nothing the Owner can try.
 */
export const evidenceOutputSchema = z.strictObject({
  artifacts: z.array(evidenceArtifactSchema),
  demo: evidenceDemoSchema.nullable().optional(),
});
export type EvidenceOutput = z.infer<typeof evidenceOutputSchema>;
