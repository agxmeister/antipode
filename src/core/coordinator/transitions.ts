import type { Effect } from '../domain/effects.ts';
import { isStageEvent, type Event, type EventOf, type EventType, type IgnoreReason } from '../domain/events.ts';
import { isLiveStage, LIVE_STAGE_STATUSES, STAGE_RESTART, type Stage, type StageStatus } from '../domain/stage.ts';
import { ACTIVE_STATES, ONBOARDING_BLOCKED, TERMINAL_STATES, type Task, type TaskPatch, type TaskState } from '../domain/task.ts';

/** What `transition` needs from the outside world, so the function itself stays pure. */
export interface TransitionContext {
  now: Date;
  /** Mints the id of a Stage the transition starts. */
  newId(): string;
  /**
   * `retries` of `config.yaml` `roles.<role>` (AD-4); roles without a config entry get `DEFAULT_STAGE_RETRIES`.
   * A Stage whose launch stored its resolved Role Config `retries` uses that instead.
   */
  retriesFor(role: string): number;
  limits: { undo_accept_ms: number; undo_discard_ms: number };
  /**
   * The next per-Project Task number (AD-16), read when the first `draft_ready` assigns it. `approved` reads it
   * too, only as a guard for a Task numbered by neither `draft_ready` nor migration 0014.
   */
  nextTaskNo(): number;
  /**
   * Why `approved` must be refused (open question, infeasible criterion, bad dependency), or undefined
   * when it may be applied (CAP-8, CAP-9). Absent means nothing refuses.
   */
  approvalRefusal?(event: EventOf<'approved'>): string | undefined;
  /** Whether the draft has a contract version, i.e. its Intake run was a revision (AD-3). Absent means no. */
  hasContract?(): boolean;
  /**
   * The event that entered the current `triage` visit (`triageCause` of `domain/loop.ts`). A Triage
   * entered with `budget_spent` applies `rerun` and `parked` as `reason_written` (AD-3). Absent means unknown.
   */
  triageCause?(): string | undefined;
  /**
   * The event that entered the current `stuck` visit (`stuckCause` of `domain/loop.ts`). A Task stuck by
   * `deps_unsatisfiable` ignores `budget_raised` as invalid (AD-3). Absent means unknown.
   */
  stuckCause?(): string | undefined;
}

/** The Draft card, rendered from the rows; sent once, then edited in place. Payload `{refusal?, closed?}`. */
export const DRAFT_CARD = 'draft_card';
/** Intake gave up on a draft: `👀` becomes `👎` with `Couldn't process that — send it again.` (AD-10). */
export const INTAKE_FAILED = 'intake_failed';
/**
 * The loud Stuck card (DESIGN `stuck-card`), sent on every entry to `stuck` with payload `{reason}`.
 * Later renders edit that card: `{mode: 'confirm' | 'restore'}` swaps its buttons, `{closed: 'raised', amount}`,
 * `{closed: 'cancelled' | 'paused' | 'amended'}` replace them with a state line.
 */
export const STUCK_CARD = 'stuck_card';
/**
 * The Review group (AD-10, DESIGN `review-card`), sent once per round on entry to `in_review` from
 * `verifying`, payload `{round}`: one silent media message per current Evidence row, the Demo, then the
 * loud Review card.
 */
export const REVIEW = 'review';
/**
 * An in-place edit of a round's Review card, payload `{mode, round}`: `accepted` (state line and `[Undo]`),
 * `restore` (Row 1 back), `settled` (state line, no keyboard), `changes` (no keyboard, then the
 * Correction prompt), `paused` (`⏸ Paused by you`, no keyboard), `cancelled` (`Cancelled · branch kept`,
 * no keyboard), `amended` (`⏳ Amended · resuming`, no keyboard).
 */
export const REVIEW_CARD = 'review_card';
/**
 * The silent reply to the Review card when a Task is released (EXPERIENCE `Review card`), payload
 * `{label?}` after a `release` step, `{no_release_step: true}` when the Recipe declares none.
 */
export const RELEASED = 'released';
/**
 * The loud Release-failed notice (EXPERIENCE State Patterns), payload `{reason}` with `Retry release` ·
 * `Leave it`; later renders edit it: `{mode: 'retrying' | 'left'}`.
 */
