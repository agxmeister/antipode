import { z } from 'zod';
import type { StageEventRow } from './events.ts';
import type { Stage } from './stage.ts';
import { implementerOutputSchema, triageOutputSchema, validatorOutputSchema, type ImplementerOutput, type TriageOutput, type ValidatorOutput } from './stage-output/index.ts';
import { oneLine } from './text.ts';

/**
 * What the Coordinator-run `testing` Stage stores as its output (AD-13): the step run, how it ended and
 * the tail of its log, read into the next Implementer brief. `step_run_id` is null when the Recipe has
 * no `test` step.
 */
export const testOutputSchema = z.strictObject({
  step_run_id: z.string().min(1).nullable(),
  outcome: z.string().nullable(),
  exit_code: z.int().nullable(),
  log_tail: z.string().nullable(),
});
export type TestOutput = z.infer<typeof testOutputSchema>;

export const PARKED_STATUSES = ['open', 'promoted', 'dismissed'] as const;
export type ParkedStatus = (typeof PARKED_STATUSES)[number];

/** One row of `parking_lot`: a non-blocking finding Triage parked, `P<p_no>` per Task (AD-16). */
export interface ParkedFinding {
  id: string;
  task_id: string;
  p_no: number;
  /** The Validator's `criterion_id`: `AC<n>` when it named a live criterion, else its label trimmed (`normalizeCriterionId`). */
  criterion_id: string;
  note: string;
  status: ParkedStatus;
  /** The Triage Stage that parked it. */
  source_stage_id: string | null;
  created_at: string;
}

/**
 * A Validator's `criterion_id` as it is parked (deferred 1-9 #14): `ac 2`, `AC2:`, `ac-2` become `AC2` when the
 * Task has an active criterion 2 (`liveAcNos`); any other label is kept, trimmed.
 */
