import { afterEach, describe, expect, it } from 'vitest';
import type { EffectRow } from '../../../src/core/domain/effects.ts';
import { ulid } from '../../../src/core/domain/ids.ts';
import type { Stage } from '../../../src/core/domain/stage.ts';
import type { StepRun } from '../../../src/core/domain/step.ts';
import type { Project, Task } from '../../../src/core/domain/task.ts';
import { openTestStore, type TestStore } from '../../helpers/store.ts';

const NOW = '2026-11-08T12:00:00.000Z';

let open: TestStore[] = [];
afterEach(() => {
  for (const s of open) s.close();
  open = [];
});

function setup() {
  const ts = openTestStore();
  open.push(ts);
  return ts;
}

function project(name: string): Project {
  return { id: ulid(), name, paused_at: null, telegram_chat_id: null, repo_url: null, exclusive_capabilities: [], bootstrap_accepted_at: null, created_at: NOW };
}

function task(projectId: string, overrides: Partial<Task> = {}): Task {
  return {
    id: ulid(),
    project_id: projectId,
    kind: 'feature',
    task_no: null,
    state: 'draft',
    current_stage_id: null,
    budget_used: 0,
    budget_limit: 5,
    review_round: 0,
    resume_state: null,
    stuck_reason: null,
    waiting_reason: null,
    undo_expires_at: null,
    config_sha: null,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function stage(taskId: string, overrides: Partial<Stage> = {}): Stage {
  return { id: ulid(), task_id: taskId, role: 'implementer', attempt: 1, status: 'starting', reason: null, created_at: NOW, started_at: null, ended_at: null, retries: null, detail: null, ...overrides };
}

function effect(taskId: string | null, kind: 'remove_worktree' | 'run_release' = 'remove_worktree'): EffectRow {
  const e = { kind, task_id: taskId ?? 'x' } as const;
  return { effect_id: ulid(), task_id: taskId, kind, effect: e, status: 'pending', error: null, created_at: NOW, finished_at: null };
}

describe('SqliteStore', () => {
  it('migrations 0002 to 0011 create the STRICT Coordinator, Telegram, step, contract, Parking Lot, Evidence and Demo tables', () => {
    const ts = setup();
    const tables = ts.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name)).toEqual([
      'callbacks',
      'capability_leases',
      'contract_sources',
      'contracts',
      'cost_samples',
      'criteria',
      'demos',
      'draft_questions',
      'effects',
      'evidence',
      'intake_messages',
      'interpretations',
      'outbox',
      'parking_lot',
      'projects',
      'settings',
      'stage_events',
      'stages',
      'step_runs',
      'task_dependencies',
      'tasks',
      'telegram_messages',
      'usage_samples',
    ]);
    for (const table of ['cost_samples', 'usage_samples', 'tasks', 'task_dependencies', 'outbox', 'callbacks', 'telegram_messages', 'step_runs', 'capability_leases', 'contracts', 'criteria', 'draft_questions', 'contract_sources', 'intake_messages', 'parking_lot', 'evidence', 'demos']) {
      const sql = ts.db.prepare('SELECT sql FROM sqlite_master WHERE name = ?').get(table) as { sql: string };
      expect(sql.sql).toContain('STRICT');
    }
  });

  it('latestReading: the newest reading at or before the cutoff, skipping estimates, a taken_at tie broken by id (spec 1-16)', () => {
    const ts = setup();
    const row = (id: string, source: 'reading' | 'estimate', takenAt: string, used: number) =>
      ts.store.insertUsageSample({
        id,
        five_hour_utilization: used,
        five_hour_resets_at: '2026-11-08T14:00:00.000Z',
        weekly_utilization: 1,
        weekly_resets_at: '2026-11-12T00:00:00.000Z',
        source,
        taken_at: takenAt,
      });
    row('01A', 'reading', '2026-11-08T11:00:00.000Z', 10);
    row('01C', 'reading', '2026-11-08T11:30:00.000Z', 30);
    row('01B', 'reading', '2026-11-08T11:30:00.000Z', 20);
    row('01D', 'estimate', '2026-11-08T11:45:00.000Z', 40);
    row('01E', 'reading', '2026-11-08T12:00:00.001Z', 50);
    expect(ts.store.latestReading('2026-11-08T12:00:00.000Z')).toMatchObject({ id: '01C', five_hour_utilization: 30 });
    expect(ts.store.latestReading('2026-11-08T11:30:00.000Z')).toMatchObject({ id: '01C' });
    expect(ts.store.latestReading('2026-11-08T11:29:59.999Z')).toMatchObject({ id: '01A' });
    expect(ts.store.latestReading('2026-11-08T10:00:00.000Z')).toBeUndefined();
    expect(ts.store.latestUsageSample('2026-11-08T12:00:00.000Z')).toMatchObject({ id: '01D', source: 'estimate' });
  });

  it('round-trips projects and tasks, patches tasks, and numbers them per Project', () => {
    const ts = setup();
    const p = project('alpha');
    ts.store.insertProject(p);
    expect(ts.store.getProject(p.id)).toEqual(p);
    expect(ts.store.listProjects()).toEqual([p]);

    const t = task(p.id);
    ts.store.insertTask(t);
    expect(ts.store.getTask(t.id)).toEqual({ ...t, title: null, slug: null, cancel_reason: null, source_finding_id: null });
    expect(ts.store.nextTaskNo(p.id)).toBe(1);
    ts.store.updateTask(t.id, { title: 'Rest timer', slug: 'rest-timer', updated_at: t.updated_at });
    expect(ts.store.getTask(t.id)).toMatchObject({ title: 'Rest timer', slug: 'rest-timer' });
    expect(ts.store.taskByNo(p.id, 1)).toBeUndefined();
    ts.store.updateTask(t.id, { state: 'queued', task_no: 1, budget_used: 2, updated_at: '2026-11-08T12:00:01.000Z' });
    expect(ts.store.getTask(t.id)).toMatchObject({ state: 'queued', task_no: 1, budget_used: 2, updated_at: '2026-11-08T12:00:01.000Z' });
    expect(ts.store.nextTaskNo(p.id)).toBe(2);
    expect(ts.store.tasksInStates(['queued'])).toHaveLength(1);
    expect(ts.store.tasksInStates(['draft'])).toEqual([]);
    expect(ts.store.tasksInStates([])).toEqual([]);
  });

  it('finds Projects by repo_url and by name; repo_url is unique, NULLs allowed', () => {
    const ts = setup();
    const a = { ...project('alpha'), repo_url: 'git@github.com:a/alpha.git' };
    ts.store.insertProject(a);
    ts.store.insertProject(project('beta'));
    ts.store.insertProject(project('gamma'));
    expect(ts.store.projectByRepo('git@github.com:a/alpha.git')).toEqual(a);
    expect(ts.store.projectByRepo('git@github.com:a/other.git')).toBeUndefined();
    expect(ts.store.projectByName('beta')?.repo_url).toBeNull();
    expect(ts.store.projectByName('delta')).toBeUndefined();
    expect(() => ts.store.insertProject({ ...project('epsilon'), repo_url: a.repo_url })).toThrow(/UNIQUE/);
  });

  it('refuses a patch outside the patchable columns and a patch of a missing row', () => {
    const ts = setup();
    const p = project('alpha');
    ts.store.insertProject(p);
    const t = task(p.id);
    ts.store.insertTask(t);
    expect(() => ts.store.updateTask(t.id, { kind: 'bootstrap', updated_at: NOW } as never)).toThrow(/not patchable/);
    expect(() => ts.store.updateTask('nope', { updated_at: NOW })).toThrow(/not found/);
  });

  it('activeProjects lists only Projects with an ACTIVE Task', () => {
    const ts = setup();
    const [a, b, c] = [project('a'), project('b'), project('c')];
    for (const p of [a, b, c]) ts.store.insertProject(p);
    ts.store.insertTask(task(a.id, { state: 'draft' }));
    ts.store.insertTask(task(b.id, { state: 'implementing' }));
    ts.store.insertTask(task(b.id, { state: 'released' }));
    ts.store.insertTask(task(c.id, { state: 'released' }));
    expect(ts.store.activeProjects().map((p) => p.id)).toEqual([b.id]);
  });

  it('stages: insert, patch, query by status and task', () => {
    const ts = setup();
    const p = project('a');
    ts.store.insertProject(p);
    const t = task(p.id);
    ts.store.insertTask(t);
    const s1 = stage(t.id);
    const s2 = stage(t.id, { attempt: 2, status: 'running', started_at: NOW });
    ts.store.insertStage(s1);
    ts.store.insertStage(s2);
    expect(ts.store.getStage(s1.id)).toEqual(s1);
    expect(ts.store.stagesInStatus(['starting', 'running']).map((s) => s.id)).toEqual([s1.id, s2.id]);
    ts.store.updateStage(s1.id, { status: 'failed', reason: 'restart', ended_at: NOW });
    expect(ts.store.stagesInStatus(['starting'])).toEqual([]);
    expect(ts.store.stagesOfTask(t.id).map((s) => s.status)).toEqual(['failed', 'running']);
    expect(() => ts.store.updateStage(s1.id, { role: 'x' } as never)).toThrow(/not patchable/);
    // The resolved Role Config retries, stored at launch (AD-4, AD-15; migration 0007).
    ts.store.updateStage(s2.id, { retries: 4 });
    expect(ts.store.getStage(s2.id)?.retries).toBe(4);
    const s3 = stage(t.id, { attempt: 3 });
    delete (s3 as Partial<Stage>).retries;
    ts.store.insertStage(s3);
    expect(ts.store.getStage(s3.id)?.retries).toBeNull();
  });

  it('stages: the failure detail round-trips; a row inserted without one reads null (AD-4, migration 0012)', () => {
    const ts = setup();
    const p = project('a');
    ts.store.insertProject(p);
    const t = task(p.id);
    ts.store.insertTask(t);
    const s1 = stage(t.id);
    delete (s1 as Partial<Stage>).detail;
    ts.store.insertStage(s1);
    expect(ts.store.getStage(s1.id)?.detail).toBeNull();
    ts.store.updateStage(s1.id, { status: 'failed', reason: 'launch', detail: 'no Role reviewer: no layer has roles/reviewer/', ended_at: NOW });
    expect(ts.store.getStage(s1.id)).toMatchObject({ status: 'failed', reason: 'launch', detail: 'no Role reviewer: no layer has roles/reviewer/' });
    ts.store.updateStage(s1.id, { detail: null });
    expect(ts.store.getStage(s1.id)?.detail).toBeNull();
    const s2 = stage(t.id, { attempt: 2, detail: 'exit 1: boom' });
    ts.store.insertStage(s2);
    expect(ts.store.getStage(s2.id)).toEqual(s2);
  });

  it('stages: output round-trips as JSON, stagesOfTask filters by role (migration 0009)', () => {
    const ts = setup();
    const p = project('a');
    ts.store.insertProject(p);
    const t = task(p.id);
    ts.store.insertTask(t);
    const impl = stage(t.id);
    const test = stage(t.id, { role: 'test' });
    ts.store.insertStage(impl);
    ts.store.insertStage(test);
    expect(ts.store.getStage(impl.id)).not.toHaveProperty('output');
    ts.store.setStageOutput(impl.id, { status: 'done', summary: 'did it' });
    expect(ts.store.getStage(impl.id)?.output).toEqual({ status: 'done', summary: 'did it' });
    expect(ts.store.stagesOfTask(t.id, 'test').map((s) => s.id)).toEqual([test.id]);
    expect(ts.store.stagesOfTask(t.id).map((s) => s.id)).toEqual([impl.id, test.id]);
    expect(() => ts.store.setStageOutput('missing', {})).toThrow(/not found/);
  });

  it('parking_lot: P<n> numbered per Task after the highest, open, with the source Stage (AD-16)', () => {
    const ts = setup();
    const p = project('a');
    ts.store.insertProject(p);
    const t = task(p.id);
    const other = task(p.id, { task_no: 2 });
    ts.store.insertTask(t);
    ts.store.insertTask(other);
    const triage = stage(t.id, { role: 'triage' });
    ts.store.insertStage(triage);
    const first = ts.store.insertParkedFindings(t.id, triage.id, [{ criterion_id: 'AC1', note: 'quiet' }, { criterion_id: 'AC2', note: 'label' }], NOW);
    expect(first.map((f) => [f.p_no, f.criterion_id, f.status, f.source_stage_id])).toEqual([
      [1, 'AC1', 'open', triage.id],
      [2, 'AC2', 'open', triage.id],
    ]);
    ts.store.insertParkedFindings(t.id, triage.id, [{ criterion_id: 'AC3', note: 'later' }], NOW);
    ts.store.insertParkedFindings(other.id, triage.id, [{ criterion_id: 'AC1', note: 'own numbering' }], NOW);
    expect(ts.store.parkedFindings(t.id).map((f) => f.p_no)).toEqual([1, 2, 3]);
    expect(ts.store.parkedFindings(other.id).map((f) => f.p_no)).toEqual([1]);
    expect(() => ts.db.prepare("UPDATE parking_lot SET status = 'gone'").run()).toThrow(/CHECK/);
  });

  it('parking_lot dedupe: a repeat of any row of the Task, in any status, is skipped; folded case and whitespace (spec 1-17)', () => {
    const ts = setup();
    const p = project('a');
    ts.store.insertProject(p);
    const t = task(p.id, { task_no: 1 });
    ts.store.insertTask(t);
    const triage = stage(t.id, { role: 'triage' });
    ts.store.insertStage(triage);
    const [p1] = ts.store.insertParkedFindings(t.id, triage.id, [{ criterion_id: 'AC1', note: 'Timer text overlaps' }], NOW);
    expect(ts.store.setParkedStatus(p1!.id, 'open', 'dismissed')).toBe(true);
    const again = ts.store.insertParkedFindings(
      t.id,
      triage.id,
      [
        { criterion_id: ' ac1 ', note: '  timer   TEXT overlaps ' },
        { criterion_id: 'AC2', note: 'new one' },
        { criterion_id: 'AC2', note: 'New  one' },
      ],
      NOW,
    );
    expect(again.map((f) => [f.p_no, f.criterion_id, f.note])).toEqual([[2, 'AC2', 'new one']]);
    expect(ts.store.parkedFindings(t.id)).toHaveLength(2);
  });

  it('parking_lot status changes only from the expected status; /parked order; draftOfFinding (spec 1-17)', () => {
    const ts = setup();
    const p = project('a');
    const q = project('b');
    ts.store.insertProject(p);
    ts.store.insertProject(q);
    const t12 = task(p.id, { task_no: 12, state: 'cancelled' });
    const t3 = task(p.id, { task_no: 3, state: 'in_review' });
    const other = task(q.id, { task_no: 1 });
    for (const each of [t12, t3, other]) ts.store.insertTask(each);
    const triage = stage(t3.id, { role: 'triage' });
    ts.store.insertStage(triage);
    const [a1, a2] = ts.store.insertParkedFindings(t12.id, triage.id, [{ criterion_id: 'AC1', note: 'one' }, { criterion_id: 'AC1', note: 'two' }], NOW);
    const [b1] = ts.store.insertParkedFindings(t3.id, triage.id, [{ criterion_id: 'AC1', note: 'three' }], NOW);
    ts.store.insertParkedFindings(other.id, triage.id, [{ criterion_id: 'AC1', note: 'elsewhere' }], NOW);
    expect(ts.store.openParkedOfProject(p.id).map((f) => f.id)).toEqual([b1!.id, a1!.id, a2!.id]);
    expect(ts.store.setParkedStatus(a1!.id, 'promoted', 'open')).toBe(false);
    expect(ts.store.setParkedStatus(a1!.id, 'open', 'promoted')).toBe(true);
    expect(ts.store.setParkedStatus(a1!.id, 'open', 'dismissed')).toBe(false);
    expect(ts.store.parkedFinding(a1!.id)?.status).toBe('promoted');
    expect(ts.store.openParkedOfProject(p.id).map((f) => f.id)).toEqual([b1!.id, a2!.id]);
    expect(ts.store.draftOfFinding(a1!.id)).toBeUndefined();
    const draft = task(p.id, { source_finding_id: a1!.id });
    ts.store.insertTask(draft);
    expect(ts.store.draftOfFinding(a1!.id)?.id).toBe(draft.id);
    expect(ts.store.getTask(draft.id)?.source_finding_id).toBe(a1!.id);
  });

  it('stage_events append in order and read back with their payload', () => {
    const ts = setup();
    const p = project('a');
    ts.store.insertProject(p);
    const t = task(p.id);
    ts.store.insertTask(t);
    ts.store.appendStageEvent({ id: ulid(), task_id: t.id, stage_id: null, event_type: 'new_draft', payload: '{"type":"new_draft"}', status: 'applied', ignore_reason: null, from_state: null, to_state: 'draft', created_at: NOW });
    ts.store.appendStageEvent({ id: ulid(), task_id: t.id, stage_id: 'old', event_type: 'implementer_done', payload: '{}', status: 'ignored', ignore_reason: 'stale', from_state: 'draft', to_state: null, created_at: NOW });
    expect(ts.store.stageEventsOfTask(t.id).map((e) => [e.event_type, e.status, e.ignore_reason])).toEqual([
      ['new_draft', 'applied', null],
      ['implementer_done', 'ignored', 'stale'],
    ]);
  });

  it('effects: pending in insertion order, mark done/failed, payload round-trips', () => {
    const ts = setup();
    const p = project('a');
    ts.store.insertProject(p);
    const t = task(p.id);
    ts.store.insertTask(t);
    const rows = [effect(t.id), effect(null, 'run_release'), effect(t.id, 'run_release')];
    for (const r of rows) ts.store.insertEffect(r);
    expect(ts.store.pendingEffects()).toEqual(rows);
    ts.store.markEffect(rows[0]!.effect_id, 'done', NOW);
    ts.store.markEffect(rows[1]!.effect_id, 'failed', NOW, 'boom');
    expect(ts.store.pendingEffects().map((r) => r.effect_id)).toEqual([rows[2]!.effect_id]);
    expect(ts.store.getEffect(rows[1]!.effect_id)).toMatchObject({ status: 'failed', error: 'boom', finished_at: NOW });
    expect(ts.store.effectsOfTask(t.id).map((r) => r.status)).toEqual(['done', 'pending']);
  });

  it('transaction rolls back every write when the function throws, and nests', () => {
    const ts = setup();
    const p = project('a');
    expect(() =>
      ts.store.transaction(() => {
        ts.store.insertProject(p);
        ts.store.transaction(() => ts.store.insertTask(task(p.id)));
        throw new Error('abort');
      }),
    ).toThrow('abort');
    expect(ts.store.getProject(p.id)).toBeUndefined();
    expect(ts.store.tasksInStates(['draft'])).toEqual([]);
    expect(ts.store.transaction(() => 42)).toBe(42);
  });

  it('enforces foreign keys and the kind/status checks', () => {
    const ts = setup();
    expect(() => ts.store.insertTask(task('no-such-project'))).toThrow(/FOREIGN KEY/);
    const p = project('a');
    ts.store.insertProject(p);
    expect(() => ts.store.insertTask(task(p.id, { kind: 'hotfix' as never }))).toThrow(/CHECK/);
  });

  it('scheduler reads: queued oldest first, counts by state, bootstrap released', () => {
    const ts = setup();
    const [a, b] = [project('a'), project('b')];
    for (const p of [a, b]) ts.store.insertProject(p);
    const late = task(a.id, { state: 'queued', created_at: '2026-11-08T12:00:02.000Z' });
    const early = task(a.id, { state: 'queued', created_at: '2026-11-08T12:00:01.000Z' });
    for (const t of [late, early]) ts.store.insertTask(t);
    ts.store.insertTask(task(a.id, { state: 'implementing' }));
    ts.store.insertTask(task(b.id, { state: 'in_review' }));
    ts.store.insertTask(task(b.id, { kind: 'bootstrap', state: 'released' }));
    ts.store.insertTask(task(a.id, { kind: 'bootstrap', state: 'in_review' }));
    expect(ts.store.queuedTasks().map((t) => t.id)).toEqual([early.id, late.id]);
    expect(ts.store.countTasksInStates(['implementing', 'in_review'])).toBe(3);
    expect(ts.store.countTasksInStates(['queued'])).toBe(2);
    expect(ts.store.countTasksInStates([])).toBe(0);
    // The gate reads projects.bootstrap_accepted_at (AD-13), not the bootstrap Task's state.
    expect(ts.store.bootstrapReleased(a.id)).toBe(false);
    expect(ts.store.bootstrapReleased(b.id)).toBe(false);
    ts.store.setBootstrapAccepted(b.id, '2026-11-08T12:00:03.000Z');
    ts.store.setBootstrapAccepted(b.id, '2026-11-08T12:00:09.000Z');
    expect(ts.store.bootstrapReleased(a.id)).toBe(false);
    expect(ts.store.bootstrapReleased(b.id)).toBe(true);
    expect(ts.store.getProject(b.id)?.bootstrap_accepted_at).toBe('2026-11-08T12:00:03.000Z');
    expect(() => ts.store.setBootstrapAccepted('missing', NOW)).toThrow(/not found/);
  });

  it('dependencies: insert is idempotent, dependenciesOf returns the Tasks, foreign keys hold', () => {
    const ts = setup();
    const p = project('a');
    ts.store.insertProject(p);
    const [t, d1, d2] = [task(p.id), task(p.id, { state: 'merged', created_at: '2026-11-08T11:00:00.000Z' }), task(p.id, { state: 'implementing' })];
    for (const x of [t, d1, d2]) ts.store.insertTask(x);
    expect(ts.store.dependenciesOf(t.id)).toEqual([]);
    ts.store.insertDependency(t.id, d2.id);
    ts.store.insertDependency(t.id, d1.id);
    ts.store.insertDependency(t.id, d1.id);
    expect(ts.store.dependenciesOf(t.id).map((x) => [x.id, x.state])).toEqual([
      [d1.id, 'merged'],
      [d2.id, 'implementing'],
    ]);
    expect(ts.store.dependenciesOf(d1.id)).toEqual([]);
    expect(() => ts.store.insertDependency(t.id, 'no-such-task')).toThrow(/FOREIGN KEY/);
    expect(() => ts.store.insertDependency(t.id, t.id)).toThrow(/CHECK/);
  });

  it('latestNotify finds notify effects by Task, notice kind and key in any status', () => {
    const ts = setup();
    const p = project('a');
    ts.store.insertProject(p);
    const [t, other] = [task(p.id), task(p.id)];
    for (const x of [t, other]) ts.store.insertTask(x);
    const notify = (taskId: string, noticeKind: string, key: string): EffectRow => {
      const e = { kind: 'notify', notice_kind: noticeKind, task_id: taskId, payload: { key } } as const;
      return { effect_id: ulid(), task_id: taskId, kind: 'notify', effect: e, status: 'pending', error: null, created_at: NOW, finished_at: null };
    };
    const first = notify(t.id, 'usage_window_wait', 'r1');
    const second = notify(t.id, 'usage_window_wait', 'r2');
    for (const r of [first, second, notify(other.id, 'usage_window_wait', 'r3'), notify(t.id, 'usage_window_resumed', 'r1')]) ts.store.insertEffect(r);
    ts.store.markEffect(first.effect_id, 'done', NOW);
    expect(ts.store.latestNotify(t.id, 'usage_window_wait', 'r1')?.effect_id).toBe(first.effect_id);
    expect(ts.store.latestNotify(t.id, 'usage_window_wait')?.effect_id).toBe(second.effect_id);
    expect(ts.store.latestNotify(t.id, 'usage_window_wait', 'r3')).toBeUndefined();
    expect(ts.store.latestNotify(t.id, 'other')).toBeUndefined();
  });

  it('latestProjectNotify finds only the notices of a Project that name no Task, by notice kind and key', () => {
    const ts = setup();
    const [p, q] = [project('a'), project('b')];
    for (const x of [p, q]) ts.store.insertProject(x);
    const t = task(p.id);
    ts.store.insertTask(t);
    const notify = (taskId: string | null, projectId: string, key: string): EffectRow => {
      const e = { kind: 'notify', notice_kind: 'failure', project_id: projectId, payload: { key } } as const;
      return { effect_id: ulid(), task_id: taskId, kind: 'notify', effect: e, status: 'pending', error: null, created_at: NOW, finished_at: null };
    };
    const own = notify(null, p.id, 'k1');
    for (const r of [own, notify(null, q.id, 'k2'), notify(t.id, p.id, 'k3')]) ts.store.insertEffect(r);
    ts.store.markEffect(own.effect_id, 'failed', NOW, 'x');
    expect(ts.store.latestProjectNotify(p.id, 'failure', 'k1')?.effect_id).toBe(own.effect_id);
    expect(ts.store.latestProjectNotify(p.id, 'failure', 'k2')).toBeUndefined();
    expect(ts.store.latestProjectNotify(p.id, 'failure', 'k3')).toBeUndefined();
    expect(ts.store.latestProjectNotify(p.id, 'other', 'k1')).toBeUndefined();
  });

  it('settings get and set, overwriting the value', () => {
    const ts = setup();
    expect(ts.store.getSetting('telegram.last_update_id')).toBeUndefined();
    ts.store.setSetting('telegram.last_update_id', '10', NOW);
    ts.store.setSetting('telegram.last_update_id', '11', NOW);
    expect(ts.store.getSetting('telegram.last_update_id')).toBe('11');
  });

  it('binds a Project to one chat; a chat binds at most one Project', () => {
    const ts = setup();
    const [a, b] = [project('a'), project('b')];
    for (const p of [a, b]) ts.store.insertProject(p);
    expect(ts.store.projectByChat(-100)).toBeUndefined();
    ts.store.bindProjectChat(a.id, -100);
    expect(ts.store.projectByChat(-100)).toMatchObject({ id: a.id, telegram_chat_id: -100 });
    expect(() => ts.store.bindProjectChat(b.id, -100)).toThrow(/UNIQUE/);
    ts.store.bindProjectChat(a.id, null);
    expect(ts.store.projectByChat(-100)).toBeUndefined();
    expect(() => ts.store.bindProjectChat('nope', -1)).toThrow(/not found/);
  });

  it('enqueues an outbox group with consecutive per-chat sequences, idempotent by effect_id', () => {
    const ts = setup();
    const p = project('a');
    ts.store.insertProject(p);
    const t = task(p.id);
    ts.store.insertTask(t);
    const msg = (text: string) => ({ kind: 'notice', payload: { method: 'sendMessage' as const, params: { text } }, task_id: t.id });
    const first = ts.store.enqueueOutbox(-1, [msg('a'), msg('b')], 'eff-1', NOW);
    expect(first.map((r) => [r.sequence, r.status, r.attempts])).toEqual([
      [1, 'pending', 0],
      [2, 'pending', 0],
    ]);
    expect(ts.store.enqueueOutbox(-1, [msg('again')], 'eff-1', NOW).map((r) => r.id)).toEqual(first.map((r) => r.id));
    ts.store.enqueueOutbox(-2, [msg('other chat')], 'eff-2', NOW);
    const third = ts.store.enqueueOutbox(-1, [msg('c')], null, NOW);
    expect(third[0]?.sequence).toBe(3);
    expect(ts.store.outboxOfChat(-1).map((r) => r.payload.params['text'])).toEqual(['a', 'b', 'c']);
    expect(ts.store.outboxHeads().map((r) => [r.chat_id, r.sequence])).toEqual([
      [-2, 1],
      [-1, 1],
    ]);

    const head = first[0]!;
    ts.store.markOutboxAttempt(head.id, 1, '2026-11-08T12:00:01.000Z', 'boom');
    expect(ts.store.getOutbox(head.id)).toMatchObject({ status: 'pending', attempts: 1, error: 'boom', next_attempt_at: '2026-11-08T12:00:01.000Z' });
    ts.store.markOutboxSent(head.id, 77, NOW);
    expect(ts.store.getOutbox(head.id)).toMatchObject({ status: 'sent', sent_message_id: 77, attempts: 2, error: null, sent_at: NOW });
    ts.store.markOutboxFailed(first[1]!.id, 6, 'gone');
    expect(ts.store.getOutbox(first[1]!.id)).toMatchObject({ status: 'failed', attempts: 6, error: 'gone' });
    expect(ts.store.outboxHeads().map((r) => [r.chat_id, r.sequence])).toEqual([
      [-2, 1],
      [-1, 3],
    ]);
  });

  it('finds the latest card send of a Task and round in the outbox and among sent messages', () => {
    const ts = setup();
    const p = project('a');
    ts.store.insertProject(p);
    const t = task(p.id);
    ts.store.insertTask(t);
    const card = (round: number) => ({ kind: 'review_card', round, task_id: t.id, payload: { method: 'sendMessage' as const, params: { text: `r${round}` } } });
    const [r1] = ts.store.enqueueOutbox(-1, [card(1)], null, NOW);
    const [r2] = ts.store.enqueueOutbox(-1, [card(2)], null, '2026-11-08T12:00:05.000Z');
    ts.store.enqueueOutbox(-1, [{ kind: 'review_card', task_id: t.id, round: 2, payload: { method: 'editMessageReplyMarkup', params: {} } }], null, '2026-11-08T12:00:09.000Z');
    expect(ts.store.latestCardOutbox(t.id)?.id).toBe(r2?.id);
    expect(ts.store.latestCardOutbox(t.id, 1)?.id).toBe(r1?.id);
    expect(ts.store.latestCardOutbox(t.id, 3)).toBeUndefined();

    expect(ts.store.latestCardOfTask(t.id)).toBeUndefined();
    ts.store.insertTelegramMessage({ chat_id: -1, message_id: 5, task_id: t.id, round: 1, kind: 'review_card' });
    ts.store.insertTelegramMessage({ chat_id: -1, message_id: 6, task_id: t.id, round: 1, kind: 'evidence' });
    expect(ts.store.latestCardOfTask(t.id)).toEqual({ chat_id: -1, message_id: 5, task_id: t.id, round: 1, kind: 'review_card' });
    ts.store.insertTelegramMessage({ chat_id: -1, message_id: 5, task_id: t.id, round: 2, kind: 'review_card' });
    expect(ts.store.getTelegramMessage(-1, 5)?.round).toBe(2);
  });

  it('lists the renders of one sent message, in its chat only and in sequence order', () => {
    const ts = setup();
    const p = project('a');
    ts.store.insertProject(p);
    const t = task(p.id);
    ts.store.insertTask(t);
    const send = (text: string) => ({ kind: 'stuck_card', task_id: t.id, payload: { method: 'sendMessage' as const, params: { text } } });
    const [mine] = ts.store.enqueueOutbox(-1, [send('card')], null, NOW);
    ts.store.markOutboxSent(mine!.id, 40, NOW);
    const [other] = ts.store.enqueueOutbox(-2, [send('other chat')], null, NOW);
    ts.store.markOutboxSent(other!.id, 40, NOW);
    const [byRow] = ts.store.enqueueOutbox(-1, [{ kind: 'stuck_card', task_id: t.id, target_outbox_id: mine!.id, payload: { method: 'editMessageText', params: { text: 'closed' } } }], null, NOW);
    // A sent edit records its target as `sent_message_id`; it is still a render, never a second send.
    ts.store.markOutboxSent(byRow!.id, 40, NOW);
    ts.store.enqueueOutbox(-1, [{ kind: 'stale_tap_retire', task_id: t.id, target_message_id: 40, payload: { method: 'editMessageReplyMarkup', params: {} } }], null, NOW);
    ts.store.enqueueOutbox(-1, [send('unrelated')], null, NOW);
    expect(ts.store.rendersOfMessage(-1, 40).map((row) => [row.chat_id, row.payload.method])).toEqual([
      [-1, 'sendMessage'],
      [-1, 'editMessageText'],
      [-1, 'editMessageReplyMarkup'],
    ]);
    expect(ts.store.rendersOfMessage(-2, 40).map((row) => row.payload.params['text'])).toEqual(['other chat']);
    expect(ts.store.rendersOfMessage(-1, 41)).toEqual([]);
  });

  it('round-trips callbacks', () => {
    const ts = setup();
    const row = { id: ulid(), command: 'accept', task_id: null, round: 1, args: { finding: 'P1' }, expires_at: null, created_at: NOW };
    ts.store.insertCallback(row);
    expect(ts.store.getCallback(row.id)).toEqual(row);
    expect(ts.store.getCallback('missing')).toBeUndefined();
  });
});

