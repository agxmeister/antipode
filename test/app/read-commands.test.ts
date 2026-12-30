import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteEvidenceStore } from '../../src/adapters/sqlite/evidence-store.ts';
import { CONTROL_REPLY, TASK_CANDIDATES } from '../../src/adapters/telegram/cards/controls.ts';
import { evidenceCaption } from '../../src/adapters/telegram/cards/evidence-media.ts';
import { COST_REPLY } from '../../src/adapters/telegram/cards/cost.ts';
import { EVIDENCE_ARCHIVE, LOG_FILE, LOG_REPLY, PEEK_REPLY, REVIEW_ARCHIVE, STATUS_REPLY } from '../../src/adapters/telegram/cards/read-replies.ts';
import { TelegramMessenger } from '../../src/adapters/telegram/messenger.ts';
import { ReadCommands } from '../../src/app/read-commands.ts';
import type { EvidenceRow } from '../../src/core/domain/evidence.ts';
import { ulid } from '../../src/core/domain/ids.ts';
import type { Stage } from '../../src/core/domain/stage.ts';
import type { StepRun } from '../../src/core/domain/step.ts';
import type { Task } from '../../src/core/domain/task.ts';
import type { StageObservation } from '../../src/core/ports/agent-runner.ts';
import { fakeClock } from '../helpers/clock.ts';
import { createTempHome, OWNER_ID } from '../helpers/home.ts';
import { openTestStore, type TestStore } from '../helpers/store.ts';
import { CHAT_ID, fakeTelegram, tapUpdate, textUpdate } from '../helpers/telegram.ts';
import { insertProject, insertTask, NOW } from '../adapters/telegram/fixtures.ts';

let open: TestStore[] = [];
let messengers: TelegramMessenger[] = [];
afterEach(async () => {
  for (const m of messengers) await m.stop();
  for (const s of open) s.close();
  open = [];
  messengers = [];
});