export const RELEASE_FAILED = 'release_failed';
/**
 * The loud Onboarding-blocked notice (EXPERIENCE State Patterns, AD-13), sent when a bootstrap's first
 * `test_failed`, `evidence_missing` or `stage_retries_exhausted` cancels it. Payload `{step}` for the failed
 * Recipe step (`test`, or `evidence` with the `stage_id` whose latest run it was), whose log follows as a
 * document; or `{role, reason, detail}` of the Stage failure when no step run failed.
 */
export const ONBOARDING_BLOCKED_NOTICE = ONBOARDING_BLOCKED;
/** The Stuck card's state line by the event that ended its visit (DESIGN `stuck-card` item 6). */
export const STUCK_CLOSES: Readonly<Record<string, string>> = { budget_raised: 'raised', cancel: 'cancelled', pause: 'paused', amended: 'amended' };
/** States whose Review card may still carry buttons (`Accept`, `[Undo]`) when `cancel` strips them. */
const CARDED_REVIEW_STATES: readonly TaskState[] = ['in_review', 'accept_pending'];
/**
 * States from Integration on, where the code may already be on `main`: `cancel` is `ignored(invalid)` there
 * (AD-3, correct-course 2026-12-06), and `Leave it` ends a failed release.
 */
export const UNCANCELLABLE_STATES: readonly TaskState[] = ['integrating', 'merged', 'release_failed'];

/** Whether `cancel` is refused for `task`: from Integration on, or paused from there (Owner decision 2026-12-07). */
export function cancelRefused(task: Pick<Task, 'state' | 'resume_state'>): boolean {
  if (UNCANCELLABLE_STATES.includes(task.state)) return true;
  return task.state === 'paused' && task.resume_state !== null && UNCANCELLABLE_STATES.includes(task.resume_state);
}
/**
 * States `amended` is refused from besides the non-`ACTIVE` ones: Integration has started, so the code may already
 * be on `main` (AD-3, Owner decision 2026-12-09). `accept_pending`, `merged` and `release_failed` are not `ACTIVE`.
 */
const UNAMENDABLE_STATES: readonly TaskState[] = ['integrating'];

/**
 * Whether `amended` is refused for `task`: outside `ACTIVE`, from `integrating`, or paused from there
 * (Owner decision 2026-12-09, like `cancelRefused`).
 */
export function amendRefused(task: Pick<Task, 'state' | 'resume_state'>): boolean {
  if (!ACTIVE_STATES.includes(task.state) || UNAMENDABLE_STATES.includes(task.state)) return true;
  return task.state === 'paused' && task.resume_state !== null && UNAMENDABLE_STATES.includes(task.resume_state);
}

/** States a Task has not started from: an amendment writes the new version and keeps the state (Owner decision 2026-12-09). */
const NOT_STARTED_STATES: readonly TaskState[] = ['queued', 'waiting_on_dependencies'];

/**
 * Whether a confirmed amendment restarts `task` from `implementing`; false when it keeps a not-started state.
 * `stuckCause` is the event that entered the Task's `stuck` visit: one entered by `deps_unsatisfiable` came
 * from `waiting_on_dependencies`, so the Task has not started either (Owner decision 2026-12-11).
 */
export function amendRestarts(task: Pick<Task, 'state' | 'resume_state'>, stuckCause?: string): boolean {
  const resting = task.state === 'paused' ? task.resume_state : task.state;
  if (resting === 'stuck' && stuckCause === 'deps_unsatisfiable') return false;
  return resting === null || !NOT_STARTED_STATES.includes(resting);
}

/** `stuck_reason` of a spent budget whose Triage gave no reason. */
export const BUDGET_SPENT_REASON = 'Iteration Budget spent';

function draftCard(taskId: string, payload?: Record<string, unknown>): Effect {
  return { kind: 'notify', notice_kind: DRAFT_CARD, task_id: taskId, ...(payload === undefined ? {} : { payload }) };
}

type ReviewCardMode = 'accepted' | 'restore' | 'settled' | 'released' | 'merged' | 'release_failed' | 'left' | 'paused' | 'cancelled' | 'amended';

function reviewCard(taskId: string, mode: ReviewCardMode, round: number, extra: Record<string, unknown> = {}): Effect {
  return { kind: 'notify', notice_kind: REVIEW_CARD, task_id: taskId, payload: { mode, round, ...extra } };
}

/** Retries for a Stage role with no `roles.<role>` entry, such as the `test` step. */
export const DEFAULT_STAGE_RETRIES = 2;

