import { describe, expect, it } from 'vitest';
import {
  COUNTING_CAUSES,
  DEFAULT_STAGE_RETRIES,
  BUDGET_SPENT_REASON,
  STAGE_ROLES,
  transition,
  UNCANCELLABLE_STATES,
  amendRefused,
  amendRestarts,
  cancelRefused,
  type Applied,
  type TransitionContext,
} from '../../../src/core/coordinator/transitions.ts';
import { EVENT_TYPES, STAGE_EVENT_TYPES, type Event, type EventType } from '../../../src/core/domain/events.ts';
import { DRAFT_CARD, INTAKE_FAILED, ONBOARDING_BLOCKED_NOTICE, RELEASE_FAILED, RELEASED, REVIEW, REVIEW_CARD, STUCK_CARD } from '../../../src/core/domain/notices.ts';
import type { Stage } from '../../../src/core/domain/stage.ts';
import { ACTIVE_STATES, TASK_STATES, type Task, type TaskState } from '../../../src/core/domain/task.ts';

const NOW = new Date('2026-11-08T12:00:00.000Z');
const CURRENT = 'stage-cur';
const LIMITS = { undo_accept_ms: 10_000, undo_discard_ms: 60_000 };

function ctx(overrides: Partial<TransitionContext> = {}): TransitionContext {
  let n = 0;
  return {
    now: NOW,
    newId: () => `new-${++n}`,
    retriesFor: () => 2,
    limits: LIMITS,
    nextTaskNo: () => 7,
    ...overrides,
  };
}

function task(state: TaskState, overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    project_id: 'proj-1',
    kind: 'feature',
    // A Task is numbered by its first `draft_ready` (spec 1-14b); only a first-run draft has no number.
    task_no: state === 'draft' ? null : 3,
    state,
    current_stage_id: CURRENT,
    budget_used: 1,
    budget_limit: 5,
    review_round: 0,
    resume_state: state === 'paused' ? 'implementing' : null,
    stuck_reason: null,
    waiting_reason: null,
    undo_expires_at:
      state === 'accept_pending' || state === 'discard_pending' ? new Date(NOW.getTime() + 5_000).toISOString() : null,
    config_sha: null,
    created_at: NOW.toISOString(),
    updated_at: NOW.toISOString(),
    ...overrides,
  };
}

function stage(state: TaskState, overrides: Partial<Stage> = {}): Stage {
  return {
    id: CURRENT,
    task_id: 'task-1',
    role: STAGE_ROLES[state] ?? 'implementer',
    attempt: 1,
    status: 'running',
    reason: null,
    created_at: NOW.toISOString(),
    started_at: NOW.toISOString(),
    ended_at: null,
    ...overrides,
  };
}

/** Events whose `stage_id` is optional: named only when the test names a Stage. */
const OPTIONAL_STAGE: readonly EventType[] = ['draft_ready', 'cancel'];

/** A well-formed sample of every event type; a Stage event names the current Stage unless told otherwise. */
function sample(type: EventType, stageId?: string): Event {
  switch (type) {
    case 'draft_reply':
      return { type, text: 'make it bigger' };
    case 'approved':
      return { type, config_sha: 'abc123', evidence_kinds: ['screenshot'] };
    case 'stage_failed':
      return { type, stage_id: stageId ?? CURRENT, reason: 'timeout' };
    case 'reason_written':
      return { type, stage_id: stageId ?? CURRENT, reason: 'cannot satisfy AC2' };
    case 'deps_unsatisfiable':
      return { type, reason: 'dependency cancelled' };
    case 'budget_raised':
      return { type, amount: 2 };
    case 'correction':
      return { type, note: 'make the timer bigger' };
    case 'stage_retries_exhausted':
      return { type };
    case 'rebase_or_revalidation_failed':
      return { type, stage_id: stageId ?? CURRENT, reason: 'conflict', detail: 'app/Timer.kt' };
    case 'release_failed':
      return { type, reason: 'exit 2: upload refused' };
    default:
      if (!STAGE_EVENT_TYPES.includes(type) || (OPTIONAL_STAGE.includes(type) && stageId === undefined)) return { type } as Event;
      return { type, stage_id: stageId ?? CURRENT } as Event;
  }
}

function applied(outcome: ReturnType<typeof transition>): Applied {
  if (outcome.ignored !== undefined) {
    throw new Error(`expected an applied outcome, got ignored(${outcome.ignored})`);
  }
  return outcome;
}

const STAGE_STATES = TASK_STATES.filter((s) => STAGE_ROLES[s] !== undefined);

/** Every applied `(state, event)` pair; everything else must be `ignored(invalid)`. */
const EXPECTED: Record<TaskState, Partial<Record<EventType, TaskState>>> = {
  draft: { draft_ready: 'awaiting_approval', stage_retries_exhausted: 'cancelled' },
  awaiting_approval: { draft_reply: 'draft', approved: 'queued', discarded: 'discard_pending' },
  discard_pending: { undone: 'awaiting_approval', undo_expired: 'cancelled' },
  queued: { deps_unmerged: 'waiting_on_dependencies', scheduler_start: 'implementing' },
  waiting_on_dependencies: { deps_merged: 'queued', deps_unsatisfiable: 'stuck' },
  implementing: { implementer_done: 'testing', implementer_blocked: 'triage', budget_spent: 'triage' },
  testing: { test_failed: 'implementing', test_passed: 'validating' },
  validating: { blocking_findings: 'implementing', nonblocking_findings: 'triage', pass: 'evidencing' },
  triage: { rerun: 'implementing', parked: 'evidencing', reason_written: 'stuck' },
  evidencing: { evidence_produced: 'verifying', evidence_missing: 'implementing' },
  verifying: { evidence_rejected: 'implementing', evidence_verified: 'in_review' },
  in_review: { correction: 'implementing', accepted: 'accept_pending' },
  accept_pending: { undone: 'in_review', undo_expired: 'integrating' },
  integrating: { rebase_or_revalidation_failed: 'implementing', merged: 'merged' },
  merged: { release_done: 'released', no_release_step: 'released', release_failed: 'release_failed' },
  release_failed: { retry_release: 'merged', leave_it: 'released' },
  released: {},
  cancelled: {},
  stuck: { budget_raised: 'implementing' },
  paused: { resume: 'implementing' },
};
for (const state of TASK_STATES) {
  const row = EXPECTED[state];
  // No cancel once Integration starts (AD-3, correct-course 2026-12-06).
  if (state !== 'released' && state !== 'cancelled' && !UNCANCELLABLE_STATES.includes(state)) row.cancel = 'cancelled';
  if (ACTIVE_STATES.includes(state)) {
    // An amendment restarts from implementing; a Task that has not started keeps its state with the new version,
    // and Integration refuses it (AD-3, Owner decisions 2026-12-09).
    if (state !== 'integrating') row.amended = state === 'queued' || state === 'waiting_on_dependencies' ? state : 'implementing';
    if (state !== 'paused') row.pause = 'paused';
  }
  if (STAGE_ROLES[state] !== undefined) {
    row.stage_started = state;
    row.stage_failed = state;
    // Intake giving up cancels the draft (AD-10); every other Stage state goes to stuck (AD-3).
    row.stage_retries_exhausted ??= 'stuck';
  }
}

/** A bootstrap Task differs only on its three failure arrows and on `undo_expired` (AD-13). */
const BOOTSTRAP_EXPECTED: Record<TaskState, Partial<Record<EventType, TaskState>>> = Object.fromEntries(
  TASK_STATES.map((state) => {
    const row = { ...EXPECTED[state] };
    if (row.stage_retries_exhausted !== undefined) row.stage_retries_exhausted = 'cancelled';
    return [state, row];
  }),
) as Record<TaskState, Partial<Record<EventType, TaskState>>>;
BOOTSTRAP_EXPECTED.testing.test_failed = 'cancelled';
BOOTSTRAP_EXPECTED.evidencing.evidence_missing = 'cancelled';
BOOTSTRAP_EXPECTED.accept_pending.undo_expired = 'released';
// The Stuck path of a bootstrap reached through Triage is unchanged.
BOOTSTRAP_EXPECTED.triage.stage_retries_exhausted = 'stuck';

