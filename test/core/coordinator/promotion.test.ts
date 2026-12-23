import { afterEach, describe, expect, it, vi } from 'vitest';
import { Coordinator, PARKED_FINDING, type CoordinatorPolicy } from '../../../src/core/coordinator/coordinator.ts';
import { writeDraft } from '../../../src/core/coordinator/drafts.ts';
import { DRAFT_CARD, INTAKE_FAILED, REVIEW_CARD } from '../../../src/core/coordinator/transitions.ts';
import { ulid } from '../../../src/core/domain/ids.ts';
import type { Task } from '../../../src/core/domain/task.ts';
import { fakeClock } from '../../helpers/clock.ts';
import { openTestStore, type TestStore } from '../../helpers/store.ts';

const POLICY: CoordinatorPolicy = {
  limits: { iteration_budget: 5, undo_accept_ms: 10_000, undo_discard_ms: 60_000 },
  roles: { intake: { retries: 0 } },
};
const TAP = { chat_id: -100, message_id: 77 };

let open: TestStore[] = [];
afterEach(() => {
  for (const s of open) s.close();
  open = [];
});

/** A Project with #12 in Review (round 1) and two open findings P1, P2 parked by its Triage. */
async function setup() {
  const ts = openTestStore();
  open.push(ts);
  const clock = fakeClock();
  const coordinator = new Coordinator({ store: ts.store, clock, policy: () => POLICY });
  const project = await coordinator.createProject('training');
  const now = clock.now().toISOString();
  const source: Task = {
    id: ulid(),
    project_id: project.id,
    kind: 'feature',
    task_no: 12,
    state: 'in_review',
    current_stage_id: null,
    budget_used: 1,
    budget_limit: 5,
    review_round: 1,
    resume_state: null,
    stuck_reason: null,
    waiting_reason: null,
    undo_expires_at: null,
    config_sha: null,
    title: 'Rest timer',
    created_at: now,
    updated_at: now,
  };
  ts.store.insertTask(source);
  const triage = ulid();
  ts.store.insertStage({ id: triage, task_id: source.id, role: 'triage', attempt: 1, status: 'succeeded', reason: null, created_at: now, started_at: now, ended_at: now });
  const [p1, p2] = ts.store.insertParkedFindings(source.id, triage, [{ criterion_id: 'AC1', note: 'timer text overlaps' }, { criterion_id: 'AC2', note: 'label is vague' }], now);
  return { ...ts, clock, coordinator, project, source, p1: p1!, p2: p2! };
}

type Setup = Awaited<ReturnType<typeof setup>>;

function notices(c: Setup, taskId: string): Array<[string, Record<string, unknown> | undefined]> {
  return c.store
    .effectsOfTask(taskId)
    .filter((row) => row.effect.kind === 'notify')
    .map((row) => {
      const effect = row.effect as { notice_kind: string; payload?: Record<string, unknown> };
      return [effect.notice_kind, effect.payload];
    });
}

async function promote(c: Setup): Promise<Task> {
  const result = await c.coordinator.promoteFinding(c.p1.id, TAP, 'abc123');
  if (!result.ok || result.draft === undefined) throw new Error('promotion refused');
  return result.draft;
}