/** Change to the Task's current `stages` row. `running` records `started_at`; the others `ended_at`. */
export interface StageUpdate {
  status: Exclude<StageStatus, 'starting'>;
  reason: string | null;
  /** The one-line failure detail of a `failed` attempt (AD-4); absent leaves the column as it is. */
  detail?: string | null;
}

/** A new `stages` row the Coordinator inserts as `starting` inside the transaction (AD-3). */
export interface StageStart {
  id: string;
  role: string;
  attempt: number;
}

export interface Applied {
  ignored?: undefined;
  next: TaskState;
  patch: TaskPatch;
  effects: Effect[];
  stageUpdate?: StageUpdate;
  startStage?: StageStart;
  /** Applied by the Coordinator in the same transaction, after this outcome is written. */
  derived: Event[];
  /** A change to the Task's Project row, written in the same transaction (a released bootstrap, AD-13). */
  projectPatch?: { bootstrap_accepted_at: string };
}

export interface Ignored {
  ignored: IgnoreReason;
}

export type Outcome = Applied | Ignored;

/**
 * States that run a Stage, and the Role of that Stage. `test` is the Coordinator-run Recipe step; the
 * `integrating` Stage is the Validator in Code mode, launched by the `integrate` effect after the rebase
 * and the `test` step (AD-13).
 */
export const STAGE_ROLES: Readonly<Partial<Record<TaskState, string>>> = {
  draft: 'intake',
  implementing: 'implementer',
  testing: 'test',
  validating: 'validator',
  triage: 'triage',
  evidencing: 'evidence-producer',
  verifying: 'validator',
  integrating: 'validator',
};

/** Causes of entering `implementing` that consume one unit of Iteration Budget (AD-3). */
export const COUNTING_CAUSES: ReadonlySet<EventType> = new Set<EventType>([
  'scheduler_start',
  'blocking_findings',
  'rerun',
  'evidence_missing',
  'evidence_rejected',
  'test_failed',
  'rebase_or_revalidation_failed',
  'budget_raised',
]);

export function isStageState(state: TaskState): boolean {
  return STAGE_ROLES[state] !== undefined;
}

interface EnterOptions {
  cause: EventType;
  attempt?: number;
  patch?: TaskPatch;
  stageUpdate?: StageUpdate;
  /** `release_done`'s label. */
  label?: string;
  /** `release_failed`'s reason. */
  reason?: string;
}

/**
 * Entering `released` from `merged` or `release_failed` (EXPERIENCE `Review card`, Owner decisions
 * 2026-12-03): the card's state line, the silent reply (none for `Leave it`, whose notice is edited
 * instead), and the worktree goes; the Branch is kept (AD-5).
 */
function releasedEffects(task: Task, opts: EnterOptions): Effect[] {
  const effects: Effect[] = [];
  const round = task.review_round;
  if (opts.cause === 'release_done') {
    const label = opts.label === undefined ? {} : { label: opts.label };
    effects.push(reviewCard(task.id, 'released', round, label), { kind: 'notify', notice_kind: RELEASED, task_id: task.id, payload: label });
  } else if (opts.cause === 'no_release_step') {
    effects.push(reviewCard(task.id, 'merged', round), { kind: 'notify', notice_kind: RELEASED, task_id: task.id, payload: { no_release_step: true } });
  } else if (opts.cause === 'leave_it') {
    effects.push(reviewCard(task.id, 'left', round), { kind: 'notify', notice_kind: RELEASE_FAILED, task_id: task.id, payload: { mode: 'left' } });
  }
  effects.push({ kind: 'remove_worktree', task_id: task.id });
  return effects;
}

/**
 * Enters `next` from `task.state`: ends a live Stage the caller has not already settled, resets
 * the per-state columns, starts the Stage of a Stage state (checking the budget first when the
 * cause counts), bumps `review_round` on `in_review`, opens undo windows, schedules Integration
 * and Release effects.
 */