describe('transitions table (AD-3)', () => {
  const pairs = TASK_STATES.flatMap((state) => EVENT_TYPES.map((type) => [state, type] as const));

  /** The fixture each event needs to show its arrow: a `starting` Stage for `stage_started`, a closed window for `undo_expired`. */
  function fixture(state: TaskState, type: EventType) {
    if (type === 'stage_started') return { task: task(state), stage: stage(state, { status: 'starting', started_at: null }) };
    if (type === 'undo_expired') return { task: task(state, { undo_expires_at: new Date(NOW.getTime() - 1).toISOString() }), stage: stage(state) };
    return { task: task(state), stage: stage(state) };
  }

  it.each(pairs)('%s + %s', (state, type) => {
    const f = fixture(state, type);
    const outcome = transition(f.task, f.stage, sample(type), ctx());
    const expected = EXPECTED[state][type];
    if (expected === undefined) {
      expect(outcome).toEqual({ ignored: 'invalid' });
    } else {
      expect(applied(outcome).next).toBe(expected);
    }
  });

  it.each(pairs)('bootstrap: %s + %s', (state, type) => {
    const f = fixture(state, type);
    const outcome = transition({ ...f.task, kind: 'bootstrap' }, f.stage, sample(type), ctx());
    const expected = BOOTSTRAP_EXPECTED[state][type];
    if (expected === undefined) {
      expect(outcome).toEqual({ ignored: 'invalid' });
    } else {
      expect(applied(outcome).next).toBe(expected);
    }
  });

  it('lists every pair exactly once', () => {
    expect(pairs).toHaveLength(TASK_STATES.length * EVENT_TYPES.length);
    expect(new Set(pairs.map(([s, e]) => `${s}+${e}`)).size).toBe(pairs.length);
  });
});

describe('stale Stage events', () => {
  it.each(STAGE_EVENT_TYPES)('%s with an old stage_id is ignored(stale) in every state', (type) => {
    for (const state of TASK_STATES) {
      expect(transition(task(state), stage(state), sample(type, 'stage-old'), ctx())).toEqual({ ignored: 'stale' });
    }
  });

  it('is stale when the current Stage row is no longer live', () => {
    for (const status of ['succeeded', 'failed', 'cancelled'] as const) {
      expect(transition(task('implementing'), stage('implementing', { status }), sample('implementer_done'), ctx())).toEqual({
        ignored: 'stale',
      });
    }
    expect(transition(task('implementing', { current_stage_id: null }), undefined, sample('implementer_done'), ctx())).toEqual({
      ignored: 'stale',
    });
  });

  it('stage_started moves a starting Stage to running; for a Stage already running it is invalid', () => {
    const outcome = applied(transition(task('implementing'), stage('implementing', { status: 'starting' }), sample('stage_started'), ctx()));
    expect(outcome.next).toBe('implementing');
    expect(outcome.stageUpdate).toEqual({ status: 'running', reason: null });
    expect(transition(task('implementing'), stage('implementing', { status: 'running' }), sample('stage_started'), ctx())).toEqual({ ignored: 'invalid' });
  });
});

describe('entering a Stage state', () => {
  it('queued + scheduler_start starts the implementer, counts one budget unit and sets current_stage_id', () => {
    const outcome = applied(transition(task('queued', { current_stage_id: null, budget_used: 0 }), undefined, sample('scheduler_start'), ctx()));
    expect(outcome.next).toBe('implementing');
    expect(outcome.patch.budget_used).toBe(1);
    expect(outcome.patch.current_stage_id).toBe('new-1');
    expect(outcome.startStage).toEqual({ id: 'new-1', role: 'implementer', attempt: 1 });
    // The contract projection is the first effect on entering implementing, ahead of the Stage (AD-21).
    expect(outcome.effects).toEqual([
      { kind: 'commit_contract', task_id: 'task-1' },
      { kind: 'start_stage', stage_id: 'new-1', task_id: 'task-1', role: 'implementer', attempt: 1 },
    ]);
    expect(outcome.derived).toEqual([]);
  });

  it('a bootstrap Task has no contract to commit; a retry of implementing commits nothing again', () => {
    const bootstrap = applied(transition(task('queued', { kind: 'bootstrap', current_stage_id: null }), undefined, sample('scheduler_start'), ctx()));
    expect(bootstrap.effects.map((e) => e.kind)).toEqual(['start_stage']);
    const retry = applied(transition(task('implementing'), stage('implementing'), sample('stage_failed'), ctx()));
    expect(retry.effects.map((e) => e.kind)).toEqual(['start_stage']);
    const correction = applied(transition(task('in_review', { current_stage_id: null }), undefined, sample('correction'), ctx()));
    expect(correction.effects.map((e) => e.kind)).toEqual(['commit_contract', 'start_stage']);
  });

  it('testing runs the test step instead of a claude Stage', () => {
    const outcome = applied(transition(task('implementing'), stage('implementing'), sample('implementer_done'), ctx()));
    expect(outcome.next).toBe('testing');
    expect(outcome.stageUpdate).toEqual({ status: 'succeeded', reason: null });
    expect(outcome.startStage).toEqual({ id: 'new-1', role: 'test', attempt: 1 });
    expect(outcome.effects).toEqual([{ kind: 'run_test_step', stage_id: 'new-1', task_id: 'task-1', attempt: 1 }]);
  });

  it.each(STAGE_STATES)('%s is entered with a Stage of its Role', (state) => {
    const from = Object.entries(EXPECTED).find(([source, row]) => source !== state && Object.values(row).includes(state) && row.cancel !== undefined);
    expect(from).toBeDefined();
    const [fromState, row] = from as [TaskState, Partial<Record<EventType, TaskState>>];
    const type = (Object.keys(row) as EventType[]).find((t) => row[t] === state) as EventType;
    const closed = type === 'undo_expired' ? { undo_expires_at: new Date(NOW.getTime() - 1).toISOString() } : {};
    const outcome = applied(transition(task(fromState, closed), stage(fromState), sample(type), ctx()));
    expect(outcome.startStage?.role).toBe(STAGE_ROLES[state]);
  });
});