export function normalizeCriterionId(label: string, liveAcNos: readonly number[]): string {
  const trimmed = label.trim();
  const match = /^ac\s*[-_.#]?\s*(\d+)\s*[:.)\]]?$/i.exec(trimmed);
  if (match === null) return trimmed;
  const acNo = Number(match[1]);
  return liveAcNos.includes(acNo) ? `AC${acNo}` : trimmed;
}

/** Text as a repeat park compares it (deferred 1-9 #13): trimmed, whitespace collapsed, case-folded. */
function folded(text: string): string {
  return oneLine(text).toLowerCase();
}

/** The key two findings of one Task are the same finding by: their folded `criterion_id` and note. */
export function findingKey(finding: { criterion_id: string; note: string }): string {
  return `${folded(finding.criterion_id)}\u0000${folded(finding.note)}`;
}

/** One Implementer lap: the n-th Implementer Stage that returned output, with its status and summary. */
export interface Lap {
  n: number;
  status: ImplementerOutput['status'];
  summary: string;
}

/** The Stage's stored output parsed with `schema`, or undefined when it has none or another shape. */
function outputOf<T>(stage: Stage, schema: z.ZodType<T>): T | undefined {
  if (stage.output === undefined || stage.output === null) return undefined;
  const parsed = schema.safeParse(stage.output);
  return parsed.success ? parsed.data : undefined;
}

export function implementerOutputOf(stage: Stage): ImplementerOutput | undefined {
  return stage.role === 'implementer' ? outputOf(stage, implementerOutputSchema) : undefined;
}

export function validatorOutputOf(stage: Stage): ValidatorOutput | undefined {
  return stage.role === 'validator' ? outputOf(stage, validatorOutputSchema) : undefined;
}

export function triageOutputOf(stage: Stage): TriageOutput | undefined {
  return stage.role === 'triage' ? outputOf(stage, triageOutputSchema) : undefined;
}

export function testOutputOf(stage: Stage): TestOutput | undefined {
  return stage.role === 'test' ? outputOf(stage, testOutputSchema) : undefined;
}

/** Every Implementer lap of a Task, oldest first, from its `stages` rows (in insertion order). */
export function lapsOf(stages: readonly Stage[]): Lap[] {
  const laps: Lap[] = [];
  for (const stage of stages) {
    const output = implementerOutputOf(stage);
    if (output !== undefined) laps.push({ n: laps.length + 1, status: output.status, summary: output.summary });
  }
  return laps;
}

/** What ended the last lap, read from the Stages after its Implementer output (AD-21). */
export interface LastLap {
  /** The Implementer's output that opened the lap: `blocked` carries the blocker in its summary. */
  implementer: ImplementerOutput;
  /** The Validator's blocking findings. */
  blocking: ValidatorOutput['findings'];
  /** The Validator's non-blocking findings: what Triage weighs and `park` parks. */
  nonblocking: ValidatorOutput['findings'];
  /** The failed test step. */
  testFailure?: TestOutput;
  /** The Triage reason that sent the Task back. */
  triageReason?: string;
  /** Why ingest rejected the Evidence Producer's output (`evidence_missing`, AD-8). */
  evidenceMissing?: string;
  /** The Evidence-mode Validator output that rejected the Evidence (`evidence_rejected`). */
  evidenceRejected?: ValidatorOutput;
  /** The Owner's Correction note that sent the Task back from its latest Review, until the next Review (AD-4). */
  correction?: string;
  /** Integration after Accept failed and sent the lap back (AD-13): why, and what the Implementer needs. */
  integration?: IntegrationFailureNote;
}

/** A `rebase_or_revalidation_failed` as the next Implementer brief reads it. */
export interface IntegrationFailureNote {
  reason: string;
  detail: string;
}

/** The `evidence_missing` reason when ingest gave none. */
export const EVIDENCE_MISSING_REASON = 'the Evidence Producer listed no usable Evidence';

function missingReasonOf(event: StageEventRow): string {
  const reason = (JSON.parse(event.payload) as { reason?: unknown }).reason;
  return typeof reason === 'string' && reason !== '' ? reason : EVIDENCE_MISSING_REASON;
}

/** The applied event that a Stage's output mapped to, if any. */
function appliedEventOf(events: readonly StageEventRow[], stageId: string): StageEventRow | undefined {
  return events.find((row) => row.status === 'applied' && row.stage_id === stageId && row.event_type !== 'stage_started' && row.event_type !== 'stage_failed');
}

/**
 * The outputs of the Stages since the latest Implementer output, ignoring `current` (the Stage being
 * briefed): the last lap's blocking findings, a failed test, Triage's reason, and with the Task's
 * `events` the `evidence_missing` reason and the Evidence-mode verdicts that rejected the Evidence.
 * A Validator after the lap's Evidence Producer judged Evidence, not the Branch, so its findings are
 * not the lap's. Undefined before the first lap.
 */
export function lastLapOf(stages: readonly Stage[], current?: string, events: readonly StageEventRow[] = []): LastLap | undefined {
  const done = stages.filter((stage) => stage.id !== current && stage.output !== undefined && stage.output !== null);
  let start = -1;
  for (let i = done.length - 1; i >= 0; i--) {
    if (done[i]!.role === 'implementer') {
      start = i;
      break;
    }
  }
  if (start < 0) return undefined;
  const implementer = implementerOutputOf(done[start]!);
  if (implementer === undefined) return undefined;
  const lap: LastLap = { implementer, blocking: [], nonblocking: [] };
  const correction = correctionOf(events);
  if (correction !== undefined) lap.correction = correction;
  const integration = integrationFailureOf(events);
  if (integration !== undefined) lap.integration = integration;
  let evidenced = false;
  for (const stage of done.slice(start + 1)) {
    if (stage.role === 'evidence-producer') {
      evidenced = true;
      const event = appliedEventOf(events, stage.id);
      if (event?.event_type === 'evidence_missing') {
        lap.evidenceMissing = missingReasonOf(event);
      }
      continue;
    }
    const validator = validatorOutputOf(stage);
    if (validator !== undefined && evidenced) {
      if (appliedEventOf(events, stage.id)?.event_type === 'evidence_rejected') lap.evidenceRejected = validator;
      continue;
    }
    if (validator !== undefined) {
      lap.blocking = validator.findings.filter((finding) => finding.blocking);
      lap.nonblocking = validator.findings.filter((finding) => !finding.blocking);
    }
    const test = testOutputOf(stage);
    if (test !== undefined && (test.outcome === 'timeout' || (test.exit_code !== null && test.exit_code !== 0))) lap.testFailure = test;
    const triage = triageOutputOf(stage);
    if (triage !== undefined) lap.triageReason = triage.reason;
  }
  return lap;
}

/**
 * The note of the `correction` that sent the Task back from its latest Review: the newest applied
 * `correction`, unless a newer Review (`evidence_verified`) came after it.
 */
export function correctionOf(events: readonly StageEventRow[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const row = events[i]!;
    if (row.status !== 'applied') continue;
    if (row.event_type === 'evidence_verified') return undefined;
    if (row.event_type === 'correction') {
      const note = (JSON.parse(row.payload) as { note?: unknown }).note;
      return typeof note === 'string' && note !== '' ? note : undefined;
    }
  }
  return undefined;
}

/** Why the Task's latest Evidence was refused: by ingest, or by the Evidence-mode Validator. */
export type EvidenceRefusal = Pick<LastLap, 'evidenceMissing' | 'evidenceRejected'>;

/**
 * The newest refusal of the Task's Evidence since its latest Review, for the next Evidence Producer: it has to
 * mend what an Implementer cannot, such as a wrong kind or a missing before/after. Unlike `lastLapOf` it looks
 * past the Implementer that ran in between.
 */
export function evidenceRefusalOf(events: readonly StageEventRow[], stages: readonly Stage[]): EvidenceRefusal | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const row = events[i]!;
    if (row.status !== 'applied') continue;
    if (row.event_type === 'evidence_verified') return undefined;
    if (row.event_type === 'evidence_missing') return { evidenceMissing: missingReasonOf(row) };
    if (row.event_type === 'evidence_rejected') {
      const stage = stages.find((candidate) => candidate.id === row.stage_id);
      const output = stage === undefined ? undefined : validatorOutputOf(stage);
      return output === undefined ? undefined : { evidenceRejected: output };
    }
  }
  return undefined;
}