function enter(next: TaskState, task: Task, stage: Stage | undefined, ctx: TransitionContext, opts: EnterOptions): Applied {
  const patch: TaskPatch = { ...opts.patch };
  const effects: Effect[] = [];
  const derived: Event[] = [];
  let projectPatch: Applied['projectPatch'];
  let stageUpdate = opts.stageUpdate;
  if (stageUpdate === undefined && isLiveStage(stage) && stage.id === task.current_stage_id) {
    stageUpdate = { status: 'cancelled', reason: opts.cause };
    effects.push({ kind: 'cancel_stage', stage_id: stage.id, task_id: task.id, reason: opts.cause });
  }

  patch.current_stage_id = null;
  if (next !== 'paused') patch.resume_state = null;
  if (next !== 'accept_pending' && next !== 'discard_pending') patch.undo_expires_at = null;
  // A paused Stuck Task keeps its reason, so `resume` re-sends the card with it.
  if (next !== 'stuck' && !(next === 'paused' && task.state === 'stuck')) patch.stuck_reason = null;
  if (next !== 'queued') patch.waiting_reason = null;
  // Every exit from `stuck` closes the card with a state line (DESIGN `stuck-card` item 6), and so does
  // ending a paused stuck visit by `cancel` or `amended`: the card still reads `⏸ Paused by you`.
  const closes = task.state === 'stuck' || (task.state === 'paused' && task.resume_state === 'stuck' && opts.cause !== 'resume');
  const closed = closes ? STUCK_CLOSES[opts.cause] : undefined;
  if (closed !== undefined) {
    const amount = closed === 'raised' ? { amount: (patch.budget_limit ?? task.budget_limit) - task.budget_limit } : {};
    effects.push({ kind: 'notify', notice_kind: STUCK_CARD, task_id: task.id, payload: { closed, ...amount } });
  }

  // The undo window closed: the Accepted card keeps its state line and loses `[Undo]` (DESIGN `review-card`).
  if (task.state === 'accept_pending' && opts.cause === 'undo_expired') {
    effects.push(reviewCard(task.id, 'settled', task.review_round));
  }

  const role = STAGE_ROLES[next];
  if (role !== undefined) {
    if (next === 'implementing' && COUNTING_CAUSES.has(opts.cause)) {
      const used = patch.budget_used ?? task.budget_used;
      const limit = patch.budget_limit ?? task.budget_limit;
      if (used >= limit) {
        derived.push({ type: 'budget_spent' });
        return { next, patch, effects, stageUpdate, derived };
      }
      patch.budget_used = used + 1;
    }
    const start: StageStart = { id: ctx.newId(), role, attempt: opts.attempt ?? 1 };
    patch.current_stage_id = start.id;
    // The contract projection lands on the Branch before any Stage edits it (AD-21); a retry is no new entry,
    // but an amendment is a new contract version even from `implementing` (spec 1-14c).
    if (next === 'implementing' && (task.state !== 'implementing' || opts.cause === 'amended') && task.kind === 'feature') {
      effects.push({ kind: 'commit_contract', task_id: task.id });
    }
    effects.push(
      next === 'testing'
        ? { kind: 'run_test_step', stage_id: start.id, task_id: task.id, attempt: start.attempt }
        : next === 'integrating'
          ? { kind: 'integrate', stage_id: start.id, task_id: task.id, attempt: start.attempt }
          : { kind: 'start_stage', stage_id: start.id, task_id: task.id, role, attempt: start.attempt },
    );
    return { next, patch, effects, stageUpdate, startStage: start, derived };
  }

  switch (next) {
    case 'in_review':
      // One round per Review delivered (AD-16): only a fresh Review from `verifying` starts a round;
      // `undone` and `resume` return to the same Review and keep it.
      if (opts.cause === 'evidence_verified') {
        const round = task.review_round + 1;
        patch.review_round = round;
        // The previous round's card keeps no live buttons once a new Review begins (AD-10).
        if (task.review_round > 0) effects.push({ kind: 'retire_card', task_id: task.id, round: task.review_round });
        effects.push({ kind: 'notify', notice_kind: REVIEW, task_id: task.id, payload: { round } });
      } else if (opts.cause === 'undone' || opts.cause === 'resume') {
        // Back to the same Review: its card is edited back to `Accept` · `Request changes` (AD-10).
        effects.push(reviewCard(task.id, 'restore', task.review_round));
      }
      break;
    case 'awaiting_approval':
      effects.push(draftCard(task.id));
      break;
    case 'queued':
      if (opts.cause === 'approved') effects.push({ kind: 'prepare_branch', task_id: task.id }, draftCard(task.id));
      break;
    case 'accept_pending':
      patch.undo_expires_at = new Date(ctx.now.getTime() + ctx.limits.undo_accept_ms).toISOString();
      effects.push(reviewCard(task.id, 'accepted', task.review_round));
      break;
    case 'discard_pending':
      patch.undo_expires_at = new Date(ctx.now.getTime() + ctx.limits.undo_discard_ms).toISOString();
      effects.push(draftCard(task.id));
      break;
    case 'cancelled':
      if (task.state === 'discard_pending') effects.push(draftCard(task.id, { closed: 'discarded' }));
      // A cancelled Review keeps no live buttons: `Cancelled · branch kept` (EXPERIENCE State Patterns).
      if (CARDED_REVIEW_STATES.includes(task.state) || (task.state === 'paused' && task.resume_state !== null && CARDED_REVIEW_STATES.includes(task.resume_state))) {
        effects.push(reviewCard(task.id, 'cancelled', task.review_round));
      }
      break;
    case 'paused':
      patch.resume_state = task.state;
      // `⏸ Paused by you` on the Review card, no buttons; `resume` restores them (EXPERIENCE State Patterns).
      if (task.state === 'in_review') effects.push(reviewCard(task.id, 'paused', task.review_round));
      break;
    case 'stuck':
      // Every entry to `stuck` tells the Owner, whichever arrow it came by (CAP-13).
      effects.push({ kind: 'notify', notice_kind: STUCK_CARD, task_id: task.id, payload: { reason: patch.stuck_reason ?? task.stuck_reason ?? '' } });
      break;
    case 'merged':
      // `Retry release`: the notice gives up its buttons, and the outcome follows as on a first run.
      if (opts.cause === 'retry_release') effects.push({ kind: 'notify', notice_kind: RELEASE_FAILED, task_id: task.id, payload: { mode: 'retrying' } });
      effects.push({ kind: 'run_release', task_id: task.id });
      break;
    case 'release_failed':
      effects.push(reviewCard(task.id, 'release_failed', task.review_round));
      effects.push({ kind: 'notify', notice_kind: RELEASE_FAILED, task_id: task.id, payload: { reason: opts.reason ?? '' } });
      break;
    case 'released':
      // A bootstrap never merges (AD-13): accepted, it activates the Project and its Branch goes.
      if (task.state === 'merged' || task.state === 'release_failed') effects.push(...releasedEffects(task, opts));
      if (task.kind === 'bootstrap' && task.state === 'accept_pending') {
        effects.push({ kind: 'delete_branch', task_id: task.id });
        projectPatch = { bootstrap_accepted_at: ctx.now.toISOString() };
      }
      break;
    default:
      break;
  }
  return { next, patch, effects, stageUpdate, derived, ...(projectPatch === undefined ? {} : { projectPatch }) };
}