describe('Iteration Budget (AD-3)', () => {
  const entries: Array<[TaskState, EventType]> = [
    ['queued', 'scheduler_start'],
    ['testing', 'test_failed'],
    ['validating', 'blocking_findings'],
    ['triage', 'rerun'],
    ['evidencing', 'evidence_missing'],
    ['integrating', 'rebase_or_revalidation_failed'],
    ['verifying', 'evidence_rejected'],
    ['in_review', 'correction'],
    ['paused', 'resume'],
    ['stuck', 'budget_raised'],
    ['implementing', 'amended'],
  ];

  it.each(entries)('%s + %s counts iff the cause is a counting cause', (state, type) => {
    const outcome = applied(transition(task(state, { budget_used: 2 }), stage(state), sample(type), ctx()));
    expect(outcome.next).toBe('implementing');
    if (COUNTING_CAUSES.has(type)) {
      expect(outcome.patch.budget_used).toBe(3);
    } else if (type === 'amended') {
      expect(outcome.patch.budget_used).toBe(0);
    } else {
      expect(outcome.patch.budget_used).toBeUndefined();
    }
    expect(outcome.startStage).toBeDefined();
  });

  it('the counting causes are exactly the AD-3 list: rejected Evidence (Owner decision 2026-11-27) and a raised budget (2026-12-28) cost a unit', () => {
    expect([...COUNTING_CAUSES].sort()).toEqual(
      ['blocking_findings', 'budget_raised', 'evidence_missing', 'evidence_rejected', 'rebase_or_revalidation_failed', 'rerun', 'scheduler_start', 'test_failed'],
    );
    const rejected = applied(transition(task('verifying', { budget_used: 2 }), stage('verifying'), sample('evidence_rejected'), ctx()));
    expect(rejected.patch.budget_used).toBe(3);
  });

  it('a counting entry with the budget used up derives budget_spent and starts no Stage', () => {
    const outcome = applied(transition(task('testing', { budget_used: 5, budget_limit: 5 }), stage('testing'), sample('test_failed'), ctx()));
    expect(outcome.next).toBe('implementing');
    expect(outcome.startStage).toBeUndefined();
    expect(outcome.effects).toEqual([]);
    expect(outcome.patch.budget_used).toBeUndefined();
    expect(outcome.derived).toEqual([{ type: 'budget_spent' }]);
  });

  it('budget_spent from implementing cancels a live Stage and starts Triage', () => {
    const outcome = applied(transition(task('implementing'), stage('implementing'), sample('budget_spent'), ctx()));
    expect(outcome.next).toBe('triage');
    expect(outcome.stageUpdate).toEqual({ status: 'cancelled', reason: 'budget_spent' });
    expect(outcome.effects.map((e) => e.kind)).toEqual(['cancel_stage', 'start_stage']);
  });

  it('budget_raised adds to the limit and re-enters implementing on the first of them, so +2 gives two runs; the Stuck card closes', () => {
    const outcome = applied(transition(task('stuck', { budget_used: 5, budget_limit: 5, stuck_reason: 'x' }), undefined, { type: 'budget_raised', amount: 2 }, ctx()));
    expect(outcome.next).toBe('implementing');
    expect(outcome.patch).toMatchObject({ budget_limit: 7, budget_used: 6, stuck_reason: null, current_stage_id: 'new-1' });
    expect(outcome.effects[0]).toEqual({ kind: 'notify', notice_kind: STUCK_CARD, task_id: 'task-1', payload: { closed: 'raised', amount: 2 } });
  });

  it('a Triage entered with budget_spent applies rerun and parked as reason_written with its reason (AD-3)', () => {
    const spent = ctx({ triageCause: () => 'budget_spent' });
    for (const type of ['rerun', 'parked'] as const) {
      const outcome = applied(transition(task('triage'), stage('triage'), { type, stage_id: CURRENT, reason: 'two laps did not fix AC2' }, spent));
      expect(outcome.next).toBe('stuck');
      expect(outcome.stageUpdate).toEqual({ status: 'succeeded', reason: null });
      expect(outcome.patch.stuck_reason).toBe('two laps did not fix AC2');
      expect(outcome.effects).toEqual([{ kind: 'notify', notice_kind: STUCK_CARD, task_id: 'task-1', payload: { reason: 'two laps did not fix AC2' } }]);
      expect(outcome.derived).toEqual([]);
    }
    expect(applied(transition(task('triage'), stage('triage'), { type: 'rerun', stage_id: CURRENT }, spent)).patch.stuck_reason).toBe(BUDGET_SPENT_REASON);
  });

  it('a Triage entered any other way applies rerun and parked as drawn', () => {
    for (const cause of ['nonblocking_findings', undefined]) {
      const other = ctx({ triageCause: () => cause });
      expect(applied(transition(task('triage'), stage('triage'), sample('rerun'), other)).next).toBe('implementing');
      expect(applied(transition(task('triage'), stage('triage'), sample('parked'), other)).next).toBe('evidencing');
    }
  });

  it('a Triage entered by implementer_blocked applies parked as reason_written; rerun stays drawn (AD-3, 2026-11-22)', () => {
    const blocked = ctx({ triageCause: () => 'implementer_blocked' });
    const parked = applied(transition(task('triage'), stage('triage'), { type: 'parked', stage_id: CURRENT, reason: 'needs the API key' }, blocked));
    expect(parked.next).toBe('stuck');
    expect(parked.patch.stuck_reason).toBe('needs the API key');
    expect(parked.effects).toEqual([{ kind: 'notify', notice_kind: STUCK_CARD, task_id: 'task-1', payload: { reason: 'needs the API key' } }]);
    expect(applied(transition(task('triage'), stage('triage'), sample('rerun'), blocked)).next).toBe('implementing');
  });

  it('budget_raised on a Task stuck by deps_unsatisfiable is ignored as invalid (AD-3, 2026-11-22)', () => {
    const stuck = task('stuck', { budget_used: 1, budget_limit: 5, stuck_reason: 'depends on cancelled #3' });
    expect(transition(stuck, undefined, { type: 'budget_raised', amount: 2 }, ctx({ stuckCause: () => 'deps_unsatisfiable' }))).toEqual({ ignored: 'invalid' });
    expect(applied(transition(stuck, undefined, { type: 'budget_raised', amount: 2 }, ctx({ stuckCause: () => 'reason_written' }))).next).toBe('implementing');
  });

  it('rerun on a spent budget re-enters Triage once through budget_spent; that Triage ends at stuck', () => {
    const rerun = applied(transition(task('triage', { budget_used: 2, budget_limit: 2 }), stage('triage'), sample('rerun'), ctx({ triageCause: () => 'nonblocking_findings' })));
    expect(rerun.next).toBe('implementing');
    expect(rerun.derived).toEqual([{ type: 'budget_spent' }]);
    const spentTriage = applied(transition(task('triage', { budget_used: 2, budget_limit: 2 }), stage('triage'), sample('rerun'), ctx({ triageCause: () => 'budget_spent' })));
    expect(spentTriage.next).toBe('stuck');
    expect(spentTriage.derived).toEqual([]);
  });
});

