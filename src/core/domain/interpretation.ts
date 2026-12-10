import { z } from 'zod';
import { evidenceKindSchema } from './recipe.ts';
import { instructionSchema } from './stage-output/owner-instruction.ts';
import { taskStateSchema } from './task.ts';

/** What an `interpretations` row holds (spec 1-14c): instructions to confirm, or a clarifying question. */
export const INTERPRETATION_KINDS = ['confirm', 'question'] as const;
export const interpretationKindSchema = z.enum(INTERPRETATION_KINDS);
export type InterpretationKind = z.infer<typeof interpretationKindSchema>;

/** `pending` until a tap settles it; only a `pending` row's buttons act. */
export const INTERPRETATION_STATUSES = ['pending', 'confirmed', 'edited', 'answered', 'stale'] as const;
export const interpretationStatusSchema = z.enum(INTERPRETATION_STATUSES);
export type InterpretationStatus = z.infer<typeof interpretationStatusSchema>;

/** The Owner message an Interpretation came from: its text and Telegram id, so a rerun or a new draft keeps it. */
const originSchema = z.strictObject({
  text: z.string().min(1),
  message_id: z.int().positive().nullable(),
  /** `main` when the message arrived (AD-22), for a rerun's or a new draft's `config_sha`. */
  config_sha: z.string().nullable(),
});

/**
 * A `confirm` row's payload: the `amendment` or `cancel`, with any accompanying `new_draft`, in Intake's order;
 * the target's state when the card was made (checked again at `Confirm`); whether confirming restarts it from
 * `implementing`; and the Recipe's Evidence kinds the new draft and the amended criteria are written against.
 */
export const confirmPayloadSchema = originSchema.extend({
  instructions: z.array(instructionSchema).min(1).max(2),
  target_state: taskStateSchema,
  restarts: z.boolean(),
  evidence_kinds: z.array(evidenceKindSchema),
});
export type ConfirmPayload = z.infer<typeof confirmPayloadSchema>;

/** A `question` row's payload: the clarifying question with its quick answers, and how the target was chosen. */
export const questionPayloadSchema = originSchema.extend({
  question: z.strictObject({ text: z.string().min(1), quick_answers: z.array(z.string().min(1)).min(1) }),
  target_origin: z.string().nullable(),
});
export type QuestionPayload = z.infer<typeof questionPayloadSchema>;

const isoTimestamp = z.iso.datetime();

/** One row of `interpretations`: one per Intake Stage that asks or needs a confirmation (migration 0015). */
export const interpretationRowSchema = z.object({
  id: z.string().min(1),
  stage_id: z.string().min(1),
  /** The scratch draft the Intake Stage ran in. */
  draft_id: z.string().min(1),
  project_id: z.string().min(1),
  kind: interpretationKindSchema,
  target_task_id: z.string().min(1).nullable(),
  payload: z.record(z.string(), z.unknown()),
  /** The target's contract version when the row was made; null when it has none or there is no target. */
  contract_version: z.int().positive().nullable(),
  status: interpretationStatusSchema,
  created_at: isoTimestamp,
  updated_at: isoTimestamp,
});
export type InterpretationRow = z.infer<typeof interpretationRowSchema>;