/**
 * A bootstrap's first test, Evidence or Stage failure (AD-13): `cancelled(onboarding_blocked)` with no
 * budget unit, the Branch kept, and the loud Onboarding-blocked notice with `payload`.
 */
function onboardingBlocked(task: Task, stage: Stage | undefined, ctx: TransitionContext, cause: EventType, payload: Record<string, unknown>, stageUpdate?: StageUpdate): Applied {
  const cancelled = enter('cancelled', task, stage, ctx, { cause, patch: { cancel_reason: ONBOARDING_BLOCKED }, ...(stageUpdate === undefined ? {} : { stageUpdate }) });
  cancelled.effects.push({ kind: 'notify', notice_kind: ONBOARDING_BLOCKED_NOTICE, task_id: task.id, payload });
  return cancelled;
}

const SUCCEEDED: StageUpdate = { status: 'succeeded', reason: null };

type Rule<T extends EventType = EventType> = (
  task: Task,
  stage: Stage | undefined,
  event: EventOf<T>,
  ctx: TransitionContext,
) => Applied;

/** `state --> next: event` for an arrow without a Stage result. */
function go<E extends EventType>(next: TaskState): Rule<E> {
  return (task, stage, event, ctx) => enter(next, task, stage, ctx, { cause: event.type });
}

/** `state --> next: event` for a Stage result: the current Stage row ends `succeeded`. */
function stageDone<E extends EventType>(next: TaskState): Rule<E> {
  return (task, stage, event, ctx) => enter(next, task, stage, ctx, { cause: event.type, stageUpdate: SUCCEEDED });
}

function undoStillOpen(task: Task, ctx: TransitionContext): boolean {
  return task.undo_expires_at !== null && new Date(task.undo_expires_at).getTime() > ctx.now.getTime();
}

/** Whether the current Triage decides on a spent budget: then the loop ends at the Stuck card (AD-3). */
function spent(ctx: TransitionContext): boolean {
  return ctx.triageCause?.() === 'budget_spent';
}