describe('Stage retries (AD-4)', () => {
  it('stage_failed on attempt 1 of 2 retries relaunches the same Stage as attempt 2, budget unchanged', () => {
    const outcome = applied(transition(task('implementing'), stage('implementing'), { type: 'stage_failed', stage_id: CURRENT, reason: 'timeout' }, ctx()));
    expect(outcome.next).toBe('implementing');
    expect(outcome.stageUpdate).toEqual({ status: 'failed', reason: 'timeout', detail: null });
    expect(outcome.startStage).toEqual({ id: 'new-1', role: 'implementer', attempt: 2 });
    expect(outcome.effects).toEqual([{ kind: 'start_stage', stage_id: 'new-1', task_id: 'task-1', role: 'implementer', attempt: 2 }]);
    expect(outcome.patch.budget_used).toBeUndefined();
  });

  it('draft_ready carrying a reply that came during the run derives draft_reply', () => {
    const outcome = applied(transition(task('draft'), stage('draft'), { type: 'draft_ready', stage_id: CURRENT, reply: 'and make it red' }, ctx()));
    expect(outcome.next).toBe('awaiting_approval');
    expect(outcome.derived).toEqual([{ type: 'draft_reply', text: 'and make it red' }]);
  });

  it('stage_failed on attempt 3 derives stage_retries_exhausted with a reason', () => {
    const outcome = applied(transition(task('validating'), stage('validating', { attempt: 3 }), { type: 'stage_failed', stage_id: CURRENT, reason: 'exit 1' }, ctx()));
    expect(outcome.next).toBe('validating');
    expect(outcome.startStage).toBeUndefined();
    expect(outcome.effects).toEqual([]);
    expect(outcome.derived).toEqual([{ type: 'stage_retries_exhausted', reason: 'validator Stage failed 3 times; last failure: exit 1' }]);
  });

  it('stage_failed stores its detail on the Stage update and quotes it in the exhausted reason (AD-4)', () => {
    const detail = 'no Role reviewer: no layer has roles/reviewer/';
    const retried = applied(transition(task('implementing'), stage('implementing'), { type: 'stage_failed', stage_id: CURRENT, reason: 'launch', detail }, ctx()));
    expect(retried.stageUpdate).toEqual({ status: 'failed', reason: 'launch', detail });
    expect(retried.startStage?.attempt).toBe(2);
    expect(retried.effects.some((effect) => effect.kind === 'notify')).toBe(false);
    const last = applied(transition(task('implementing'), stage('implementing', { attempt: 3 }), { type: 'stage_failed', stage_id: CURRENT, reason: 'launch', detail }, ctx()));
    expect(last.stageUpdate).toEqual({ status: 'failed', reason: 'launch', detail });
    expect(last.derived).toEqual([{ type: 'stage_retries_exhausted', reason: `implementer Stage failed 3 times; last failure: launch (${detail})` }]);
    const none = applied(transition(task('implementing'), stage('implementing', { attempt: 3 }), { type: 'stage_failed', stage_id: CURRENT, reason: 'timeout' }, ctx()));
    expect(none.stageUpdate).toEqual({ status: 'failed', reason: 'timeout', detail: null });
    expect(none.derived).toEqual([{ type: 'stage_retries_exhausted', reason: 'implementer Stage failed 3 times; last failure: timeout' }]);
  });

  it('stage_failed(restart) relaunches the same attempt in every Stage state, even the last one, and uses no budget (AD-18)', () => {
    for (const state of Object.keys(STAGE_ROLES) as TaskState[]) {
      const outcome = applied(transition(task(state), stage(state, { attempt: 3, retries: 2 }), { type: 'stage_failed', stage_id: CURRENT, reason: 'restart' }, ctx()));
      expect(outcome.next, state).toBe(state);
      expect(outcome.stageUpdate).toEqual({ status: 'failed', reason: 'restart', detail: null });
      expect(outcome.startStage).toMatchObject({ role: STAGE_ROLES[state], attempt: 3 });
      expect(outcome.derived).toEqual([]);
      expect(outcome.patch.budget_used).toBeUndefined();
    }
  });

  it('stage_retries_exhausted writes stuck_reason and cancels a still-live Stage', () => {
    const outcome = applied(transition(task('triage'), stage('triage'), { type: 'stage_retries_exhausted', reason: 'why' }, ctx()));
    expect(outcome.next).toBe('stuck');
    expect(outcome.patch.stuck_reason).toBe('why');
    expect(outcome.stageUpdate).toEqual({ status: 'cancelled', reason: 'stage_retries_exhausted' });
  });

  it('stage_retries_exhausted needs the current Stage live or just failed; a cancelled or succeeded one is invalid', () => {
    const justFailed = applied(transition(task('implementing'), stage('implementing', { status: 'failed', reason: 'crash' }), { type: 'stage_retries_exhausted', reason: 'r' }, ctx()));
    expect(justFailed.next).toBe('stuck');
    expect(justFailed.stageUpdate).toBeUndefined();
    for (const status of ['cancelled', 'succeeded'] as const) {
      expect(transition(task('implementing'), stage('implementing', { status }), { type: 'stage_retries_exhausted' }, ctx())).toEqual({ ignored: 'invalid' });
    }
    expect(transition(task('implementing', { current_stage_id: null }), undefined, { type: 'stage_retries_exhausted' }, ctx())).toEqual({ ignored: 'invalid' });
    expect(transition(task('implementing'), stage('implementing', { id: 'other' }), { type: 'stage_retries_exhausted' }, ctx())).toEqual({ ignored: 'invalid' });
  });

  it('a role without a config entry gets the default retries', () => {
    const retries = ctx({ retriesFor: (role) => (role === 'test' ? DEFAULT_STAGE_RETRIES : 0) });
    const outcome = applied(transition(task('testing'), stage('testing', { attempt: 2 }), { type: 'stage_failed', stage_id: CURRENT, reason: 'capability_busy' }, retries));
    expect(outcome.startStage?.attempt).toBe(3);
  });

  it('the resolved Role Config retries stored on the Stage win over the config default (AD-15)', () => {
    const failed = { type: 'stage_failed', stage_id: CURRENT, reason: 'exit' } as const;
    const none = applied(transition(task('implementing'), stage('implementing', { retries: 0 }), failed, ctx()));
    expect(none.startStage).toBeUndefined();
    expect(none.derived).toEqual([{ type: 'stage_retries_exhausted', reason: 'implementer Stage failed 1 times; last failure: exit' }]);
    const more = applied(transition(task('implementing'), stage('implementing', { attempt: 4, retries: 5 }), failed, ctx()));
    expect(more.startStage?.attempt).toBe(5);
    const unset = applied(transition(task('implementing'), stage('implementing', { retries: null }), failed, ctx({ retriesFor: () => 0 })));
    expect(unset.startStage).toBeUndefined();
  });

  it('stage_failed and Stage result events carry usage in their payload', () => {
    const usage = { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: null, cache_creation_input_tokens: null, cost_usd: 0.1, duration_ms: 5 };
    expect(applied(transition(task('implementing'), stage('implementing'), { type: 'implementer_done', stage_id: CURRENT, usage }, ctx())).next).toBe('testing');
    expect(applied(transition(task('implementing'), stage('implementing'), { type: 'stage_failed', stage_id: CURRENT, reason: 'timeout', usage: null }, ctx())).startStage?.attempt).toBe(2);
  });
});

describe('the Stuck card (CAP-13)', () => {
  it('every entry to stuck queues one loud stuck_card notice with the reason', () => {
    const exhausted = applied(transition(task('testing'), stage('testing', { status: 'failed' }), { type: 'stage_retries_exhausted', reason: 'push: rejected' }, ctx()));
    expect(exhausted.effects).toEqual([{ kind: 'notify', notice_kind: STUCK_CARD, task_id: 'task-1', payload: { reason: 'push: rejected' } }]);
    const deps = applied(transition(task('waiting_on_dependencies', { current_stage_id: null }), undefined, { type: 'deps_unsatisfiable', reason: '#2 was cancelled' }, ctx()));
    expect(deps.effects).toEqual([{ kind: 'notify', notice_kind: STUCK_CARD, task_id: 'task-1', payload: { reason: '#2 was cancelled' } }]);
    const written = applied(transition(task('triage'), stage('triage'), sample('reason_written'), ctx()));
    expect(written.effects).toEqual([{ kind: 'notify', notice_kind: STUCK_CARD, task_id: 'task-1', payload: { reason: 'cannot satisfy AC2' } }]);
  });

  it('pause then resume from stuck keeps the reason and re-sends the card with it', () => {
    const paused = applied(transition(task('stuck', { current_stage_id: null, stuck_reason: 'needs the Owner' }), undefined, sample('pause'), ctx()));
    expect(paused.next).toBe('paused');
    expect(paused.patch.stuck_reason).toBeUndefined();
    const resumed = applied(transition(task('paused', { current_stage_id: null, resume_state: 'stuck', stuck_reason: 'needs the Owner' }), undefined, sample('resume'), ctx()));
    expect(resumed.next).toBe('stuck');
    expect(resumed.effects).toEqual([{ kind: 'notify', notice_kind: STUCK_CARD, task_id: 'task-1', payload: { reason: 'needs the Owner' } }]);
  });

  it('every exit from stuck closes the card with its state line; leaving other states does not touch it', () => {
    const close = (closed: string) => [{ kind: 'notify', notice_kind: STUCK_CARD, task_id: 'task-1', payload: { closed } }];
    const stuck = task('stuck', { current_stage_id: null, stuck_reason: 'x' });
    expect(applied(transition(stuck, undefined, sample('cancel'), ctx())).effects).toEqual(close('cancelled'));
    expect(applied(transition(stuck, undefined, sample('pause'), ctx())).effects).toEqual(close('paused'));
    expect(applied(transition(stuck, undefined, sample('amended'), ctx())).effects.filter((e) => e.kind === 'notify')).toEqual(close('amended'));
    expect(applied(transition(task('queued', { current_stage_id: null }), undefined, sample('cancel'), ctx())).effects).toEqual([]);
  });

  it('ending a paused stuck visit by cancel or amended closes the card again; resume sends a new card', () => {
    const paused = task('paused', { current_stage_id: null, resume_state: 'stuck', stuck_reason: 'x' });
    expect(applied(transition(paused, undefined, sample('cancel'), ctx())).effects).toEqual([{ kind: 'notify', notice_kind: STUCK_CARD, task_id: 'task-1', payload: { closed: 'cancelled' } }]);
    expect(applied(transition(paused, undefined, sample('amended'), ctx())).effects.filter((e) => e.kind === 'notify')).toEqual([
      { kind: 'notify', notice_kind: STUCK_CARD, task_id: 'task-1', payload: { closed: 'amended' } },
    ]);
    expect(applied(transition(paused, undefined, sample('resume'), ctx())).effects).toEqual([{ kind: 'notify', notice_kind: STUCK_CARD, task_id: 'task-1', payload: { reason: 'x' } }]);
    const pausedElsewhere = task('paused', { current_stage_id: null, resume_state: 'implementing' });
    expect(applied(transition(pausedElsewhere, undefined, sample('cancel'), ctx())).effects).toEqual([]);
  });

  it('implementer_blocked ends the Implementer succeeded and starts Triage with no budget unit and no test', () => {
    const outcome = applied(transition(task('implementing'), stage('implementing'), sample('implementer_blocked'), ctx()));
    expect(outcome.next).toBe('triage');
    expect(outcome.stageUpdate).toEqual({ status: 'succeeded', reason: null });
    expect(outcome.patch.budget_used).toBeUndefined();
    expect(outcome.effects).toEqual([{ kind: 'start_stage', stage_id: 'new-1', task_id: 'task-1', role: 'triage', attempt: 1 }]);
  });
});

