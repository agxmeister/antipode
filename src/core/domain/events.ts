import { z } from 'zod';
import { evidenceKindSchema } from './recipe.ts';
import { stageUsageSchema } from './stage.ts';
import { taskStateSchema } from './task.ts';

const stageId = z.string().min(1);

/** Why Integration after Accept failed (AD-13). */
export const INTEGRATION_FAILURES = ['conflict', 'test', 'validator'] as const;
export type IntegrationFailure = (typeof INTEGRATION_FAILURES)[number];
/** The longest release label the Review card shows (Owner decision 2026-12-03). */
export const RELEASE_LABEL_MAX = 100;

function plain<T extends string>(type: T) {
  return z.strictObject({ type: z.literal(type) });
}

/** A Stage or step event: carries the `stage_id` it reports on and is stale-checked (AD-3). */
function fromStage<T extends string>(type: T) {
  return z.strictObject({ type: z.literal(type), stage_id: stageId });
}

/**
 * Usage of the agent Stage an event reports on (AD-4): null when unknown (no `result` message, as
 * after SIGTERM); absent on events that no agent run produced.
 */
const usage = stageUsageSchema.nullable().optional();

/** The typed result of an agent Stage: its `stage_id` and the usage read from its stream. */
function fromAgent<T extends string>(type: T) {
  return z.strictObject({ type: z.literal(type), stage_id: stageId, usage });
}

/**
 * Every event the Coordinator applies to an existing Task: the AD-3 diagram arrows, the generic
 * events of the AD-3 Rule, and the Stage lifecycle events `stage_started` and `stage_failed`.
 * Creation (`new_draft`, `bootstrap_created`) has no Task to apply to and goes through
 * `Coordinator.createTask`, which records the source of a `new_draft` (text or inbox path and blob).
 */
export const eventSchema = z.discriminatedUnion('type', [
  // Draft and approval. `draft_ready` names the Intake Stage that wrote the draft; a contract file
  // imported complete has no Stage and no `stage_id` (AD-5).
  // `reply` is Owner text that reached the draft while that Intake Stage ran; it derives a `draft_reply`.
  z.strictObject({ type: z.literal('draft_ready'), stage_id: stageId.optional(), usage, reply: z.string().min(1).optional() }),
  /** The Owner's reply to the Draft card; it joins the Intake brief. */
  z.strictObject({ type: z.literal('draft_reply'), text: z.string().min(1) }),
  /** `main` at approval becomes `config_sha`; feasibility is checked against its Recipe's Evidence kinds (CAP-4). */
  z.strictObject({ type: z.literal('approved'), config_sha: z.string().min(1).nullable(), evidence_kinds: z.array(evidenceKindSchema) }),
  plain('discarded'),
  plain('undone'),
  plain('undo_expired'),
  // Scheduling
  plain('deps_unmerged'),
  plain('deps_merged'),
  plain('scheduler_start'),
  z.strictObject({ type: z.literal('deps_unsatisfiable'), reason: z.string().min(1) }),
  // Stage lifecycle
  fromStage('stage_started'),
  // `detail`: one line of what went wrong, at most 200 characters (AD-4); see `oneLineDetail`.
  z.strictObject({ type: z.literal('stage_failed'), stage_id: stageId, reason: z.string().min(1), detail: z.string().min(1).max(200).optional(), usage }),
  z.strictObject({ type: z.literal('stage_retries_exhausted'), reason: z.string().min(1).optional() }),
  // Stage and step results
  fromAgent('implementer_done'),
  /** The Implementer reported `blocked`: Triage reads the blocker from its summary (Owner decision 2026-11-20). */
  fromAgent('implementer_blocked'),
  fromStage('test_failed'),
  fromStage('test_passed'),
  fromAgent('blocking_findings'),
  fromAgent('nonblocking_findings'),
  fromAgent('pass'),
  // Triage's `reason` rides along: a Triage entered with `budget_spent` applies either as `reason_written` (AD-3).
  z.strictObject({ type: z.literal('rerun'), stage_id: stageId, reason: z.string().min(1).optional(), usage }),
  z.strictObject({ type: z.literal('parked'), stage_id: stageId, reason: z.string().min(1).optional(), usage }),
  z.strictObject({ type: z.literal('reason_written'), stage_id: stageId, reason: z.string().min(1), usage }),
  fromAgent('evidence_produced'),
  // Why ingest rejected the Evidence Producer's output; the next Implementer brief carries it (AD-8).
  z.strictObject({ type: z.literal('evidence_missing'), stage_id: stageId, reason: z.string().min(1).optional(), usage }),
  fromAgent('evidence_rejected'),
  fromAgent('evidence_verified'),
  // Review, Integration and Release
  /** The Owner's Correction from a reply Intake read (AD-9); the next Implementer brief carries `note`. */
  z.strictObject({ type: z.literal('correction'), note: z.string().min(1) }),
  plain('accepted'),
  /**
   * Integration after Accept failed (AD-13): a rebase conflict (`detail` the conflicted paths), the `test`
   * step after the rebase (`detail` its log tail) or the Validator's blocking findings. The next Implementer
   * brief carries it.
   */
  z.strictObject({
    type: z.literal('rebase_or_revalidation_failed'),
    stage_id: stageId,
    reason: z.enum(INTEGRATION_FAILURES),
    detail: z.string(),
    usage,
  }),
  /** The Integration Stage fast-forwarded and pushed `main` after the Validator passed (AD-5, AD-13). */
  fromAgent('merged'),
  /** The Recipe `release` step exited 0; `label` is the first line of its `release.txt`, at most 100 characters. */
  z.strictObject({ type: z.literal('release_done'), label: z.string().min(1).max(RELEASE_LABEL_MAX).optional() }),
  plain('no_release_step'),
  /** `reason`: one line of at most 200 characters (`exit <code>: <last log line>`, `timeout`, `capability_busy`). */
  z.strictObject({ type: z.literal('release_failed'), reason: z.string().min(1).max(200) }),
  plain('retry_release'),
  plain('leave_it'),
  // Budget
  plain('budget_spent'),
  z.strictObject({ type: z.literal('budget_raised'), amount: z.int().positive() }),
  // Generic Owner events. A `cancel` naming a Stage is Intake's `not_actionable`: that Stage succeeded.
  z.strictObject({ type: z.literal('cancel'), stage_id: stageId.optional(), usage }),
  /** `by: 'project'` only from a Project `/pause` (AD-3): Project `/resume` resumes exactly those Tasks. */
  z.strictObject({ type: z.literal('pause'), by: z.literal('project').optional() }),
  /** `by: 'project'` only from a Project `/resume`; an individual `/resume` lets the Task past the Project hold (AD-11). */
  z.strictObject({ type: z.literal('resume'), by: z.literal('project').optional() }),
  plain('amended'),
]);