/** `triage --> stuck: reason_written`, with Triage's reason as `stuck_reason`. */
function reasonWritten(task: Task, stage: Stage | undefined, reason: string | undefined, ctx: TransitionContext): Applied {
  return enter('stuck', task, stage, ctx, { cause: 'reason_written', stageUpdate: SUCCEEDED, patch: { stuck_reason: reason ?? BUDGET_SPENT_REASON } });
}

type RuleTable = { [S in TaskState]?: { [E in EventType]?: Rule<E> } };

/** The AD-3 diagram, one entry per arrow. Generic events are handled in `transition` before this table. */
const TABLE: RuleTable = {
  draft: {
    // From the Intake Stage that wrote the draft (it succeeded), or from a complete contract file with no Stage.
    // The first `draft_ready` numbers the Task (AD-16); a revision keeps its number.
    draft_ready: (task, stage, event, ctx) => {
      const ready = enter('awaiting_approval', task, stage, ctx, {
        cause: event.type,
        patch: { task_no: task.task_no ?? ctx.nextTaskNo() },
        ...(event.stage_id === undefined ? {} : { stageUpdate: SUCCEEDED }),
      });
      // A reply that arrived during the run revises the draft at once (`awaiting_approval --> draft`).
      if (event.reply !== undefined) ready.derived.push({ type: 'draft_reply', text: event.reply });
      return ready;
    },
  },
  awaiting_approval: {
    draft_reply: go('draft'),
    approved: (task, stage, event, ctx) =>
      enter('queued', task, stage, ctx, {
        cause: event.type,
        patch: { task_no: task.task_no ?? ctx.nextTaskNo(), config_sha: event.config_sha ?? task.config_sha },
      }),
    discarded: go('discard_pending'),
  },
  discard_pending: {
    undone: go('awaiting_approval'),
    undo_expired: go('cancelled'),
  },
  queued: {
    deps_unmerged: go('waiting_on_dependencies'),
    scheduler_start: go('implementing'),
  },
  waiting_on_dependencies: { deps_merged: go('queued') },
  implementing: {
    implementer_done: stageDone('testing'),
    // A blocked Implementer goes to Triage without a push or a test (Owner decision 2026-11-20; AD-13).
    implementer_blocked: stageDone('triage'),
    budget_spent: go('triage'),
  },
  testing: {
    test_failed: (task, stage, event, ctx) =>
      task.kind === 'bootstrap'
        ? onboardingBlocked(task, stage, ctx, event.type, { step: 'test' }, SUCCEEDED)
        : enter('implementing', task, stage, ctx, { cause: event.type, stageUpdate: SUCCEEDED }),
    test_passed: stageDone('validating'),
  },
  validating: {
    blocking_findings: stageDone('implementing'),
    nonblocking_findings: stageDone('triage'),
    pass: stageDone('evidencing'),
  },
  triage: {
    rerun: (task, stage, event, ctx) =>
      spent(ctx) ? reasonWritten(task, stage, event.reason, ctx) : enter('implementing', task, stage, ctx, { cause: event.type, stageUpdate: SUCCEEDED }),
    // A blocked Branch was never pushed or tested, so it never parks its way to Evidence (AD-3).
    parked: (task, stage, event, ctx) =>
      spent(ctx) || ctx.triageCause?.() === 'implementer_blocked' ? reasonWritten(task, stage, event.reason, ctx) : enter('evidencing', task, stage, ctx, { cause: event.type, stageUpdate: SUCCEEDED }),
    reason_written: (task, stage, event, ctx) => reasonWritten(task, stage, event.reason, ctx),
  },
  evidencing: {
    evidence_produced: stageDone('verifying'),
    evidence_missing: (task, stage, event, ctx) =>
      task.kind === 'bootstrap'
        ? onboardingBlocked(
            task,
            stage,
            ctx,
            event.type,
            { step: 'evidence', stage_id: event.stage_id, role: stage?.role ?? 'evidence-producer', reason: event.reason ?? 'no Evidence' },
            SUCCEEDED,
          )
        : enter('implementing', task, stage, ctx, { cause: event.type, stageUpdate: SUCCEEDED }),
  },
  verifying: {
    evidence_rejected: stageDone('implementing'),
    evidence_verified: stageDone('in_review'),
  },
  in_review: {
    // A Correction can arrive without a `Request changes` tap (a text reply to the card, or `#n`; spec 1-14c):
    // the card loses its buttons here, or nothing retires it if the Task never reaches another Review (AD-10).
    correction: (task, stage, event, ctx) => {
      const outcome = enter('implementing', task, stage, ctx, { cause: event.type });
      if (task.review_round > 0) outcome.effects.unshift({ kind: 'retire_card', task_id: task.id, round: task.review_round });
      return outcome;
    },
    accepted: go('accept_pending'),
  },
  accept_pending: {
    undone: go('in_review'),
    undo_expired: (task, stage, event, ctx) =>
      enter(task.kind === 'bootstrap' ? 'released' : 'integrating', task, stage, ctx, { cause: event.type }),
  },
  // Results of the `integrating` Stage: its rebase, its `test` step or its Validator (AD-13).
  integrating: {
    rebase_or_revalidation_failed: stageDone('implementing'),
    merged: stageDone('merged'),
  },
  merged: {
    release_done: (task, stage, event, ctx) => enter('released', task, stage, ctx, { cause: event.type, ...(event.label === undefined ? {} : { label: event.label }) }),
    no_release_step: go('released'),
    release_failed: (task, stage, event, ctx) => enter('release_failed', task, stage, ctx, { cause: event.type, reason: event.reason }),
  },
  release_failed: {
    retry_release: go('merged'),
    leave_it: go('released'),
  },
  stuck: {
    budget_raised: (task, stage, event, ctx) =>
      enter('implementing', task, stage, ctx, { cause: event.type, patch: { budget_limit: task.budget_limit + event.amount } }),
  },
};