describe('amended (AD-3, spec 1-14c)', () => {
  it('from implementing cancels the Stage, commits the new contract and starts a fresh Implementer with budget 0', () => {
    const outcome = applied(transition(task('implementing'), stage('implementing'), sample('amended'), ctx()));
    expect(outcome.next).toBe('implementing');
    expect(outcome.patch.budget_used).toBe(0);
    expect(outcome.stageUpdate).toEqual({ status: 'cancelled', reason: 'amended' });
    expect(outcome.effects.map((e) => e.kind)).toEqual(['cancel_stage', 'commit_contract', 'start_stage']);
  });

  it('from in_review, or paused from it, closes the Review card with Amended; from elsewhere it does not', () => {
    const amendedCard = { kind: 'notify', notice_kind: REVIEW_CARD, task_id: 'task-1', payload: { mode: 'amended', round: 2 } };
    const review = applied(transition(task('in_review', { current_stage_id: null, review_round: 2 }), undefined, sample('amended'), ctx()));
    expect(review.effects).toEqual([{ kind: 'commit_contract', task_id: 'task-1' }, expect.objectContaining({ kind: 'start_stage' }), amendedCard]);
    const paused = applied(transition(task('paused', { current_stage_id: null, resume_state: 'in_review', review_round: 2 }), undefined, sample('amended'), ctx()));
    expect(paused.next).toBe('implementing');
    expect(paused.effects).toContainEqual(amendedCard);
    const validating = applied(transition(task('validating'), stage('validating'), sample('amended'), ctx()));
    expect(validating.effects.filter((e) => e.kind === 'notify')).toEqual([]);
  });

  it('a Task that has not started keeps its state, paused or not, with no effect (Owner decision 2026-12-09)', () => {
    for (const fixture of [task('queued', { current_stage_id: null }), task('waiting_on_dependencies', { current_stage_id: null }), task('paused', { current_stage_id: null, resume_state: 'queued' })]) {
      const outcome = applied(transition(fixture, undefined, sample('amended'), ctx()));
      expect(outcome).toEqual({ next: fixture.state, patch: {}, effects: [], derived: [] });
      expect(amendRestarts(fixture)).toBe(false);
    }
    expect(amendRestarts(task('stuck'))).toBe(true);
    expect(amendRestarts(task('paused', { resume_state: 'in_review' }))).toBe(true);
  });

  it('a Task stuck by deps_unsatisfiable, paused or not, keeps its state and its Stuck card (Owner decision 2026-12-11)', () => {
    const deps = ctx({ stuckCause: () => 'deps_unsatisfiable' });
    for (const fixture of [task('stuck', { current_stage_id: null }), task('paused', { current_stage_id: null, resume_state: 'stuck' })]) {
      expect(applied(transition(fixture, undefined, sample('amended'), deps))).toEqual({ next: fixture.state, patch: {}, effects: [], derived: [] });
      expect(amendRestarts(fixture, 'deps_unsatisfiable')).toBe(false);
    }
    // Any other stuck restarts from implementing with a fresh budget.
    const other = applied(transition(task('stuck', { current_stage_id: null }), undefined, sample('amended'), ctx({ stuckCause: () => 'reason_written' })));
    expect(other.next).toBe('implementing');
    expect(amendRestarts(task('stuck'), 'reason_written')).toBe(true);
  });

  it('is refused from Integration on, paused from integrating, and outside ACTIVE (Owner decision 2026-12-09)', () => {
    for (const state of ['integrating', 'accept_pending', 'merged', 'release_failed', 'draft', 'awaiting_approval', 'discard_pending', 'released', 'cancelled'] as const) {
      expect(amendRefused(task(state))).toBe(true);
      expect(transition(task(state), stage(state), sample('amended'), ctx())).toEqual({ ignored: 'invalid' });
    }
    const pausedIntegrating = task('paused', { current_stage_id: null, resume_state: 'integrating' });
    expect(amendRefused(pausedIntegrating)).toBe(true);
    expect(transition(pausedIntegrating, undefined, sample('amended'), ctx())).toEqual({ ignored: 'invalid' });
    expect(amendRefused(task('paused', { resume_state: 'in_review' }))).toBe(false);
  });
});

describe('pause and resume', () => {
  it('pause stores resume_state, cancels the Stage and queues cancel_stage', () => {
    const outcome = applied(transition(task('implementing'), stage('implementing'), sample('pause'), ctx()));
    expect(outcome.next).toBe('paused');
    expect(outcome.patch).toMatchObject({ resume_state: 'implementing', current_stage_id: null });
    expect(outcome.stageUpdate).toEqual({ status: 'cancelled', reason: 'pause' });
    expect(outcome.effects).toEqual([{ kind: 'cancel_stage', stage_id: CURRENT, task_id: 'task-1', reason: 'pause' }]);
  });

  it('resume returns to resume_state with a fresh Stage and the budget untouched', () => {
    const outcome = applied(transition(task('paused', { current_stage_id: null, resume_state: 'validating' }), undefined, sample('resume'), ctx()));
    expect(outcome.next).toBe('validating');
    expect(outcome.patch).toMatchObject({ resume_state: null, current_stage_id: 'new-1' });
    expect(outcome.startStage).toEqual({ id: 'new-1', role: 'validator', attempt: 1 });
    expect(outcome.patch.budget_used).toBeUndefined();
  });

  it('resume to a non-Stage state starts nothing', () => {
    const outcome = applied(transition(task('paused', { current_stage_id: null, resume_state: 'queued' }), undefined, sample('resume'), ctx()));
    expect(outcome.next).toBe('queued');
    expect(outcome.startStage).toBeUndefined();
    expect(outcome.effects).toEqual([]);
  });

  it('resume without a stored resume_state is invalid', () => {
    expect(transition(task('paused', { resume_state: null }), undefined, sample('resume'), ctx())).toEqual({ ignored: 'invalid' });
  });
});

describe('undo windows (AD-3)', () => {
  it('accepted opens a 10 s window with no Integration effect', () => {
    const outcome = applied(transition(task('in_review', { current_stage_id: null }), undefined, sample('accepted'), ctx()));
    expect(outcome.next).toBe('accept_pending');
    expect(outcome.patch.undo_expires_at).toBe('2026-11-08T12:00:10.000Z');
    // Only the card edit: `✅ Accepted · integrating` with `[Undo]` (spec 1-11).
    expect(outcome.effects).toEqual([{ kind: 'notify', notice_kind: REVIEW_CARD, task_id: 'task-1', payload: { mode: 'accepted', round: 0 } }]);
  });

  it('discarded opens a 60 s window', () => {
    const outcome = applied(transition(task('awaiting_approval', { current_stage_id: null }), undefined, sample('discarded'), ctx()));
    expect(outcome.patch.undo_expires_at).toBe('2026-11-08T12:01:00.000Z');
  });

  it('undone before expiry returns to in_review in the same round; after expiry it is invalid', () => {
    const before = applied(transition(task('accept_pending', { current_stage_id: null, review_round: 2 }), undefined, sample('undone'), ctx()));
    expect(before.next).toBe('in_review');
    expect(before.patch).toMatchObject({ undo_expires_at: null });
    expect(before.patch.review_round).toBeUndefined();

    const expired = task('accept_pending', { current_stage_id: null, undo_expires_at: new Date(NOW.getTime() - 1).toISOString() });
    expect(transition(expired, undefined, sample('undone'), ctx())).toEqual({ ignored: 'invalid' });
    expect(applied(transition(expired, undefined, sample('undo_expired'), ctx())).next).toBe('integrating');
  });

  it('undo_expired while the window is still open, or with no window, is invalid', () => {
    expect(transition(task('accept_pending', { current_stage_id: null }), undefined, sample('undo_expired'), ctx())).toEqual({ ignored: 'invalid' });
    expect(transition(task('discard_pending', { current_stage_id: null }), undefined, sample('undo_expired'), ctx())).toEqual({ ignored: 'invalid' });
    expect(transition(task('accept_pending', { current_stage_id: null, undo_expires_at: null }), undefined, sample('undo_expired'), ctx())).toEqual({ ignored: 'invalid' });
  });

  it('undo_expired integrates a feature Task and releases a bootstrap Task', () => {
    const closed = new Date(NOW.getTime() - 1).toISOString();
    const feature = applied(transition(task('accept_pending', { current_stage_id: null, undo_expires_at: closed }), undefined, sample('undo_expired'), ctx()));
    const settled = { kind: 'notify', notice_kind: REVIEW_CARD, task_id: 'task-1', payload: { mode: 'settled', round: 0 } };
    expect(feature.next).toBe('integrating');
    // Integration is a Stage of the Validator's Role; its effect rebases and tests before launching it (AD-13).
    expect(feature.startStage).toEqual({ id: 'new-1', role: 'validator', attempt: 1 });
    expect(feature.effects).toEqual([settled, { kind: 'integrate', stage_id: 'new-1', task_id: 'task-1', attempt: 1 }]);

    const bootstrap = applied(transition(task('accept_pending', { current_stage_id: null, kind: 'bootstrap', undo_expires_at: closed }), undefined, sample('undo_expired'), ctx()));
    expect(bootstrap.next).toBe('released');
    // Never integrated (AD-13): the card settles to `✅ Project active`, the Branch goes and the Project is accepted.
    expect(bootstrap.effects).toEqual([settled, { kind: 'delete_branch', task_id: 'task-1' }]);
    expect(bootstrap.projectPatch).toEqual({ bootstrap_accepted_at: NOW.toISOString() });
    expect(feature.projectPatch).toBeUndefined();
  });
});