describe('Parking Lot promotion (CAP-33, spec 1-17)', () => {
  it('promoteFinding: open → promoted and a scratch draft with its Intake Stage, linked to the finding; the source Task is untouched', async () => {
    const c = await setup();
    const eventsBefore = c.store.stageEventsOfTask(c.source.id).length;
    const draft = await promote(c);
    expect(c.store.parkedFinding(c.p1.id)?.status).toBe('promoted');
    expect(c.store.getTask(draft.id)).toMatchObject({ state: 'draft', task_no: null, source_finding_id: c.p1.id, config_sha: 'abc123', project_id: c.project.id });
    const created = c.store.stageEventsOfTask(draft.id)[0]!;
    expect(JSON.parse(created.payload)).toEqual({ type: 'new_draft', source: { finding: c.p1.id, tap: TAP } });
    expect(c.store.getStage(c.store.getTask(draft.id)!.current_stage_id!)).toMatchObject({ role: 'intake', status: 'starting' });
    expect(c.store.effectsOfTask(draft.id).map((row) => row.kind)).toEqual(['start_stage', 'notify', 'notify']);
    expect(notices(c, draft.id)).toEqual([
      [PARKED_FINDING, { finding_id: c.p1.id, chat_id: TAP.chat_id, message_id: TAP.message_id }],
      [REVIEW_CARD, { mode: 'parked', round: 1 }],
    ]);
    // The notify names the source Task, whose card and messages it edits; the source Task has no new event.
    expect(c.store.effectsOfTask(draft.id).filter((row) => row.kind === 'notify').map((row) => (row.effect as { task_id: string }).task_id)).toEqual([c.source.id, c.source.id]);
    expect(c.store.getTask(c.source.id)).toMatchObject({ state: 'in_review', review_round: 1 });
    expect(c.store.stageEventsOfTask(c.source.id)).toHaveLength(eventsBefore);
  });

  it('status guards: a finding not open refuses promote and dismiss and changes nothing', async () => {
    const c = await setup();
    await promote(c);
    const tasks = c.store.tasksInStates(['draft']).length;
    expect(await c.coordinator.promoteFinding(c.p1.id, TAP, null)).toEqual({ ok: false, status: 'promoted' });
    expect(await c.coordinator.dismissFinding(c.p1.id, TAP)).toEqual({ ok: false, status: 'promoted' });
    expect(c.store.tasksInStates(['draft'])).toHaveLength(tasks);
    expect(await c.coordinator.dismissFinding(c.p2.id, TAP)).toEqual({ ok: true });
    expect(c.store.parkedFinding(c.p2.id)?.status).toBe('dismissed');
    expect(await c.coordinator.promoteFinding(c.p2.id, TAP, null)).toEqual({ ok: false, status: 'dismissed' });
    expect(await c.coordinator.dismissFinding(c.p2.id, TAP)).toEqual({ ok: false, status: 'dismissed' });
    expect(await c.coordinator.dismissFinding('missing', TAP)).toEqual({ ok: false, status: undefined });
    expect(c.store.parkedFinding(c.p2.id)?.status).toBe('dismissed');
  });

  it('dismissFinding: open → dismissed, the row kept; the tapped message and the card in Review are redrawn', async () => {
    const c = await setup();
    expect(await c.coordinator.dismissFinding(c.p2.id, TAP)).toEqual({ ok: true });
    expect(c.store.parkedFindings(c.source.id).map((f) => f.status)).toEqual(['open', 'dismissed']);
    expect(notices(c, c.source.id)).toEqual([
      [PARKED_FINDING, { finding_id: c.p2.id, chat_id: TAP.chat_id, message_id: TAP.message_id }],
      [REVIEW_CARD, { mode: 'parked', round: 1 }],
    ]);
    expect(c.store.getTask(c.source.id)?.state).toBe('in_review');
  });

  it('the first task_no of a promoted draft queues → Drafted after the Draft card; a later revision queues nothing', async () => {
    const c = await setup();
    const draft = await promote(c);
    const stageId = c.store.getTask(draft.id)!.current_stage_id!;
    await c.coordinator.applyEvent(draft.id, { type: 'stage_started', stage_id: stageId });
    const before = c.store.effectsOfTask(draft.id).length;
    const ready = await c.coordinator.applyEvent(draft.id, { type: 'draft_ready', stage_id: stageId }, (t) =>
      writeDraft(c.store, t.id, { title: 'Fit timer text', goal: 'fits', criteria: [{ text: 'fits', required_evidence: 'screenshot' }], questions: [] }, ['screenshot'], c.clock.now().toISOString()),
    );
    expect(ready).toMatchObject({ applied: true, state: 'awaiting_approval' });
    expect(c.store.getTask(draft.id)?.task_no).toBe(13);
    expect(notices(c, draft.id).slice(-3)).toEqual([
      [DRAFT_CARD, undefined],
      [PARKED_FINDING, { finding_id: c.p1.id, chat_id: TAP.chat_id, message_id: TAP.message_id }],
      [REVIEW_CARD, { mode: 'parked', round: 1 }],
    ]);
    expect(c.store.effectsOfTask(draft.id).length).toBe(before + 3);
    expect(c.store.parkedFinding(c.p1.id)?.status).toBe('promoted');
    // A revision and a discard of the numbered draft leave the finding promoted.
    await c.coordinator.applyEvent(draft.id, { type: 'draft_reply', text: 'more' });
    expect(notices(c, draft.id).filter(([kind]) => kind === PARKED_FINDING)).toHaveLength(2);
    const revision = c.store.getTask(draft.id)!.current_stage_id!;
    await c.coordinator.applyEvent(draft.id, { type: 'stage_started', stage_id: revision });
    await c.coordinator.applyEvent(draft.id, { type: 'cancel', stage_id: revision });
    expect(c.store.getTask(draft.id)?.state).toBe('cancelled');
    expect(c.store.parkedFinding(c.p1.id)?.status).toBe('promoted');
    expect(notices(c, draft.id).filter(([kind]) => kind === PARKED_FINDING)).toHaveLength(2);
  });

  it('an unnumbered promoted draft retired by its own cancel reopens the finding in the same transaction: → Not drafted', async () => {
    const c = await setup();
    const draft = await promote(c);
    const stageId = c.store.getTask(draft.id)!.current_stage_id!;
    await c.coordinator.applyEvent(draft.id, { type: 'stage_started', stage_id: stageId });
    await c.coordinator.applyEvent(draft.id, { type: 'cancel', stage_id: stageId });
    expect(c.store.getTask(draft.id)).toMatchObject({ state: 'cancelled', task_no: null });
    expect(c.store.parkedFinding(c.p1.id)?.status).toBe('open');
    expect(notices(c, draft.id).slice(-2)).toEqual([
      [PARKED_FINDING, { finding_id: c.p1.id, chat_id: TAP.chat_id, message_id: TAP.message_id }],
      [REVIEW_CARD, { mode: 'parked', round: 1 }],
    ]);
    expect(c.store.getTask(c.source.id)?.state).toBe('in_review');
    // Open again: it can be promoted anew.
    expect((await c.coordinator.promoteFinding(c.p1.id, TAP, null)).ok).toBe(true);
  });

  it('retries exhausted reopen the finding too; no Review card redraw once the source Task left Review', async () => {
    const c = await setup();
    const draft = await promote(c);
    c.store.updateTask(c.source.id, { state: 'accept_pending', updated_at: c.clock.now().toISOString() });
    const stageId = c.store.getTask(draft.id)!.current_stage_id!;
    await c.coordinator.applyEvent(draft.id, { type: 'stage_started', stage_id: stageId });
    await c.coordinator.applyEvent(draft.id, { type: 'stage_failed', stage_id: stageId, reason: 'crash' });
    expect(c.store.getTask(draft.id)?.state).toBe('cancelled');
    expect(c.store.parkedFinding(c.p1.id)?.status).toBe('open');
    const kinds = notices(c, draft.id).map(([kind]) => kind);
    expect(kinds.slice(-2)).toEqual([INTAKE_FAILED, PARKED_FINDING]);
  });

  it('promotion is atomic: a failure inside it leaves the finding open and creates no Task', async () => {
    const c = await setup();
    const spy = vi.spyOn(c.store, 'insertStage').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    await expect(c.coordinator.promoteFinding(c.p1.id, TAP, null)).rejects.toThrow('disk full');
    spy.mockRestore();
    expect(c.store.parkedFinding(c.p1.id)?.status).toBe('open');
    expect(c.store.tasksInStates(['draft'])).toEqual([]);
  });

  it('the revert is atomic with the retirement: a failure leaves the draft in draft and the finding promoted', async () => {
    const c = await setup();
    const draft = await promote(c);
    const stageId = c.store.getTask(draft.id)!.current_stage_id!;
    await c.coordinator.applyEvent(draft.id, { type: 'stage_started', stage_id: stageId });
    const spy = vi.spyOn(c.store, 'setParkedStatus').mockImplementationOnce(() => {
      throw new Error('locked');
    });
    await expect(c.coordinator.applyEvent(draft.id, { type: 'cancel', stage_id: stageId })).rejects.toThrow('locked');
    spy.mockRestore();
    expect(c.store.getTask(draft.id)?.state).toBe('draft');
    expect(c.store.parkedFinding(c.p1.id)?.status).toBe('promoted');
  });
});