function generic(task: Task, stage: Stage | undefined, event: Event, ctx: TransitionContext): Outcome | undefined {
  const active = ACTIVE_STATES.includes(task.state);
  switch (event.type) {
    case 'cancel':
      if (TERMINAL_STATES.includes(task.state) || cancelRefused(task)) return { ignored: 'invalid' };
      // Naming the current Stage: the Stage's own result, not an ending (AD-3). An Intake Stage whose output
      // makes no draft retires its `draft` Task this way, so the Stage succeeded.
      return enter('cancelled', task, stage, ctx, { cause: event.type, ...(event.stage_id === undefined ? {} : { stageUpdate: SUCCEEDED }) });
    case 'pause':
      return active && task.state !== 'paused' ? enter('paused', task, stage, ctx, { cause: event.type }) : { ignored: 'invalid' };
    case 'resume':
      return task.state === 'paused' && task.resume_state !== null
        ? enter(task.resume_state, task, stage, ctx, { cause: event.type })
        : { ignored: 'invalid' };
    case 'amended': {
      // Criteria changed and confirmed (AD-3): refused once Integration starts; a Task that has not started
      // keeps its state with the new version (Owner decisions 2026-12-09, and 2026-12-11 for `stuck` by
      // `deps_unsatisfiable`, whose Stuck card stays open); any other restarts with a fresh budget.
      if (amendRefused(task)) return { ignored: 'invalid' };
      if (!amendRestarts(task, ctx.stuckCause?.())) return { next: task.state, patch: {}, effects: [], derived: [] };
      const amended = enter('implementing', task, stage, ctx, { cause: event.type, patch: { budget_used: 0 } });
      // The Review card loses its state line's buttons: `⏳ Amended · resuming` (spec 1-14c).
      if (task.state === 'in_review' || (task.state === 'paused' && task.resume_state === 'in_review')) {
        amended.effects.push(reviewCard(task.id, 'amended', task.review_round));
      }
      return amended;
    }
    case 'deps_unsatisfiable':
      return task.state === 'waiting_on_dependencies'
        ? enter('stuck', task, stage, ctx, { cause: event.type, patch: { stuck_reason: event.reason } })
        : { ignored: 'invalid' };
    case 'stage_retries_exhausted': {
      // AD-3: from any state whose current Stage is running. The Stage may already be `failed` when this
      // is the derived event of its final `stage_failed`, applied after that row was settled.
      if (!isStageState(task.state) || stage === undefined || stage.id !== task.current_stage_id) return { ignored: 'invalid' };
      if (!LIVE_STAGE_STATUSES.includes(stage.status) && stage.status !== 'failed') return { ignored: 'invalid' };
      const reason = event.reason ?? `${stage.role} Stage exhausted its retries`;
      if (task.state === 'draft') {
        // Intake gave up (AD-3): a revision returns to its card on the previous version, which still shows
        // it, so the card is not re-rendered; a first run has no card and is cancelled. Either way the
        // Owner's latest message gets `👎` and a reply (AD-10).
        const failed: Effect = { kind: 'notify', notice_kind: INTAKE_FAILED, task_id: task.id, payload: { reason } };
        if (ctx.hasContract?.() === true) {
          const back = enter('awaiting_approval', task, stage, ctx, { cause: event.type });
          back.effects = back.effects.filter((effect) => !(effect.kind === 'notify' && effect.notice_kind === DRAFT_CARD));
          back.effects.push(failed);
          return back;
        }
        const cancelled = enter('cancelled', task, stage, ctx, { cause: event.type });
        cancelled.effects.push(failed);
        return cancelled;
      }
      // A bootstrap reached through Triage keeps the Stuck path (spec 1-13).
      if (task.kind === 'bootstrap' && task.state !== 'triage') {
        // The Stage that kept failing, as the Stuck reason names it (AD-4); no step log to attach.
        const failed = stage.status === 'failed' && stage.reason !== null;
        const payload = { role: stage.role, reason: failed ? stage.reason : reason, detail: failed ? (stage.detail ?? null) : null };
        return onboardingBlocked(task, stage, ctx, event.type, payload);
      }
      return enter('stuck', task, stage, ctx, { cause: event.type, patch: { stuck_reason: reason } });
    }
    case 'stage_started':
      return isStageState(task.state) && stage?.status === 'starting'
        ? { next: task.state, patch: {}, effects: [], stageUpdate: { status: 'running', reason: null }, derived: [] }
        : { ignored: 'invalid' };
    case 'stage_failed': {
      if (!isStageState(task.state) || stage === undefined) return { ignored: 'invalid' };
      const failed: StageUpdate = { status: 'failed', reason: event.reason, detail: event.detail ?? null };
      // The daemon went down, not the Stage: the same attempt again, however many restarts (AD-4, AD-18, CAP-11).
      if (event.reason === STAGE_RESTART) {
        return enter(task.state, task, stage, ctx, { cause: event.type, attempt: stage.attempt, stageUpdate: failed });
      }
      // The Role Config resolved at launch wins (AD-15); a Stage that never got that far uses the config default.
      const retries = stage.retries ?? ctx.retriesFor(stage.role);
      if (stage.attempt <= retries) {
        return enter(task.state, task, stage, ctx, { cause: event.type, attempt: stage.attempt + 1, stageUpdate: failed });
      }
      const detail = event.detail === undefined ? '' : ` (${event.detail})`;
      const reason = `${stage.role} Stage failed ${stage.attempt} times; last failure: ${event.reason}${detail}`;
      return { next: task.state, patch: {}, effects: [], stageUpdate: failed, derived: [{ type: 'stage_retries_exhausted', reason }] };
    }
    default:
      return undefined;
  }
}