describe('bootstrap onboarding (AD-13, CAP-3)', () => {
  const boot = (state: TaskState, overrides: Partial<Task> = {}) => task(state, { kind: 'bootstrap', task_no: 1, ...overrides });
  const blocked = (payload: Record<string, unknown>) => ({ kind: 'notify', notice_kind: ONBOARDING_BLOCKED_NOTICE, task_id: 'task-1', payload });

  it('a first test_failed cancels with onboarding_blocked: no budget unit, no Implementer, the Branch kept, the loud notice', () => {
    const outcome = applied(transition(boot('testing', { budget_used: 1 }), stage('testing'), sample('test_failed'), ctx()));
    expect(outcome.next).toBe('cancelled');
    expect(outcome.stageUpdate).toEqual({ status: 'succeeded', reason: null });
    expect(outcome.patch).toMatchObject({ cancel_reason: 'onboarding_blocked', current_stage_id: null });
    expect(outcome.patch.budget_used).toBeUndefined();
    expect(outcome.startStage).toBeUndefined();
    expect(outcome.effects).toEqual([blocked({ step: 'test' })]);
  });

  it('evidence_missing names the evidence step of the reporting Stage, with the Stage failure for when it never ran', () => {
    const outcome = applied(transition(boot('evidencing'), stage('evidencing'), { type: 'evidence_missing', stage_id: CURRENT, reason: 'no Evidence for AC2' }, ctx()));
    expect(outcome.next).toBe('cancelled');
    expect(outcome.patch.cancel_reason).toBe('onboarding_blocked');
    expect(outcome.effects).toEqual([blocked({ step: 'evidence', stage_id: CURRENT, role: 'evidence-producer', reason: 'no Evidence for AC2' })]);
  });

  it('stage_retries_exhausted after the last stage_failed carries that failure; a feature still goes to stuck', () => {
    const failed = stage('implementing', { status: 'failed', attempt: 3, reason: 'launch', detail: 'no Role reviewer' });
    const outcome = applied(transition(boot('implementing'), failed, { type: 'stage_retries_exhausted', reason: 'implementer Stage failed 3 times; last failure: launch (no Role reviewer)' }, ctx()));
    expect(outcome.next).toBe('cancelled');
    expect(outcome.patch).toMatchObject({ cancel_reason: 'onboarding_blocked', stuck_reason: null });
    expect(outcome.effects).toEqual([blocked({ role: 'implementer', reason: 'launch', detail: 'no Role reviewer' })]);

    const derived = applied(transition(boot('implementing'), stage('implementing', { attempt: 3 }), sample('stage_failed'), ctx()));
    expect(derived.derived).toEqual([{ type: 'stage_retries_exhausted', reason: 'implementer Stage failed 3 times; last failure: timeout' }]);
    expect(applied(transition(task('implementing'), failed, { type: 'stage_retries_exhausted' }, ctx())).next).toBe('stuck');
  });

  it('a bootstrap reaching Triage still ends at the Stuck card; blocking findings and rejected Evidence loop as for features', () => {
    expect(applied(transition(boot('triage'), stage('triage'), { type: 'reason_written', stage_id: CURRENT, reason: 'needs a model' }, ctx())).next).toBe('stuck');
    expect(applied(transition(boot('validating'), stage('validating'), sample('blocking_findings'), ctx())).next).toBe('implementing');
    expect(applied(transition(boot('verifying'), stage('verifying'), sample('evidence_rejected'), ctx())).next).toBe('implementing');
  });

  it('a feature Task keeps its arrows: test_failed and evidence_missing re-enter implementing with a unit', () => {
    expect(applied(transition(task('testing'), stage('testing'), sample('test_failed'), ctx())).patch).toMatchObject({ budget_used: 2 });
    expect(applied(transition(task('evidencing'), stage('evidencing'), sample('evidence_missing'), ctx())).next).toBe('implementing');
  });
});