export type Event = z.infer<typeof eventSchema>;
export type EventType = Event['type'];
export type EventOf<T extends EventType> = Extract<Event, { type: T }>;

/** Every event type, in schema order. */
export const EVENT_TYPES: readonly EventType[] = eventSchema.options.map(
  (option) => option.shape.type.value as EventType,
);

/** Event types that carry a `stage_id`. */
export const STAGE_EVENT_TYPES: readonly EventType[] = eventSchema.options
  .filter((option) => 'stage_id' in option.shape)
  .map((option) => option.shape.type.value as EventType);

export type StageEvent = Extract<Event, { stage_id: string }>;

export function isStageEvent(event: Event): event is StageEvent {
  return 'stage_id' in event && event.stage_id !== undefined;
}

/** Events that create a Task rather than move one (the `[*]` arrows of the AD-3 diagram). */
/** The `stage_id` an event names, when it names one. */
export function stageIdOf(event: Event): string | undefined {
  return 'stage_id' in event ? event.stage_id : undefined;
}

export const CREATION_EVENT_TYPES = ['new_draft', 'bootstrap_created'] as const;
export type CreationEventType = (typeof CREATION_EVENT_TYPES)[number];

export const stageEventStatusSchema = z.enum(['applied', 'ignored']);
export const ignoreReasonSchema = z.enum(['invalid', 'stale']);
export type IgnoreReason = z.infer<typeof ignoreReasonSchema>;

/** One row of the append-only `stage_events` table: what arrived and what the Coordinator did with it. */
export const stageEventRowSchema = z.object({
  id: z.string().min(1),
  task_id: z.string().min(1),
  stage_id: z.string().min(1).nullable(),
  event_type: z.string().min(1),
  /** The full event as received, JSON. */
  payload: z.string(),
  status: stageEventStatusSchema,
  ignore_reason: ignoreReasonSchema.nullable(),
  from_state: taskStateSchema.nullable(),
  to_state: taskStateSchema.nullable(),
  created_at: z.iso.datetime(),
});
export type StageEventRow = z.infer<typeof stageEventRowSchema>;