/**
 * The Task state machine (AD-3, AD-4, AD-16): pure and synchronous. Stage events are stale unless
 * they name the Task's current, live Stage; an undefined `(state, event)` pair is `ignored(invalid)`.
 * Never throws on input the schema accepts.
 */
export function transition(task: Task, stage: Stage | undefined, event: Event, ctx: TransitionContext): Outcome {
  if (isStageEvent(event)) {
    const current = stage !== undefined && stage.id === task.current_stage_id ? stage : undefined;
    if (event.stage_id !== task.current_stage_id || !isLiveStage(current)) {
      return { ignored: 'stale' };
    }
  }
  const handled = generic(task, stage, event, ctx);
  if (handled !== undefined) {
    return handled;
  }
  // Undo windows: `undone` only while the window is open, `undo_expired` only once it has closed.
  if (event.type === 'undone' && !undoStillOpen(task, ctx)) {
    return { ignored: 'invalid' };
  }
  if (event.type === 'undo_expired' && (task.undo_expires_at === null || undoStillOpen(task, ctx))) {
    return { ignored: 'invalid' };
  }
  // More budget cannot satisfy a dependency (AD-3, Sprint Change Proposal 2026-11-22).
  if (event.type === 'budget_raised' && task.state === 'stuck' && ctx.stuckCause?.() === 'deps_unsatisfiable') {
    return { ignored: 'invalid' };
  }
  // Refused while a question is open or a criterion infeasible, even from a stale button (CAP-8).
  if (event.type === 'approved' && task.state === 'awaiting_approval' && ctx.approvalRefusal?.(event) !== undefined) {
    return { ignored: 'invalid' };
  }
  const rule = (TABLE[task.state] as { [E in EventType]?: Rule<E> } | undefined)?.[event.type] as Rule | undefined;
  return rule === undefined ? { ignored: 'invalid' } : rule(task, stage, event, ctx);
}