describe('other columns', () => {
  it('review_round increments once per Review delivered: only on entry to in_review from verifying (AD-16)', () => {
    const verified = applied(transition(task('verifying', { review_round: 1 }), stage('verifying'), sample('evidence_verified'), ctx()));
    expect(verified.patch.review_round).toBe(2);
    expect(verified.effects).toEqual([
      { kind: 'retire_card', task_id: 'task-1', round: 1 },
      { kind: 'notify', notice_kind: REVIEW, task_id: 'task-1', payload: { round: 2 } },
    ]);
    const correction = applied(transition(task('in_review', { current_stage_id: null, review_round: 2 }), undefined, sample('correction'), ctx()));
    expect(correction.patch.review_round).toBeUndefined();
  });

  it('resume into in_review keeps the round and restores the Review keyboard (AD-16, AD-10)', () => {
    const paused = task('paused', { current_stage_id: null, resume_state: 'in_review', review_round: 2 });
    const resumed = applied(transition(paused, undefined, sample('resume'), ctx()));
    expect(resumed.next).toBe('in_review');
    expect(resumed.patch.review_round).toBeUndefined();
    expect(resumed.effects).toEqual([{ kind: 'notify', notice_kind: REVIEW_CARD, task_id: 'task-1', payload: { mode: 'restore', round: 2 } }]);
  });

  it('pause from in_review shows ⏸ Paused by you on the Review card; a pause marked by: project does the same (spec 1-14)', () => {
    const review = task('in_review', { current_stage_id: null, review_round: 2 });
    const paused = { kind: 'notify', notice_kind: REVIEW_CARD, task_id: 'task-1', payload: { mode: 'paused', round: 2 } };
    expect(applied(transition(review, undefined, sample('pause'), ctx())).effects).toEqual([paused]);
    expect(applied(transition(review, undefined, { type: 'pause', by: 'project' }, ctx())).effects).toEqual([paused]);
    expect(applied(transition(task('implementing'), stage('implementing'), sample('pause'), ctx())).effects.some((e) => e.kind === 'notify')).toBe(false);
  });

  it('cancel from in_review, or from paused out of in_review, edits the Review card to Cancelled · branch kept (EXPERIENCE State Patterns)', () => {
    const cancelled = { kind: 'notify', notice_kind: REVIEW_CARD, task_id: 'task-1', payload: { mode: 'cancelled', round: 2 } };
    expect(applied(transition(task('in_review', { current_stage_id: null, review_round: 2 }), undefined, sample('cancel'), ctx())).effects).toEqual([cancelled]);
    const pausedReview = task('paused', { current_stage_id: null, resume_state: 'in_review', review_round: 2 });
    expect(applied(transition(pausedReview, undefined, sample('cancel'), ctx())).effects).toEqual([cancelled]);
    const pausedElsewhere = task('paused', { current_stage_id: null, resume_state: 'queued', review_round: 2 });
    expect(applied(transition(pausedElsewhere, undefined, sample('cancel'), ctx())).effects).toEqual([]);
  });

  it.each(['accept_pending'] as const)('cancel from %s (or paused from it) strips the Review card too', (state) => {
    const cancelled = { kind: 'notify', notice_kind: REVIEW_CARD, task_id: 'task-1', payload: { mode: 'cancelled', round: 2 } };
    const direct = applied(transition(task(state, { current_stage_id: null, review_round: 2 }), undefined, sample('cancel'), ctx()));
    expect(direct.effects.filter((e) => e.kind === 'notify')).toEqual([cancelled]);
    const paused = applied(transition(task('paused', { current_stage_id: null, resume_state: state, review_round: 2 }), undefined, sample('cancel'), ctx()));
    expect(paused.effects).toEqual([cancelled]);
  });

  it('the first Review retires no card and sends the Review group; undone back to in_review restores the card, retiring none (AD-10)', () => {
    const first = applied(transition(task('verifying', { review_round: 0 }), stage('verifying'), sample('evidence_verified'), ctx()));
    expect(first.patch.review_round).toBe(1);
    expect(first.effects).toEqual([{ kind: 'notify', notice_kind: REVIEW, task_id: 'task-1', payload: { round: 1 } }]);
    const undone = applied(transition(task('accept_pending', { current_stage_id: null, review_round: 2 }), undefined, sample('undone'), ctx()));
    expect(undone.effects).toEqual([{ kind: 'notify', notice_kind: REVIEW_CARD, task_id: 'task-1', payload: { mode: 'restore', round: 2 } }]);
  });

  it('a correction carries its note, retires the round card and starts the Implementer with no budget unit (AD-3, AD-10, retro R3)', () => {
    const outcome = applied(transition(task('in_review', { current_stage_id: null, review_round: 1, budget_used: 3 }), undefined, sample('correction'), ctx()));
    expect(outcome.next).toBe('implementing');
    expect(outcome.patch.budget_used).toBeUndefined();
    expect(outcome.effects.map((effect) => effect.kind)).toEqual(['retire_card', 'commit_contract', 'start_stage']);
    expect(outcome.effects[0]).toEqual({ kind: 'retire_card', task_id: 'task-1', round: 1 });
  });

  it('approved assigns the per-Project Task number once', () => {
    const first = applied(transition(task('awaiting_approval', { current_stage_id: null, task_no: null }), undefined, sample('approved'), ctx()));
    expect(first.patch.task_no).toBe(7);
    const again = applied(transition(task('awaiting_approval', { current_stage_id: null, task_no: 4 }), undefined, sample('approved'), ctx()));
    expect(again.patch.task_no).toBe(4);
  });

  it('merged ends the integrating Stage and schedules run_release; retry_release edits the notice and schedules it again', () => {
    const merged = applied(transition(task('integrating'), stage('integrating'), sample('merged'), ctx()));
    expect(merged.stageUpdate).toEqual({ status: 'succeeded', reason: null });
    expect(merged.effects).toEqual([{ kind: 'run_release', task_id: 'task-1' }]);
    expect(applied(transition(task('release_failed', { current_stage_id: null }), undefined, sample('retry_release'), ctx())).effects).toEqual([
      { kind: 'notify', notice_kind: RELEASE_FAILED, task_id: 'task-1', payload: { mode: 'retrying' } },
      { kind: 'run_release', task_id: 'task-1' },
    ]);
  });

  it('a failed integrating attempt (main_moved) re-runs the whole integration with no budget unit (AD-13)', () => {
    const retry = applied(transition(task('integrating', { budget_used: 2 }), stage('integrating'), { type: 'stage_failed', stage_id: CURRENT, reason: 'main_moved' }, ctx()));
    expect(retry.next).toBe('integrating');
    expect(retry.patch.budget_used).toBeUndefined();
    expect(retry.stageUpdate).toMatchObject({ status: 'failed', reason: 'main_moved' });
    expect(retry.effects).toEqual([{ kind: 'integrate', stage_id: 'new-1', task_id: 'task-1', attempt: 2 }]);
    const exhausted = applied(transition(task('integrating'), stage('integrating', { attempt: 3 }), { type: 'stage_failed', stage_id: CURRENT, reason: 'main_moved' }, ctx()));
    expect(exhausted.derived).toEqual([{ type: 'stage_retries_exhausted', reason: 'validator Stage failed 3 times; last failure: main_moved' }]);
  });

  it('rebase_or_revalidation_failed ends the integrating Stage and re-enters implementing with one budget unit', () => {
    const outcome = applied(transition(task('integrating', { budget_used: 2 }), stage('integrating', { status: 'starting' }), sample('rebase_or_revalidation_failed'), ctx()));
    expect(outcome.next).toBe('implementing');
    expect(outcome.stageUpdate).toEqual({ status: 'succeeded', reason: null });
    expect(outcome.patch.budget_used).toBe(3);
    expect(outcome.effects.map((effect) => effect.kind)).toEqual(['commit_contract', 'start_stage']);
  });

  it('released from merged edits the Review card, replies silently and removes the worktree (EXPERIENCE Review card)', () => {
    const base = task('merged', { current_stage_id: null, review_round: 2 });
    const card = (mode: string, extra: Record<string, unknown> = {}) => ({ kind: 'notify', notice_kind: REVIEW_CARD, task_id: 'task-1', payload: { mode, round: 2, ...extra } });
    const remove = { kind: 'remove_worktree', task_id: 'task-1' };
    expect(applied(transition(base, undefined, { type: 'release_done', label: '0.4.2' }, ctx())).effects).toEqual([
      card('released', { label: '0.4.2' }),
      { kind: 'notify', notice_kind: RELEASED, task_id: 'task-1', payload: { label: '0.4.2' } },
      remove,
    ]);
    expect(applied(transition(base, undefined, { type: 'release_done' }, ctx())).effects).toEqual([
      card('released'),
      { kind: 'notify', notice_kind: RELEASED, task_id: 'task-1', payload: {} },
      remove,
    ]);
    expect(applied(transition(base, undefined, sample('no_release_step'), ctx())).effects).toEqual([
      card('merged'),
      { kind: 'notify', notice_kind: RELEASED, task_id: 'task-1', payload: { no_release_step: true } },
      remove,
    ]);
    const failed = applied(transition(base, undefined, sample('release_failed'), ctx()));
    expect(failed.next).toBe('release_failed');
    expect(failed.effects).toEqual([card('release_failed'), { kind: 'notify', notice_kind: RELEASE_FAILED, task_id: 'task-1', payload: { reason: 'exit 2: upload refused' } }]);
    const left = applied(transition(task('release_failed', { current_stage_id: null, review_round: 2 }), undefined, sample('leave_it'), ctx()));
    expect(left.next).toBe('released');
    expect(left.effects).toEqual([card('left'), { kind: 'notify', notice_kind: RELEASE_FAILED, task_id: 'task-1', payload: { mode: 'left' } }, remove]);
  });

  it('deps_unsatisfiable and reason_written write stuck_reason; leaving stuck clears it', () => {
    expect(applied(transition(task('waiting_on_dependencies', { current_stage_id: null }), undefined, { type: 'deps_unsatisfiable', reason: 'dep cancelled' }, ctx())).patch.stuck_reason).toBe('dep cancelled');
    const written = applied(transition(task('triage'), stage('triage'), { type: 'reason_written', stage_id: CURRENT, reason: 'needs design' }, ctx()));
    expect(written.patch.stuck_reason).toBe('needs design');
    expect(written.stageUpdate).toEqual({ status: 'succeeded', reason: null });
    expect(applied(transition(task('stuck', { current_stage_id: null, stuck_reason: 'x' }), undefined, sample('cancel'), ctx())).patch.stuck_reason).toBeNull();
  });

  it.each(UNCANCELLABLE_STATES)('cancel from %s, or from paused out of it, is ignored(invalid): the code may be on main', (state) => {
    expect(transition(task(state, { current_stage_id: null, review_round: 2 }), undefined, sample('cancel'), ctx())).toEqual({ ignored: 'invalid' });
    const paused = task('paused', { current_stage_id: null, resume_state: state, review_round: 2 });
    expect(cancelRefused(paused)).toBe(true);
    expect(transition(paused, undefined, sample('cancel'), ctx())).toEqual({ ignored: 'invalid' });
  });

  it('cancelRefused holds only from Integration on, directly or paused from there', () => {
    expect(cancelRefused(task('implementing'))).toBe(false);
    expect(cancelRefused(task('paused', { resume_state: 'in_review' }))).toBe(false);
    expect(cancelRefused(task('paused', { resume_state: 'integrating' }))).toBe(true);
    expect(cancelRefused(task('merged'))).toBe(true);
  });

  it('cancel keeps a non-live Stage row untouched', () => {
    const outcome = applied(transition(task('implementing'), stage('implementing', { status: 'failed' }), sample('cancel'), ctx()));
    expect(outcome.stageUpdate).toBeUndefined();
    expect(outcome.effects).toEqual([]);
  });
});