describe('SqliteStore: step runs, leases and exclusive capabilities (AD-7, AD-11)', () => {
  function stepRun(taskId: string, overrides: Partial<StepRun> = {}): StepRun {
    return {
      id: ulid(),
      task_id: taskId,
      stage_id: null,
      step: 'build',
      runner: 'host',
      status: 'running',
      outcome: null,
      exit_code: null,
      reason: null,
      started_at: NOW,
      ended_at: null,
      ...overrides,
    };
  }

  it('round-trips Project exclusive capabilities and replaces them', () => {
    const ts = setup();
    const p = { ...project('alpha'), exclusive_capabilities: ['unity-editor'] };
    ts.store.insertProject(p);
    expect(ts.store.getProject(p.id)?.exclusive_capabilities).toEqual(['unity-editor']);
    ts.store.setProjectExclusiveCapabilities(p.id, ['a', 'b']);
    expect(ts.store.projectByName('alpha')?.exclusive_capabilities).toEqual(['a', 'b']);
    expect(() => ts.store.setProjectExclusiveCapabilities('missing', [])).toThrow(/not found/);
  });

  it('inserts a step run, finishes it and lists by status', () => {
    const ts = setup();
    const p = project('alpha');
    ts.store.insertProject(p);
    const t = task(p.id);
    ts.store.insertTask(t);
    const s = stage(t.id);
    ts.store.insertStage(s);
    const run = stepRun(t.id, { stage_id: s.id });
    ts.store.insertStepRun(run);
    expect(ts.store.getStepRun(run.id)).toEqual(run);
    expect(ts.store.stepRunsInStatus(['running']).map((r) => r.id)).toEqual([run.id]);
    ts.store.finishStepRun(run.id, { status: 'finished', outcome: 'exited', exit_code: 3, reason: null, ended_at: NOW });
    expect(ts.store.getStepRun(run.id)).toMatchObject({ status: 'finished', outcome: 'exited', exit_code: 3, ended_at: NOW });
    expect(ts.store.stepRunsInStatus(['running'])).toEqual([]);
    expect(() => ts.store.finishStepRun('missing', { status: 'failed', outcome: null, exit_code: null, reason: 'x', ended_at: NOW })).toThrow(/not found/);
  });

  it('a capability has at most one lease; release frees it; clear empties the table', () => {
    const ts = setup();
    const p = project('alpha');
    ts.store.insertProject(p);
    const a = task(p.id);
    const b = task(p.id);
    ts.store.insertTask(a);
    ts.store.insertTask(b);
    const runA = stepRun(a.id);
    const runB = stepRun(b.id);
    ts.store.insertStepRun(runA);
    ts.store.insertStepRun(runB);
    expect(ts.store.acquireLease({ capability: 'emu', task_id: a.id, step_run_id: runA.id, acquired_at: NOW })).toBe(true);
    expect(ts.store.acquireLease({ capability: 'emu', task_id: b.id, step_run_id: runB.id, acquired_at: NOW })).toBe(false);
    expect(ts.store.listLeases()).toEqual([{ capability: 'emu', task_id: a.id, step_run_id: runA.id, acquired_at: NOW }]);
    ts.store.releaseLease(runA.id);
    expect(ts.store.listLeases()).toEqual([]);
    expect(ts.store.acquireLease({ capability: 'emu', task_id: b.id, step_run_id: runB.id, acquired_at: NOW })).toBe(true);
    ts.store.clearLeases();
    expect(ts.store.listLeases()).toEqual([]);
  });

  it('capabilityLeasedByOtherProject sees only other Projects’ leases of the named capabilities', () => {
    const ts = setup();
    const alpha = project('alpha');
    const beta = project('beta');
    ts.store.insertProject(alpha);
    ts.store.insertProject(beta);
    const t = task(beta.id);
    ts.store.insertTask(t);
    const run = stepRun(t.id);
    ts.store.insertStepRun(run);
    ts.store.acquireLease({ capability: 'unity-editor', task_id: t.id, step_run_id: run.id, acquired_at: NOW });
    expect(ts.store.capabilityLeasedByOtherProject(alpha.id, ['unity-editor'])).toBe(true);
    expect(ts.store.capabilityLeasedByOtherProject(alpha.id, ['android-emulator'])).toBe(false);
    expect(ts.store.capabilityLeasedByOtherProject(alpha.id, [])).toBe(false);
    expect(ts.store.capabilityLeasedByOtherProject(beta.id, ['unity-editor'])).toBe(false);
  });

  it('round-trips contract versions, criteria, questions, sources and Intake messages (AD-21)', () => {
    const ts = setup();
    const p = project('alpha');
    ts.store.insertProject(p);
    const t = task(p.id);
    ts.store.insertTask(t);
    ts.store.updateTask(t.id, { task_no: 4, state: 'queued', updated_at: NOW });
    expect(ts.store.taskByNo(p.id, 4)?.id).toBe(t.id);

    expect(ts.store.latestContract(t.id)).toBeUndefined();
    ts.store.insertContract({ task_id: t.id, version: 1, goal: 'g1', depends_on: [], created_at: NOW });
    ts.store.insertContract({ task_id: t.id, version: 2, goal: 'g2', depends_on: [3], created_at: NOW });
    expect(ts.store.latestContract(t.id)).toEqual({ task_id: t.id, version: 2, goal: 'g2', depends_on: [3], created_at: NOW });
    expect(() => ts.store.insertContract({ task_id: t.id, version: 2, goal: 'again', depends_on: [], created_at: NOW })).toThrow(/UNIQUE|PRIMARY/);

    const criterion = { task_id: t.id, ac_no: 1, text: 'shows', required_evidence: 'screenshot' as const, infeasible_wanted: 'haptics', infeasible_proposal: 'log', status: 'active' as const };
    ts.store.saveCriterion(criterion);
    ts.store.saveCriterion({ ...criterion, ac_no: 2, infeasible_wanted: null, infeasible_proposal: null });
    ts.store.saveCriterion({ ...criterion, status: 'dropped' });
    expect(ts.store.criteriaOf(t.id).map((c) => [c.ac_no, c.status, c.infeasible_wanted])).toEqual([
      [1, 'dropped', 'haptics'],
      [2, 'active', null],
    ]);

    ts.store.insertQuestion({ task_id: t.id, q_no: 1, text: 'per exercise?', quick_answers: ['Yes', 'Not yet'], answer: null });
    ts.store.insertQuestion({ task_id: t.id, q_no: 2, text: 'colour?', quick_answers: [], answer: null });
    expect(ts.store.answerQuestion(t.id, 1, 'Not yet')).toBe(true);
    expect(ts.store.answerQuestion(t.id, 1, 'Yes')).toBe(false);
    ts.store.deleteOpenQuestions(t.id);
    expect(ts.store.questionsOf(t.id)).toEqual([{ task_id: t.id, q_no: 1, text: 'per exercise?', quick_answers: ['Yes', 'Not yet'], answer: 'Not yet' }]);

    const source = { project_id: p.id, path: '.antipod/inbox/a.yaml', blob_sha: 'b1', task_id: t.id, created_at: NOW };
    ts.store.insertContractSource(source);
    expect(() => ts.store.insertContractSource(source)).toThrow(/UNIQUE|PRIMARY/);
    expect(ts.store.getContractSource(p.id, source.path, 'b1')).toEqual(source);
    expect(ts.store.getContractSource(p.id, source.path, 'b2')).toBeUndefined();
    expect(ts.store.contractSourcesAt(p.id, source.path)).toEqual([source]);
    expect(ts.store.contractSourceOfTask(t.id)).toEqual(source);

    ts.store.insertIntakeMessage({ id: ulid(), task_id: t.id, sender: 'owner', text: 'add a timer', message_id: 9, at: NOW });
    ts.store.insertIntakeMessage({ id: ulid(), task_id: t.id, sender: 'bot', text: 'card', message_id: null, at: NOW });
    expect(ts.store.intakeMessagesOf(t.id).map((m) => [m.sender, m.text, m.message_id])).toEqual([
      ['owner', 'add a timer', 9],
      ['bot', 'card', null],
    ]);
  });

  it('round-trips interpretations: by id and by Stage, the payload as JSON, the status updated (spec 1-14c)', () => {
    const ts = setup();
    const p = project('training');
    ts.store.insertProject(p);
    const draft = task(p.id, { state: 'cancelled' });
    const target = task(p.id, { task_no: 9, state: 'stuck' });
    ts.store.insertTask(draft);
    ts.store.insertTask(target);
    const s = stage(draft.id, { role: 'intake' });
    ts.store.insertStage(s);
    const row = {
      id: ulid(),
      stage_id: s.id,
      draft_id: draft.id,
      project_id: p.id,
      kind: 'confirm' as const,
      target_task_id: target.id,
      payload: { instructions: [{ kind: 'cancel', task: 9 }], text: 'cancel #9' },
      contract_version: 2,
      status: 'pending' as const,
      created_at: NOW,
      updated_at: NOW,
    };
    ts.store.insertInterpretation(row);
    expect(ts.store.getInterpretation(row.id)).toEqual(row);
    expect(ts.store.interpretationOfStage(s.id)).toEqual(row);
    expect(ts.store.interpretationOfStage('other')).toBeUndefined();
    ts.store.setInterpretationStatus(row.id, 'confirmed', '2026-11-08T12:01:00.000Z');
    expect(ts.store.getInterpretation(row.id)).toMatchObject({ status: 'confirmed', updated_at: '2026-11-08T12:01:00.000Z' });
    expect(() => ts.store.setInterpretationStatus('missing', 'stale', NOW)).toThrow(/does not exist/);
  });
});