type Markup = { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
const MIN = 60_000;

function at(offsetMs: number): string {
  return new Date(Date.parse(NOW) + offsetMs).toISOString();
}

/** Real store and TelegramMessenger over the fake Telegram; a scripted `observe`. No Coordinator: the commands never need one. */
function harness() {
  const ts = openTestStore();
  open.push(ts);
  const tg = fakeTelegram();
  const clock = fakeClock();
  const dataDir = join(createTempHome().root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const evidence = new SqliteEvidenceStore(ts.db, dataDir);
  const messenger = new TelegramMessenger({
    api: tg.api,
    store: ts.store,
    clock,
    config: () => ({ ownerId: OWNER_ID, staleAfterMs: 300_000, outboxRetries: 2, conflictDownAfterMs: 300_000 }),
    timeZone: 'UTC',
    setTimer: () => ({ cancel() {} }),
    evidence,
    dataDir,
  });
  messengers.push(messenger);
  messenger.sender.start();
  const observed = new Map<string, StageObservation>();
  const reads = new ReadCommands({
    store: ts.store,
    runner: { observe: (stageId) => observed.get(stageId) },
    evidence,
    dataDir,
    clock,
    reply: (chatId, render) => messenger.replyControl(chatId, render),
  });
  for (const [command, handler] of reads.commands()) messenger.registerCommand(command, handler);
  for (const [command, definition] of reads.callbacks()) messenger.registerCallback(command, definition);
  const project = insertProject(ts.store, CHAT_ID, 'training');
  let updateId = 100;

  const h = {
    ts,
    store: ts.store,
    tg,
    clock,
    dataDir,
    evidence,
    observed,
    project,
    task(taskNo: number, state: Task['state'], overrides: Partial<Task> = {}): Task {
      return insertTask(ts.store, project.id, { task_no: taskNo, state, review_round: 0, title: `Task ${taskNo}`, ...overrides });
    },
    /** A Stage of `task`; `current` makes it the Task's current Stage. */
    stage(task: Task, overrides: Partial<Stage> = {}, current = false): Stage {
      const stage: Stage = { id: ulid(), task_id: task.id, role: 'implementer', attempt: 1, status: 'running', reason: null, created_at: NOW, started_at: NOW, ended_at: null, ...overrides };
      ts.store.insertStage(stage);
      if (current) ts.store.updateTask(task.id, { current_stage_id: stage.id, updated_at: task.updated_at });
      return stage;
    },
    stepRun(task: Task, stageId: string | null, overrides: Partial<StepRun> = {}): StepRun {
      const run: StepRun = { id: ulid(), task_id: task.id, stage_id: stageId, step: 'build', runner: 'host', status: 'finished', outcome: 'exited', exit_code: 0, reason: null, started_at: NOW, ended_at: NOW, ...overrides };
      ts.store.insertStepRun(run);
      return run;
    },
    /** Writes `name` under the run's `ANTIPOD_OUT`, with mtime `ageMs` before the fake now. */
    outFile(run: StepRun, name: string, ageMs: number): string {
      const path = join(dataDir, 'steps', run.id, 'out', name);
      mkdirSync(join(path, '..'), { recursive: true });
      writeFileSync(path, 'x');
      const mtime = (clock.now().getTime() - ageMs) / 1000;
      utimesSync(path, mtime, mtime);
      return path;
    },
    evidenceRow(task: Task, overrides: Partial<EvidenceRow> = {}): EvidenceRow {
      const id = ulid();
      const row: EvidenceRow = {
        id, task_id: task.id, round: 1, criterion_id: 'AC1', kind: 'screenshot', path: `evidence/training/${task.task_no}/r1/${id}.png`, bytes: 3,
        degraded: null, before_of: null, caption: 'the timer starts', stage_id: null, superseded: false, created_at: NOW, ...overrides,
      };
      evidence.insertEvidence(row);
      return row;
    },
    /** Records a card message of `task` (as the sender would), returning its message id. */
    card(task: Task, messageId: number, kind = 'draft_card', chatId = CHAT_ID): number {
      ts.store.insertTelegramMessage({ chat_id: chatId, message_id: messageId, task_id: task.id, round: null, kind });
      return messageId;
    },
    async say(text: string, options: { replyTo?: number; date?: number } = {}): Promise<number> {
      updateId++;
      await messenger.poller.handleUpdate(
        textUpdate(updateId, text, { messageId: updateId, ...(options.replyTo === undefined ? {} : { replyTo: options.replyTo }), ...(options.date === undefined ? {} : { date: options.date }) }),
      );
      await messenger.sender.idle();
      return updateId;
    },
    async tap(messageId: number, label: string): Promise<void> {
      const button = h.buttonsOf(messageId).find((b) => b.text === label);
      if (button === undefined) throw new Error(`no button ${label} on message ${messageId}`);
      updateId++;
      await messenger.poller.handleUpdate(tapUpdate(updateId, button.callback_data, { messageId }));
      await messenger.sender.idle();
    },
    buttonsOf(messageId: number): Array<{ text: string; callback_data: string }> {
      const markup = ts.store.rendersOfMessage(CHAT_ID, messageId).at(-1)?.payload.params['reply_markup'] as Markup | undefined;
      return (markup?.inline_keyboard ?? []).flat();
    },
    /** Every outbox row of the chat, in sequence order. */
    rows: () => ts.store.outboxOfChat(CHAT_ID),
    last: () => ts.store.outboxOfChat(CHAT_ID).at(-1)!,
    /** The last text reply: its text, kind, and the message it answered; asserts it was silent. */
    lastText(): { text: string; kind: string; replyTo: unknown } {
      const row = ts.store
        .outboxOfChat(CHAT_ID)
        .filter((r) => r.payload.method === 'sendMessage')
        .at(-1)!;
      const text = String(row.payload.params['text']);
      const call = tg.callsOf('sendMessage').filter((c) => c['text'] === text).at(-1)!;
      expect(call['disable_notification']).toBe(true);
      return { text, kind: row.kind, replyTo: (call['reply_parameters'] as { message_id: number } | undefined)?.message_id };
    },
    /** A cost sample of a finished Stage of `task` (the meter's row, written directly). */
    costSample(task: Task, role: string, inputTokens: number, durationMs: number, share: number | null, createdAt = NOW): void {
      const stage = h.stage(task, { role, status: 'succeeded', created_at: createdAt });
      ts.store.insertCostSample({
        stage_id: stage.id,
        task_id: task.id,
        project_id: task.project_id,
        role,
        input_tokens: inputTokens,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        cost_usd: null,
        duration_ms: durationMs,
        share,
        weekly_share: share,
        created_at: createdAt,
      });
    },
    counts(): { events: number; effects: number } {
      const events = (ts.db.prepare('SELECT COUNT(*) AS n FROM stage_events').get() as { n: number }).n;
      const effects = (ts.db.prepare('SELECT COUNT(*) AS n FROM effects').get() as { n: number }).n;
      return { events, effects };
    },
  };
  return h;
}

describe('/peek (spec 1-15)', () => {
  it('Peek reply: /peek replying to #21 card shows the newest closed out/ png with the caption', async () => {
    const h = harness();
    const t = h.task(21, 'implementing', { budget_used: 2, budget_limit: 5 });
    const stage = h.stage(t, {}, true);
    const older = h.stepRun(t, stage.id, { started_at: at(-10 * MIN) });
    h.outFile(older, 'old.png', 60_000);
    const newest = h.stepRun(t, stage.id, { started_at: at(-1 * MIN) });
    const shown = h.outFile(newest, 'renders/hinge.png', 10_000);
    h.outFile(newest, 'half-written.png', 500);
    h.outFile(newest, 'notes.txt', 5_000);
    h.observed.set(stage.id, { last_text: '\n  adding fillet  \nto the hinge', elapsed_ms: 6 * MIN + 30_000 });
    const card = h.card(t, 500);
    const cmd = await h.say('/peek', { replyTo: card });
    const row = h.last();
    expect(row.kind).toBe(PEEK_REPLY);
    expect(row.payload.method).toBe('sendPhoto');
    expect(row.payload.params['photo']).toEqual({ file_path: shown });
    expect(row.payload.params['caption']).toBe('Implementer · adding fillet · lap 2/5 · 6 min');
    const call = h.tg.callsOf('sendPhoto').at(-1)!;
    expect(call).toMatchObject({ reply_parameters: { message_id: cmd }, disable_notification: true });
  });

  it('Peek no visuals: no out/ file and no Evidence sends the same line as text', async () => {
    const h = harness();
    const t = h.task(21, 'implementing', { budget_used: 2, budget_limit: 5 });
    const stage = h.stage(t, {}, true);
    h.observed.set(stage.id, { last_text: 'adding fillet', elapsed_ms: 6 * MIN });
    const cmd = await h.say('/peek', { replyTo: h.card(t, 500) });
    expect(h.lastText()).toEqual({ text: 'Implementer · adding fillet · lap 2/5 · 6 min', kind: PEEK_REPLY, replyTo: cmd });
  });

  it('falls back to the newest current visual Evidence row, and without observe to the state words and started_at', async () => {
    const h = harness();
    const t = h.task(21, 'evidencing', { budget_used: 1, budget_limit: 5, review_round: 1 });
    h.stage(t, { role: 'evidence-producer', started_at: at(-3 * MIN) }, true);
    h.evidenceRow(t, { round: 2, kind: 'screencast', path: 'evidence/training/21/r2/v.mp4' });
    h.evidenceRow(t, { round: 2, kind: 'test_result', path: 'evidence/training/21/r2/log.txt' });
    h.evidenceRow(t, { round: 1, kind: 'screenshot' });
    await h.say('/peek 21');
    const row = h.last();
    expect(row.payload.method).toBe('sendVideo');
    expect(row.payload.params['video']).toEqual({ file_path: join(h.dataDir, 'evidence/training/21/r2/v.mp4') });
    expect(row.payload.params['caption']).toBe('Evidence producer · collecting Evidence · lap 1/5 · 3 min');
  });

  it('skips out/ files Telegram would refuse: empty, a gif, an image over 10 MB', async () => {
    const h = harness();
    const t = h.task(21, 'implementing', { budget_used: 2, budget_limit: 5 });
    const stage = h.stage(t, {}, true);
    const run = h.stepRun(t, stage.id);
    const fallback = h.outFile(run, 'ok.png', 60_000);
    h.outFile(run, 'anim.gif', 10_000);
    const empty = h.outFile(run, 'empty.png', 9_000);
    writeFileSync(empty, '');
    const big = h.outFile(run, 'big.jpg', 8_000);
    writeFileSync(big, Buffer.alloc(10 * 1024 * 1024 + 1));
    for (const path of [empty, big]) {
      const mtime = (h.clock.now().getTime() - 8_000) / 1000;
      utimesSync(path, mtime, mtime);
    }
    await h.say('/peek 21');
    expect(h.last().payload.params['photo']).toEqual({ file_path: fallback });
  });

  it('a reply to an unnumbered draft card counts as no target', async () => {
    const h = harness();
    const draft = insertTask(h.store, h.project.id, { task_no: null, state: 'draft' });
    const card = h.card(draft, 600);
    let cmd = await h.say('/peek', { replyTo: card });
    expect(h.lastText()).toEqual({ text: 'Nothing running.', kind: CONTROL_REPLY, replyTo: cmd });
    cmd = await h.say('/log', { replyTo: card });
    expect(h.lastText()).toEqual({ text: 'No Stage logs yet.', kind: CONTROL_REPLY, replyTo: cmd });
    const t = h.task(9, 'released', { review_round: 1, title: 'One' });
    cmd = await h.say('/evidence', { replyTo: card });
    expect(h.lastText()).toEqual({ text: '<b>#9 · One</b>', kind: REVIEW_ARCHIVE, replyTo: cmd });
    expect(h.last().task_id).toBe(t.id);
    expect(h.rows().some((r) => String(r.payload.params['text'] ?? r.payload.params['caption']).includes('#null'))).toBe(false);
  });

  it('candidates and Next up come from the command\'s Project only', async () => {
    const h = harness();
    const other = insertProject(h.store, -100_999, 'unity');
    insertTask(h.store, other.id, { task_no: 1, state: 'implementing' });
    insertTask(h.store, other.id, { task_no: 2, state: 'queued' });
    insertTask(h.store, other.id, { task_no: 3, state: 'released', review_round: 1 });
    const staged = insertTask(h.store, other.id, { task_no: 4, state: 'queued', review_round: 0 });
    h.stage(staged, { status: 'succeeded', ended_at: NOW });
    await h.say('/peek');
    expect(h.lastText().text).toBe('Nothing running.');
    await h.say('/evidence');
    expect(h.lastText().text).toBe('No Evidence yet.');
    await h.say('/log');
    expect(h.lastText().text).toBe('No Stage logs yet.');
  });

  it('Peek not running: /peek 21 on a queued Task', async () => {
    const h = harness();
    h.task(21, 'queued');
    const cmd = await h.say('/peek 21');
    expect(h.lastText()).toEqual({ text: '#21 is queued — nothing to peek.', kind: CONTROL_REPLY, replyTo: cmd });
  });

  it('Peek none: Nothing running. Next up: #22, or Nothing running. with nothing queued', async () => {
    const h = harness();
    h.task(20, 'released');
    let cmd = await h.say('/peek');
    expect(h.lastText()).toEqual({ text: 'Nothing running.', kind: CONTROL_REPLY, replyTo: cmd });
    h.task(23, 'queued', { created_at: at(1000) });
    h.task(22, 'queued');
    cmd = await h.say('/peek');
    expect(h.lastText()).toEqual({ text: 'Nothing running. Next up: #22', kind: CONTROL_REPLY, replyTo: cmd });
  });

  it('Peek two: Which Task? lists #14 then #12; a tap peeks that Task as a reply to the Which Task? message', async () => {
    const h = harness();
    const t12 = h.task(12, 'implementing', { budget_used: 1 });
    h.stage(t12, { started_at: at(-2 * MIN) }, true);
    const t14 = h.task(14, 'testing');
    h.stage(t14, { role: 'test' }, true);
    const cmd = await h.say('/peek');
    const which = h.lastText();
    expect(which).toEqual({ text: 'Which Task?', kind: TASK_CANDIDATES, replyTo: cmd });
    const whichId = h.last().sent_message_id!;
    expect(h.buttonsOf(whichId).map((b) => b.text)).toEqual(['#14 Task 14', '#12 Task 12']);
    await h.tap(whichId, '#12 Task 12');
    expect(h.lastText()).toEqual({ text: 'Implementer · being implemented · lap 1/5 · 2 min', kind: PEEK_REPLY, replyTo: whichId });
    // The button carries no state: a tap on a Task that moved on still answers.
    h.store.updateTask(t12.id, { state: 'in_review', updated_at: NOW });
    await h.tap(whichId, '#12 Task 12');
    expect(h.lastText()).toEqual({ text: '#12 is ready for review — nothing to peek.', kind: CONTROL_REPLY, replyTo: whichId });
  });

  it('Peek stale: a /peek sent more than 5 min before handling gets no reply', async () => {
    const h = harness();
    const t = h.task(21, 'implementing');
    h.stage(t, {}, true);
    h.clock.advance(6 * MIN);
    await h.say('/peek 21');
    expect(h.rows()).toEqual([]);
  });
});

describe('/status (spec 1-15)', () => {
  it('Status: four blocks, the Needs you line linked to its card, Elsewhere for the other bound Projects', async () => {
    const h = harness();
    const t12 = h.task(12, 'in_review', { title: 'Rest timer' });
    h.task(14, 'implementing', { title: 'Dark mode' });
    h.task(15, 'queued', { title: 'Export CSV' });
    h.task(9, 'released', { title: 'Haptics' });
    h.task(10, 'discard_pending', { title: 'Dropped' });
    h.task(16, 'paused', { title: 'Sync' });
    insertTask(h.store, h.project.id, { task_no: null, state: 'draft' });
    h.card(t12, 700, 'review_card');
    const unity = insertProject(h.store, -100_999, 'unity');
    insertTask(h.store, unity.id, { task_no: 1, state: 'implementing' });
    insertTask(h.store, unity.id, { task_no: 2, state: 'queued' });
    insertProject(h.store, -100_998, 'openSCAD');
    insertProject(h.store, null, 'unbound');
    const cmd = await h.say('/status');
    const reply = h.lastText();
    expect(reply.kind).toBe(STATUS_REPLY);
    expect(reply.replyTo).toBe(cmd);
    expect(reply.text).toBe(
      [
        '<b>Needs you</b>',
        '<a href="https://t.me/c/123/700">❓ #12 Rest timer · ready for review</a>',
        '',
        '<b>Running</b>',
        '⏳ #14 Dark mode · being implemented (lap 1/5)',
        '',
        '<b>Queued</b>',
        '⏳ #15 Export CSV · queued',
        '⏸ #16 Sync · paused',
        '',
        '<b>Done</b>',
        '📦 #9 Haptics · released',
        '',
        'Elsewhere: Unity 1 running · OpenSCAD idle',
      ].join('\n'),
    );
  });

  it('Status says why each Task waits, and shows the lap from implementing to verifying (CAP-15, AD-11)', async () => {
    const h = harness();
    const dep = h.task(1, 'implementing', { budget_used: 2, budget_limit: 5 });
    const merged = h.task(2, 'release_failed');
    const later = h.task(3, 'verifying', { budget_used: 6, budget_limit: 7, waiting_reason: 'usage_window' });
    const blocked = h.task(4, 'waiting_on_dependencies');
    for (const on of [later, merged, dep]) h.store.insertDependency(blocked.id, on.id);
    const freed = h.task(5, 'waiting_on_dependencies');
    h.store.insertDependency(freed.id, merged.id);
    h.task(6, 'queued', { waiting_reason: 'usage_window' });
    h.task(7, 'queued', { waiting_reason: 'concurrency' });
    h.task(8, 'queued', { waiting_reason: 'open_reviews' });
    h.task(9, 'queued', { waiting_reason: 'bootstrap' });
    h.task(10, 'queued', { waiting_reason: 'capability' });
    h.task(11, 'queued', { waiting_reason: 'paused' });
    h.task(12, 'integrating', { waiting_reason: 'usage_window' });
    // Open Reviews count across Projects.
    const unity = insertProject(h.store, null, 'unity');
    insertTask(h.store, unity.id, { task_no: 1, state: 'in_review' });
    insertTask(h.store, unity.id, { task_no: 2, state: 'accept_pending' });
    await h.say('/status');
    const lines = h.lastText().text.split('\n');
    expect(lines.slice(lines.indexOf('<b>Running</b>'))).toEqual([
      '<b>Running</b>',
      '⏳ #1 Task 1 · being implemented (lap 2/5)',
      '⏳ #3 Task 3 · checking Evidence (lap 6/7) · waiting for usage window',
      '⏳ #12 Task 12 · being merged · waiting for usage window',
      '',
      '<b>Queued</b>',
      '⏳ #4 Task 4 · queued · after #1, #3',
      '⏳ #5 Task 5 · queued',
      '⏳ #6 Task 6 · queued · waiting for usage window',
      '⏳ #7 Task 7 · queued · waiting for a free slot',
      '⏳ #8 Task 8 · queued · waiting on 2 open Reviews',
      '⏳ #9 Task 9 · queued · waiting for the bootstrap Review',
      '⏳ #10 Task 10 · queued · waiting for a tool another Project is using',
      '⏳ #11 Task 11 · queued · Project paused',
    ]);
  });

  it('Status counts one open Review in the singular, and drops the reason once none is left', async () => {
    const h = harness();
    h.task(8, 'queued', { waiting_reason: 'open_reviews' });
    await h.say('/status');
    expect(h.lastText().text).toBe('<b>Queued</b>\n⏳ #8 Task 8 · queued');
    h.task(9, 'in_review');
    await h.say('/status');
    expect(h.lastText().text).toContain('⏳ #8 Task 8 · queued · waiting on 1 open Review');
    expect(h.lastText().text).not.toContain('Reviews');
  });

  it('Status empty: no numbered Task', async () => {
    const h = harness();
    insertTask(h.store, h.project.id, { task_no: null, state: 'draft' });
    const cmd = await h.say('/status');
    expect(h.lastText()).toEqual({ text: 'No Tasks yet. Send a request to start one.', kind: STATUS_REPLY, replyTo: cmd });
  });

  it('Done lists the last 5 by updated_at, newest first', async () => {
    const h = harness();
    for (let n = 1; n <= 7; n++) h.task(n, n % 2 === 0 ? 'cancelled' : 'released', { updated_at: at(n * 1000) });
    await h.say('/status');
    const lines = h.lastText().text.split('\n');
    expect(lines).toEqual(['<b>Done</b>', '📦 #7 Task 7 · released', '❌ #6 Task 6 · cancelled', '📦 #5 Task 5 · released', '❌ #4 Task 4 · cancelled', '📦 #3 Task 3 · released']);
  });
});

describe('/evidence (spec 1-15)', () => {
  it('Evidence: /evidence 9 resends the round-2 media with their captions, then the card text with no buttons', async () => {
    const h = harness();
    const t = h.task(9, 'released', { review_round: 2, title: 'Rest timer' });
    h.store.insertContract({ task_id: t.id, version: 1, goal: 'Add a rest timer.', depends_on: [], created_at: NOW });
    h.store.saveCriterion({ task_id: t.id, ac_no: 1, text: 'timer starts', required_evidence: 'screenshot', infeasible_wanted: null, infeasible_proposal: null, status: 'active' });
    h.store.saveCriterion({ task_id: t.id, ac_no: 2, text: 'default 90 s', required_evidence: 'screencast', infeasible_wanted: null, infeasible_proposal: null, status: 'active' });
    h.evidenceRow(t, { round: 1, caption: 'round one' });
    const ac2 = h.evidenceRow(t, { round: 2, criterion_id: 'AC2', kind: 'screencast', path: 'evidence/training/9/r2/v.mp4', caption: 'ninety seconds' });
    const ac1 = h.evidenceRow(t, { round: 2, criterion_id: 'AC1', caption: 'timer starts' });
    h.evidenceRow(t, { round: 2, criterion_id: 'AC1', caption: 'superseded', superseded: true });
    const cmd = await h.say('/evidence 9');
    const rows = h.rows();
    expect(rows.map((r) => [r.kind, r.payload.method])).toEqual([
      [EVIDENCE_ARCHIVE, 'sendPhoto'],
      [EVIDENCE_ARCHIVE, 'sendVideo'],
      [REVIEW_ARCHIVE, 'sendMessage'],
    ]);
    expect(rows.map((r) => r.payload.params['caption'] ?? null).slice(0, 2)).toEqual([evidenceCaption(9, ac1), evidenceCaption(9, ac2)]);
    // One group: consecutive sequence numbers, queued directly (no effect).
    expect(rows.map((r) => r.sequence - rows[0]!.sequence)).toEqual([0, 1, 2]);
    expect(rows.every((r) => r.effect_id === null)).toBe(true);
    const card = rows[2]!;
    expect(card.payload.params['reply_markup']).toBeUndefined();
    expect(card.payload.params['text']).toBe('<b>#9 · Rest timer</b>\n\nAdd a rest timer.\n\nAC1 ✅ AC2 ✅');
    for (const call of [...h.tg.callsOf('sendPhoto'), ...h.tg.callsOf('sendVideo'), ...h.tg.callsOf('sendMessage')]) {
      expect(call).toMatchObject({ reply_parameters: { message_id: cmd }, disable_notification: true });
    }
    // Archive rows never become the Task's card.
    expect(h.store.latestCardOfTask(t.id)).toBeUndefined();
  });

  it('Evidence none: /evidence 15 on round 0; /evidence with no candidate', async () => {
    const h = harness();
    h.task(15, 'queued');
    let cmd = await h.say('/evidence 15');
    expect(h.lastText()).toEqual({ text: '#15 has no Evidence yet.', kind: CONTROL_REPLY, replyTo: cmd });
    cmd = await h.say('/evidence');
    expect(h.lastText()).toEqual({ text: 'No Evidence yet.', kind: CONTROL_REPLY, replyTo: cmd });
  });

  it('with one candidate it is used; with two, a tap resends that Task as a reply to Which Task?', async () => {
    const h = harness();
    const t = h.task(9, 'released', { review_round: 1, title: 'One' });
    await h.say('/evidence');
    expect(h.lastText().text).toBe('<b>#9 · One</b>');
    h.task(11, 'in_review', { review_round: 1, title: 'Two' });
    await h.say('/evidence');
    const whichId = h.last().sent_message_id!;
    expect(h.buttonsOf(whichId).map((b) => b.text)).toEqual(['#11 Two', '#9 One']);
    await h.tap(whichId, '#9 One');
    expect(h.lastText()).toEqual({ text: '<b>#9 · One</b>', kind: REVIEW_ARCHIVE, replyTo: whichId });
    expect(h.last().task_id).toBe(t.id);
  });
});

describe('/log (spec 1-15)', () => {
  it('Log: title, one line per attempt oldest first, then the files that exist', async () => {
    const h = harness();
    const t = h.task(12, 'validating', { title: 'Rest timer' });
    const impl = h.stage(t, { status: 'succeeded', created_at: at(0), started_at: at(0), ended_at: at(5 * MIN + 10_000) });
    h.stage(t, { role: 'test', status: 'failed', reason: 'exit', created_at: at(6 * MIN), started_at: at(6 * MIN), ended_at: at(6 * MIN + 30_000) });
    h.stage(t, { role: 'implementer', attempt: 2, status: 'cancelled', reason: 'pause', created_at: at(7 * MIN), started_at: at(7 * MIN), ended_at: at(8 * MIN) });
    const live = h.stage(t, { role: 'validator', status: 'running', created_at: at(9 * MIN), started_at: null }, true);
    h.clock.advance(12 * MIN);
    mkdirSync(join(h.dataDir, 'stages'), { recursive: true });
    writeFileSync(join(h.dataDir, 'stages', `${impl.id}.jsonl`), '{}\n');
    writeFileSync(join(h.dataDir, 'stages', `${live.id}.jsonl`), '');
    const build = h.stepRun(t, impl.id, { step: 'build', started_at: at(MIN) });
    mkdirSync(join(h.dataDir, 'steps', build.id), { recursive: true });
    writeFileSync(join(h.dataDir, 'steps', build.id, 'log'), 'built\n');
    h.stepRun(t, impl.id, { step: 'evidence', started_at: at(2 * MIN) }); // no log file: not attached
    const testRun = h.stepRun(t, null, { step: 'test', started_at: at(6 * MIN + 1000) });
    mkdirSync(join(h.dataDir, 'steps', testRun.id), { recursive: true });
    writeFileSync(join(h.dataDir, 'steps', testRun.id, 'log'), 'failing\n');
    const cmd = await h.say('/log 12');
    const rows = h.rows();
    expect(rows.map((r) => r.kind)).toEqual([LOG_REPLY, LOG_FILE, LOG_FILE, LOG_FILE]);
    expect(rows[0]!.payload.params['text']).toBe(
      ['<b>#12 · Rest timer</b> · Stage log', 'Implementer · done · ~5 min', 'Test · failed: exit · &lt;1 min', 'Implementer · cancelled · ~1 min', 'Validator · running · ~3 min'].join('\n'),
    );
    expect(rows.slice(1).map((r) => [r.payload.method, r.payload.params['caption'], r.payload.params['document']])).toEqual([
      ['sendDocument', 'Implementer · attempt 1', { file_path: join(h.dataDir, 'stages', `${impl.id}.jsonl`) }],
      ['sendDocument', 'build log', { file_path: join(h.dataDir, 'steps', build.id, 'log') }],
      ['sendDocument', 'test log', { file_path: join(h.dataDir, 'steps', testRun.id, 'log') }],
    ]);
    for (const call of [...h.tg.callsOf('sendMessage'), ...h.tg.callsOf('sendDocument')]) {
      expect(call).toMatchObject({ reply_parameters: { message_id: cmd }, disable_notification: true });
    }
  });

  it('the transcript of a Stage cut off by a restart is told apart from its relaunch, which keeps the attempt (AD-18)', async () => {
    const h = harness();
    const t = h.task(12, 'validating');
    const cut = h.stage(t, { status: 'failed', reason: 'restart', created_at: at(0), ended_at: at(MIN) });
    const again = h.stage(t, { status: 'succeeded', created_at: at(MIN), ended_at: at(2 * MIN) });
    mkdirSync(join(h.dataDir, 'stages'), { recursive: true });
    for (const stage of [cut, again]) writeFileSync(join(h.dataDir, 'stages', `${stage.id}.jsonl`), '{}\n');
    await h.say('/log 12');
    expect(h.rows().slice(1).map((r) => r.payload.params['caption'])).toEqual(['Implementer · attempt 1 · restart', 'Implementer · attempt 1']);
  });

  it('Unknown: /log 99 names the Project; /log with no Stage anywhere', async () => {
    const h = harness();
    h.task(12, 'queued');
    let cmd = await h.say('/log 99');
    expect(h.lastText()).toEqual({ text: 'No Task #99 in Training.', kind: CONTROL_REPLY, replyTo: cmd });
    cmd = await h.say('/log');
    expect(h.lastText()).toEqual({ text: 'No Stage logs yet.', kind: CONTROL_REPLY, replyTo: cmd });
  });

  it('Unknown applies to /peek and /evidence too', async () => {
    const h = harness();
    await h.say('/peek 99');
    expect(h.lastText().text).toBe('No Task #99 in Training.');
    await h.say('/evidence #x1');
    expect(h.lastText().text).toBe('No Task #x1 in Training.');
  });
});

describe('/cost (spec 1-16)', () => {
  it('/cost: two Tasks with samples → This window, By Task, This Project', async () => {
    const h = harness();
    const a = h.task(12, 'in_review', { title: 'Rest timer' });
    const b = h.task(14, 'implementing', { title: 'Hinge' });
    h.costSample(a, 'implementer', 30_000, 10 * MIN, 3);
    h.costSample(a, 'validator', 8_000, 4 * MIN, 1, at(MIN));
    h.costSample(b, 'implementer', 2_000, 30_000, null, at(2 * MIN));
    h.ts.store.insertUsageSample({
      id: ulid(),
      five_hour_utilization: 42,
      five_hour_resets_at: '2026-11-08T14:20:00.000Z',
      weekly_utilization: 10,
      weekly_resets_at: '2026-11-12T00:00:00.000Z',
      source: 'reading',
      taken_at: NOW,
    });
    const cmd = await h.say('/cost');
    expect(h.lastText()).toEqual({
      text: [
        '<b>This window</b>',
        '42% used · resets ~14:20',
        '',
        '<b>By Task</b>',
        '#12 Rest timer · ~38k tok · ~14 min · 4% window',
        '#14 Hinge · ~2k tok · <1 min · — window',
        '',
        '<b>This Project</b>',
        '~40k tok · ~15 min · 4% window',
      ].join('\n'),
      kind: COST_REPLY,
      replyTo: cmd,
    });
    // Once that window has reset, the sample says nothing about the current one (retro R15).
    h.clock.advance(Date.parse('2026-11-08T14:20:00.000Z') - Date.parse(NOW));
    await h.say('/cost');
    expect(h.lastText().text.split('\n').slice(0, 2)).toEqual(['<b>This window</b>', '—']);
  });

  it('/cost 12 and a reply to its card: the title line and one role line per Stage sample, oldest first', async () => {
    const h = harness();
    const t = h.task(12, 'in_review', { title: 'Rest timer' });
    h.costSample(t, 'implementer', 30_000, 10 * MIN, 3);
    h.costSample(t, 'validator', 8_000, 4 * MIN, null, at(MIN));
    h.costSample(t, 'evidence-producer', 500, 20_000, 1, at(2 * MIN));
    const expected = [
      '<b>#12 · Rest timer</b> · ~39k tok · ~14 min · 4% window',
      'Implementer · ~30k tok · ~10 min · 3% window',
      'Validator · ~8k tok · ~4 min · — window',
      'Evidence producer · ~500 tok · <1 min · 1% window',
    ].join('\n');
    let cmd = await h.say('/cost 12');
    expect(h.lastText()).toEqual({ text: expected, kind: COST_REPLY, replyTo: cmd });
    cmd = await h.say('/cost', { replyTo: h.card(t, 500, 'review_card') });
    expect(h.lastText()).toEqual({ text: expected, kind: COST_REPLY, replyTo: cmd });
  });

  it('/cost empty: no samples in the Project, or none for the Task; an unknown number names the Project', async () => {
    const h = harness();
    h.task(12, 'queued');
    let cmd = await h.say('/cost');
    expect(h.lastText()).toEqual({ text: 'No usage recorded yet.', kind: COST_REPLY, replyTo: cmd });
    cmd = await h.say('/cost #12');
    expect(h.lastText()).toEqual({ text: 'No usage recorded yet.', kind: COST_REPLY, replyTo: cmd });
    cmd = await h.say('/cost 99');
    expect(h.lastText()).toEqual({ text: 'No Task #99 in Training.', kind: CONTROL_REPLY, replyTo: cmd });
  });

  it('/cost writes no stage_events or effects row and changes no Task', async () => {
    const h = harness();
    const t = h.task(12, 'in_review');
    h.costSample(t, 'implementer', 30_000, 10 * MIN, 3);
    const before = h.counts();
    for (const text of ['/cost', '/cost 12', '/cost 99']) await h.say(text);
    expect(h.counts()).toEqual(before);
    expect(h.store.getTask(t.id)).toMatchObject({ state: 'in_review' });
  });
});

describe('read-only (spec 1-15 Never)', () => {
  it('no command writes a stage_events or effects row, and no reply becomes a Task card', async () => {
    const h = harness();
    const t = h.task(12, 'implementing', { review_round: 1 });
    const stage = h.stage(t, {}, true);
    h.evidenceRow(t);
    const before = h.counts();
    const card = h.card(t, 500, 'review_card');
    for (const text of ['/peek', '/peek 12', '/status', '/evidence 12', '/evidence', '/log 12', '/log']) await h.say(text);
    await h.say('/peek', { replyTo: card });
    h.task(14, 'testing');
    await h.say('/peek');
    await h.tap(h.last().sent_message_id!, '#12 Task 12');
    expect(h.counts()).toEqual(before);
    expect(h.store.latestCardOfTask(t.id)).toMatchObject({ message_id: 500 });
    expect(h.store.getTask(t.id)).toMatchObject({ state: 'implementing', current_stage_id: stage.id });
    expect(h.rows().every((r) => !r.kind.endsWith('_card') && r.status === 'sent')).toBe(true);
  });
});