describe('drafts (AD-3, AD-9, CAP-8, CAP-9)', () => {
  const draft = (overrides: Partial<Task> = {}) => task('draft', { task_no: null, ...overrides });

  it('draft_ready from the Intake Stage ends that Stage succeeded and queues the Draft card', () => {
    const outcome = applied(transition(draft(), stage('draft'), sample('draft_ready', CURRENT), ctx()));
    expect(outcome.next).toBe('awaiting_approval');
    expect(outcome.stageUpdate).toEqual({ status: 'succeeded', reason: null });
    expect(outcome.effects).toEqual([{ kind: 'notify', notice_kind: DRAFT_CARD, task_id: 'task-1' }]);
    expect(outcome.patch.current_stage_id).toBeNull();
  });

  it('the first draft_ready numbers the Task; a revision keeps its number (AD-16, spec 1-14b)', () => {
    const first = applied(transition(draft(), stage('draft'), sample('draft_ready', CURRENT), ctx({ nextTaskNo: () => 12 })));
    expect(first.patch.task_no).toBe(12);
    const revision = applied(transition(draft({ task_no: 12 }), stage('draft'), sample('draft_ready', CURRENT), ctx({ nextTaskNo: () => 13 })));
    expect(revision.patch.task_no).toBe(12);
    const fromFile = applied(transition(draft({ current_stage_id: null }), undefined, sample('draft_ready'), ctx({ nextTaskNo: () => 4 })));
    expect(fromFile.patch.task_no).toBe(4);
  });

  it('a first run that fails or is not actionable is cancelled with no number', () => {
    const failed = applied(transition(draft(), stage('draft', { status: 'failed', attempt: 3 }), { type: 'stage_retries_exhausted', reason: 'x' }, ctx()));
    expect(failed.patch.task_no).toBeUndefined();
    const notActionable = applied(transition(draft(), stage('draft'), sample('cancel', CURRENT), ctx()));
    expect(notActionable.patch.task_no).toBeUndefined();
  });

  it('draft_ready with no Stage (a complete contract file) starts nothing; one naming an old Stage is stale', () => {
    const outcome = applied(transition(draft({ current_stage_id: null }), undefined, sample('draft_ready'), ctx()));
    expect(outcome.next).toBe('awaiting_approval');
    expect(outcome.stageUpdate).toBeUndefined();
    expect(transition(draft(), stage('draft'), sample('draft_ready', 'stage-old'), ctx())).toEqual({ ignored: 'stale' });
  });

  it('draft_reply reruns Intake: a new intake Stage, attempt 1, no budget unit', () => {
    const outcome = applied(transition(task('awaiting_approval', { current_stage_id: null, budget_used: 0 }), undefined, sample('draft_reply'), ctx()));
    expect(outcome.next).toBe('draft');
    expect(outcome.startStage).toEqual({ id: 'new-1', role: 'intake', attempt: 1 });
    expect(outcome.effects).toEqual([{ kind: 'start_stage', stage_id: 'new-1', task_id: 'task-1', role: 'intake', attempt: 1 }]);
    expect(outcome.patch.budget_used).toBeUndefined();
  });

  it('not_actionable is a cancel naming the Intake Stage: cancelled, the Stage succeeded, nothing sent', () => {
    const outcome = applied(transition(draft(), stage('draft'), sample('cancel', CURRENT), ctx()));
    expect(outcome.next).toBe('cancelled');
    expect(outcome.stageUpdate).toEqual({ status: 'succeeded', reason: null });
    expect(outcome.effects).toEqual([]);
  });

  it('stage_retries_exhausted in draft cancels a first run with the intake-failed notice, never stuck', () => {
    const outcome = applied(transition(draft(), stage('draft', { status: 'failed', attempt: 3 }), { type: 'stage_retries_exhausted', reason: 'intake failed 3 times' }, ctx()));
    expect(outcome.next).toBe('cancelled');
    expect(outcome.patch.stuck_reason).toBeNull();
    expect(outcome.effects).toEqual([{ kind: 'notify', notice_kind: INTAKE_FAILED, task_id: 'task-1', payload: { reason: 'intake failed 3 times' } }]);
  });

  it('stage_retries_exhausted in draft returns a revision to awaiting_approval with the notice and no card edit', () => {
    const outcome = applied(
      transition(draft(), stage('draft', { status: 'failed', attempt: 3 }), { type: 'stage_retries_exhausted', reason: 'intake failed 3 times' }, ctx({ hasContract: () => true })),
    );
    expect(outcome.next).toBe('awaiting_approval');
    expect(outcome.patch).toMatchObject({ current_stage_id: null, stuck_reason: null });
    expect(outcome.effects).toEqual([{ kind: 'notify', notice_kind: INTAKE_FAILED, task_id: 'task-1', payload: { reason: 'intake failed 3 times' } }]);
  });

  it('approved keeps the draft number, pins config_sha, and queues prepare_branch and the card edit', () => {
    const outcome = applied(transition(task('awaiting_approval', { current_stage_id: null }), undefined, sample('approved'), ctx()));
    expect(outcome.next).toBe('queued');
    expect(outcome.patch).toMatchObject({ task_no: 3, config_sha: 'abc123' });
    // The fallback for a draft numbered by neither draft_ready nor migration 0014.
    const unnumbered = applied(transition(task('awaiting_approval', { current_stage_id: null, task_no: null }), undefined, sample('approved'), ctx()));
    expect(unnumbered.patch.task_no).toBe(7);
    expect(outcome.effects).toEqual([
      { kind: 'prepare_branch', task_id: 'task-1' },
      { kind: 'notify', notice_kind: DRAFT_CARD, task_id: 'task-1' },
    ]);
  });

  it('approved is refused while the context names a reason, even from a stale button', () => {
    const refusing = ctx({ approvalRefusal: () => 'answer Q1 first' });
    expect(transition(task('awaiting_approval', { current_stage_id: null }), undefined, sample('approved'), refusing)).toEqual({ ignored: 'invalid' });
  });

  it('discarded, undone and undo_expired each re-render the card; expiry closes it as Discarded', () => {
    const discarded = applied(transition(task('awaiting_approval', { current_stage_id: null }), undefined, sample('discarded'), ctx()));
    expect(discarded.effects).toEqual([{ kind: 'notify', notice_kind: DRAFT_CARD, task_id: 'task-1' }]);
    const undone = applied(transition(task('discard_pending', { current_stage_id: null }), undefined, sample('undone'), ctx()));
    expect(undone.next).toBe('awaiting_approval');
    expect(undone.effects).toEqual([{ kind: 'notify', notice_kind: DRAFT_CARD, task_id: 'task-1' }]);
    const closedWindow = task('discard_pending', { current_stage_id: null, undo_expires_at: new Date(NOW.getTime() - 1).toISOString() });
    const expired = applied(transition(closedWindow, undefined, sample('undo_expired'), ctx()));
    expect(expired.next).toBe('cancelled');
    expect(expired.effects).toEqual([{ kind: 'notify', notice_kind: DRAFT_CARD, task_id: 'task-1', payload: { closed: 'discarded' } }]);
  });
});