/**
 * The `rebase_or_revalidation_failed` that sent the Task back from Integration, while no Implementer has
 * reported on it yet: the newest applied one, unless an `implementer_done` or `implementer_blocked` came after.
 */
export function integrationFailureOf(events: readonly StageEventRow[]): IntegrationFailureNote | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const row = events[i]!;
    if (row.status !== 'applied') continue;
    if (row.event_type === 'implementer_done' || row.event_type === 'implementer_blocked') return undefined;
    if (row.event_type === 'rebase_or_revalidation_failed') {
      const payload = JSON.parse(row.payload) as { reason?: unknown; detail?: unknown };
      return { reason: typeof payload.reason === 'string' ? payload.reason : 'unknown', detail: typeof payload.detail === 'string' ? payload.detail : '' };
    }
  }
  return undefined;
}

/**
 * Whether Integration after Accept sent the Task back since the Review before round `round`: an applied
 * `rebase_or_revalidation_failed` between the Review that opened round `round - 1` and the one that opened
 * round `round` (each opened by `evidence_verified`, AD-16). The Review card then says so (EXPERIENCE).
 */
export function reworkedAfterAccept(events: readonly StageEventRow[], round: number): boolean {
  let reviews = 0;
  let found = false;
  for (const row of events) {
    if (row.status !== 'applied') continue;
    if (row.event_type === 'evidence_verified') {
      reviews += 1;
      if (reviews >= round) return found;
      found = false;
    } else if (row.event_type === 'rebase_or_revalidation_failed' && reviews === round - 1) {
      found = true;
    }
  }
  return found;
}

/**
 * The event that entered the Task's current `triage` visit: the newest applied event into `triage`
 * from another state, skipping Stage retries (`triage → triage`) and a return from `paused`.
 * `budget_spent` means the Triage decides on a spent budget (AD-3).
 */
export function triageCause(events: readonly StageEventRow[]): string | undefined {
  return enteredBy(events, 'triage');
}

/**
 * The event that entered the Task's current `stuck` visit, skipping a return from `paused`.
 * `deps_unsatisfiable` means no budget can help: no `Raise budget +2`, no `budget_raised` (AD-3).
 */
export function stuckCause(events: readonly StageEventRow[]): string | undefined {
  return enteredBy(events, 'stuck');
}

/**
 * The event that ended the Task's latest `stuck` visit, for a Task that is no longer stuck: the newest
 * applied event out of `stuck`, or, when that was `pause`, the event that then ended the pause.
 */
export function stuckExit(events: readonly StageEventRow[]): StageEventRow | undefined {
  let pausedExit: StageEventRow | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const row = events[i]!;
    if (row.status !== 'applied' || row.from_state === row.to_state) continue;
    if (row.from_state === 'paused') {
      pausedExit = row;
    } else if (row.from_state === 'stuck') {
      return row.to_state === 'paused' && pausedExit !== undefined && pausedExit.to_state !== 'stuck' ? pausedExit : row;
    } else if (row.to_state === 'paused') {
      pausedExit = undefined;
    }
  }
  return undefined;
}

/** The newest applied event into `state` from another state, skipping Stage retries and a resume from `paused`. */
function enteredBy(events: readonly StageEventRow[], state: string): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const row = events[i]!;
    if (row.status !== 'applied' || row.to_state !== state) continue;
    if (row.from_state === state || row.from_state === 'paused') continue;
    return row.event_type;
  }
  return undefined;
}

/** The newest applied event of `type`, or undefined. */
function latestApplied(events: readonly StageEventRow[], type: string): StageEventRow | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const row = events[i]!;
    if (row.status === 'applied' && row.event_type === type) return row;
  }
  return undefined;
}

function byProject(row: StageEventRow): boolean {
  return (JSON.parse(row.payload) as { by?: unknown }).by === 'project';
}

/**
 * Whether a Project pause paused the Task (AD-3): its newest applied `pause` carries `by: 'project'`.
 * A Task paused one by one, before or after the Project pause, stays paused on Project `/resume`.
 */
export function pausedByProject(events: readonly StageEventRow[]): boolean {
  const pause = latestApplied(events, 'pause');
  return pause !== undefined && byProject(pause);
}

/**
 * Whether the Owner resumed the Task one by one while its Project is paused (AD-11): its newest applied
 * `resume` is individual (no `by`) and at or after `pausedAt`. Such a Task passes the Project-pause gate.
 */
export function resumedIndividuallySince(events: readonly StageEventRow[], pausedAt: string): boolean {
  const resume = latestApplied(events, 'resume');
  return resume !== undefined && !byProject(resume) && resume.created_at >= pausedAt;
}
