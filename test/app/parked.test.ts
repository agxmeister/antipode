import { afterEach, describe, expect, it } from 'vitest';
import { TelegramMessenger } from '../../src/adapters/telegram/messenger.ts';
import { STALE_TAP_TOAST } from '../../src/adapters/telegram/poller.ts';
import { Parked } from '../../src/app/parked.ts';
import { ReadCommands } from '../../src/app/read-commands.ts';
import { Coordinator, type CoordinatorPolicy } from '../../src/core/coordinator/coordinator.ts';
import { writeDraft } from '../../src/core/coordinator/drafts.ts';
import { EffectExecutor } from '../../src/core/coordinator/effects.ts';
import type { EffectRow } from '../../src/core/domain/effects.ts';
import { ulid } from '../../src/core/domain/ids.ts';
import type { ParkedFinding } from '../../src/core/domain/loop.ts';
import type { Task } from '../../src/core/domain/task.ts';
import { fakeClock } from '../helpers/clock.ts';
import { OWNER_ID } from '../helpers/home.ts';
import { openTestStore, type TestStore } from '../helpers/store.ts';
import { CHAT_ID, fakeTelegram, tapUpdate, textUpdate } from '../helpers/telegram.ts';
import { insertProject, insertTask, NOW } from '../adapters/telegram/fixtures.ts';

const POLICY: CoordinatorPolicy = { limits: { iteration_budget: 5, undo_accept_ms: 10_000, undo_discard_ms: 60_000 }, roles: { intake: { retries: 0 } } };

let open: TestStore[] = [];
let messengers: TelegramMessenger[] = [];
afterEach(async () => {
  for (const m of messengers) await m.stop();
  for (const s of open) s.close();
  open = [];
  messengers = [];
});

type Markup = { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };

/** Real store, Coordinator, EffectExecutor and TelegramMessenger over the fake Telegram, with `/parked` and the Parking Lot buttons. */
function harness() {
  const ts = openTestStore();
  open.push(ts);
  const tg = fakeTelegram();
  const clock = fakeClock();
  const messenger = new TelegramMessenger({
    api: tg.api,
    store: ts.store,
    clock,
    config: () => ({ ownerId: OWNER_ID, staleAfterMs: 300_000, outboxRetries: 2, conflictDownAfterMs: 300_000 }),
    timeZone: 'UTC',
    setTimer: () => ({ cancel() {} }),
  });
  messengers.push(messenger);
  messenger.sender.start();
  const coordinator = new Coordinator({ store: ts.store, clock, policy: () => POLICY });
  const executor = new EffectExecutor(ts.store, clock);
  const started: string[] = [];
  executor.register('notify', (effect, row) => messenger.notify(effect, row));
  executor.register('start_stage', (effect) => {
    started.push(effect.task_id);
  });
  coordinator.onEffectsCommitted(() => executor.notify());
  const reply = (chatId: number, render: Parameters<TelegramMessenger['replyControl']>[1]) => messenger.replyControl(chatId, render);
  const reads = new ReadCommands({ store: ts.store, runner: { observe: () => undefined }, evidence: { evidenceOf: () => [] }, dataDir: '/nonexistent', clock, reply });
  for (const [command, handler] of reads.commands()) messenger.registerCommand(command, handler);
  const parked = new Parked({ store: ts.store, coordinator, repo: { mainSha: async () => 'sha-main' }, reply });
  for (const [command, definition] of parked.callbacks()) messenger.registerCallback(command, definition);
  const project = insertProject(ts.store, CHAT_ID, 'training');
  let updateId = 100;

  const settle = async (): Promise<void> => {
    await coordinator.idle();
    await executor.drain();
    await messenger.sender.idle();
  };

  const h = {
    ts,
    store: ts.store,
    tg,
    project,
    started,
    coordinator,
    settle,
    task(taskNo: number, state: Task['state'], overrides: Partial<Task> = {}): Task {
      return insertTask(ts.store, project.id, { task_no: taskNo, state, review_round: state === 'in_review' ? 1 : 0, title: `Task ${taskNo}`, ...overrides });
    },
    park(task: Task, notes: readonly string[]): ParkedFinding[] {
      const triage = ulid();
      ts.store.insertStage({ id: triage, task_id: task.id, role: 'triage', attempt: 1, status: 'succeeded', reason: null, created_at: NOW, started_at: NOW, ended_at: NOW });
      return ts.store.insertParkedFindings(task.id, triage, notes.map((note) => ({ criterion_id: 'AC1', note })), NOW);
    },
    async say(text: string): Promise<number> {
      updateId++;
      await messenger.poller.handleUpdate(textUpdate(updateId, text, { messageId: updateId }));
      await settle();
      return updateId;
    },
    async tap(messageId: number, label: string, options: { buttons?: Array<{ text: string; callback_data: string }> } = {}): Promise<void> {
      const button = (options.buttons ?? h.buttonsOf(messageId)).find((b) => b.text === label);
      if (button === undefined) throw new Error(`no button ${label} on message ${messageId}`);
      updateId++;
      await messenger.poller.handleUpdate(tapUpdate(updateId, button.callback_data, { messageId }));
      await settle();
    },
    buttonsOf(messageId: number): Array<{ text: string; callback_data: string }> {
      const markup = ts.store.rendersOfMessage(CHAT_ID, messageId).at(-1)?.payload.params['reply_markup'] as Markup | undefined;
      return (markup?.inline_keyboard ?? []).flat();
    },
    textOf(messageId: number): string {
      return String(ts.store.rendersOfMessage(CHAT_ID, messageId).at(-1)?.payload.params['text']);
    },
    /** The `/parked` messages sent so far: their message ids and texts. */
    listed(): Array<{ message: number; text: string }> {
      return ts.store
        .outboxOfChat(CHAT_ID)
        .filter((row) => row.kind === 'parked_finding' && row.payload.method === 'sendMessage')
        .map((row) => ({ message: row.sent_message_id!, text: String(row.payload.params['text']) }));
    },
    toast: () => tg.callsOf('answerCallbackQuery').at(-1)?.['text'],
    /** Sends the Review group of an `in_review` Task (its card only: no Evidence) and returns the card's message id. */
    async reviewCard(task: Task): Promise<number> {
      const effect = { kind: 'notify', notice_kind: 'review', task_id: task.id, payload: { round: task.review_round } } as const;
      const row: EffectRow = { effect_id: ulid(), task_id: task.id, kind: 'notify', effect, status: 'pending', error: null, created_at: NOW, finished_at: null };
      await messenger.notify(effect, row);
      await settle();
      return ts.store.outboxOfChat(CHAT_ID).find((r) => r.kind === 'review_card' && r.task_id === task.id)!.sent_message_id!;
    },
    counts(): { events: number; tasks: number; effects: number } {
      const n = (table: string) => (ts.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
      return { events: n('stage_events'), tasks: n('tasks'), effects: n('effects') };
    },
  };
  return h;
}

describe('/parked (CAP-33, spec 1-17)', () => {
  it('one silent message per open finding of every Task of the Project, cancelled included, task_no then P order; no Task state written', async () => {
    const h = harness();
    const t12 = h.task(12, 'cancelled');
    const t3 = h.task(3, 'released');
    const [a1, a2] = h.park(t12, ['timer text overlaps', 'gone']);
    h.park(t3, ['label is vague']);
    h.store.setParkedStatus(a2!.id, 'open', 'dismissed');
    const other = insertProject(h.store, -999, 'other');
    h.park(insertTask(h.store, other.id, { task_no: 1 }), ['elsewhere']);
    const before = h.counts();
    const command = await h.say('/parked');
    expect(h.listed().map((m) => m.text)).toEqual(['🅿️ P1 label is vague (from #3)', '🅿️ P1 timer text overlaps (from #12)']);
    for (const call of h.tg.callsOf('sendMessage')) expect(call).toMatchObject({ disable_notification: true, reply_parameters: { message_id: command } });
    expect(h.buttonsOf(h.listed()[1]!.message).map((b) => b.text)).toEqual(['→ Task', 'Dismiss']);
    expect(h.counts()).toEqual(before);
    expect(h.store.parkedFinding(a1!.id)?.status).toBe('open');
  });

  it('no open finding: Parking Lot is empty.', async () => {
    const h = harness();
    await h.say('/parked');
    expect(h.tg.callsOf('sendMessage').at(-1)).toMatchObject({ text: 'Parking Lot is empty.', disable_notification: true });
  });

  it('→ Task: the message reads → Drafting with no buttons, a draft starts Intake linked to the finding, the source Task is unchanged', async () => {
    const h = harness();
    const t12 = h.task(12, 'released');
    const [p1] = h.park(t12, ['timer text overlaps']);
    await h.say('/parked');
    const { message } = h.listed()[0]!;
    await h.tap(message, '→ Task');
    expect(h.textOf(message)).toBe('🅿️ P1 timer text overlaps (from #12)\n\n→ Drafting');
    expect(h.buttonsOf(message)).toEqual([]);
    const draft = h.store.draftOfFinding(p1!.id)!;
    expect(draft).toMatchObject({ state: 'draft', task_no: null, config_sha: 'sha-main' });
    expect(h.started).toEqual([draft.id]);
    expect(h.store.parkedFinding(p1!.id)?.status).toBe('promoted');
    expect(h.store.getTask(t12.id)?.state).toBe('released');
    expect(h.store.stageEventsOfTask(t12.id)).toEqual([]);
  });

  it('not drafted: the draft retired by its own Intake reads → Not drafted with → Task · Dismiss back, and the next /parked lists P1 again', async () => {
    const h = harness();
    const [p1] = h.park(h.task(12, 'released'), ['timer text overlaps']);
    await h.say('/parked');
    const { message } = h.listed()[0]!;
    await h.tap(message, '→ Task');
    const draft = h.store.draftOfFinding(p1!.id)!;
    await h.coordinator.applyEvent(draft.id, { type: 'stage_started', stage_id: draft.current_stage_id! });
    await h.coordinator.applyEvent(draft.id, { type: 'cancel', stage_id: draft.current_stage_id! });
    await h.settle();
    expect(h.textOf(message)).toBe('🅿️ P1 timer text overlaps (from #12)\n\n→ Not drafted');
    expect(h.buttonsOf(message).map((b) => b.text)).toEqual(['→ Task', 'Dismiss']);
    expect(h.store.parkedFinding(p1!.id)?.status).toBe('open');
    await h.say('/parked');
    expect(h.listed().slice(1).map((m) => m.text)).toEqual(['🅿️ P1 timer text overlaps (from #12)']);
    await h.tap(message, '→ Task');
    expect(h.textOf(message)).toBe('🅿️ P1 timer text overlaps (from #12)\n\n→ Drafting');
    expect(h.buttonsOf(message)).toEqual([]);
    expect(h.store.parkedFinding(p1!.id)?.status).toBe('promoted');
    expect(h.store.draftOfFinding(p1!.id)?.id).not.toBe(draft.id);
  });

  it('Intake retries exhausted on a first run: → Not drafted, and no Intake failure reply of any kind', async () => {
    const h = harness();
    const [p1] = h.park(h.task(12, 'released'), ['timer text overlaps']);
    await h.say('/parked');
    const { message } = h.listed()[0]!;
    await h.tap(message, '→ Task');
    const draft = h.store.draftOfFinding(p1!.id)!;
    await h.coordinator.applyEvent(draft.id, { type: 'stage_started', stage_id: draft.current_stage_id! });
    await h.coordinator.applyEvent(draft.id, { type: 'stage_failed', stage_id: draft.current_stage_id!, reason: 'crash' });
    await h.settle();
    expect(h.store.getTask(draft.id)?.state).toBe('cancelled');
    expect(h.store.effectsOfTask(draft.id).find((row) => (row.effect as { notice_kind?: string }).notice_kind === 'intake_failed')?.status).toBe('done');
    expect(h.textOf(message)).toBe('🅿️ P1 timer text overlaps (from #12)\n\n→ Not drafted');
    expect(h.buttonsOf(message).map((b) => b.text)).toEqual(['→ Task', 'Dismiss']);
    await h.tap(message, 'Dismiss');
    expect(h.textOf(message)).toBe('🅿️ P1 timer text overlaps (from #12)\n\nDismissed');
    expect(h.buttonsOf(message)).toEqual([]);
    expect(h.store.parkedFinding(p1!.id)?.status).toBe('dismissed');
    expect(h.store.outboxOfChat(CHAT_ID).filter((row) => row.kind === 'intake_failed' || row.kind === 'fail_ack')).toEqual([]);
    expect(h.tg.callsOf('setMessageReaction').filter((call) => JSON.stringify(call).includes('👎'))).toEqual([]);
  });

  it('a numbered promoted draft whose Owner-reply revision exhausts Intake retries gets the usual 👎 and reply', async () => {
    const h = harness();
    const [p1] = h.park(h.task(12, 'released'), ['timer text overlaps']);
    await h.say('/parked');
    await h.tap(h.listed()[0]!.message, '→ Task');
    const draft = h.store.draftOfFinding(p1!.id)!;
    const first = draft.current_stage_id!;
    await h.coordinator.applyEvent(draft.id, { type: 'stage_started', stage_id: first });
    await h.coordinator.applyEvent(draft.id, { type: 'draft_ready', stage_id: first }, (t) =>
      writeDraft(h.store, t.id, { title: 'Fit text', goal: 'fits', criteria: [{ text: 'fits', required_evidence: 'screenshot' }], questions: [] }, ['screenshot'], NOW),
    );
    const reply = await h.say('ok');
    await h.coordinator.applyEvent(draft.id, { type: 'draft_reply', text: 'make it bigger' }, (t) =>
      h.store.insertIntakeMessage({ id: ulid(), task_id: t.id, sender: 'owner', text: 'make it bigger', message_id: reply, at: NOW }),
    );
    const revision = h.store.getTask(draft.id)!.current_stage_id!;
    await h.coordinator.applyEvent(draft.id, { type: 'stage_started', stage_id: revision });
    await h.coordinator.applyEvent(draft.id, { type: 'stage_failed', stage_id: revision, reason: 'crash' });
    await h.settle();
    expect(h.store.getTask(draft.id)?.state).toBe('awaiting_approval');
    expect(h.tg.callsOf('setMessageReaction').at(-1)).toMatchObject({ message_id: reply, reaction: [{ type: 'emoji', emoji: '👎' }] });
    expect(h.store.outboxOfChat(CHAT_ID).filter((row) => row.kind === 'fail_ack').map((row) => row.payload.params['reply_parameters'])).toEqual([
      expect.objectContaining({ message_id: reply }),
    ]);
  });

  it('Dismiss: the message reads Dismissed with no buttons; the row is kept and the next /parked omits it', async () => {
    const h = harness();
    const [, p2] = h.park(h.task(12, 'released'), ['a', 'b']);
    await h.say('/parked');
    const second = h.listed()[1]!.message;
    await h.tap(second, 'Dismiss');
    expect(h.textOf(second)).toBe('🅿️ P2 b (from #12)\n\nDismissed');
    expect(h.buttonsOf(second)).toEqual([]);
    expect(h.store.parkedFinding(p2!.id)?.status).toBe('dismissed');
    await h.say('/parked');
    expect(h.listed().slice(2).map((m) => m.text)).toEqual(['🅿️ P1 a (from #12)']);
  });

  it('a stale tap toasts P1 is promoted now. and redraws the message to → Drafted #n', async () => {
    const h = harness();
    const [p1] = h.park(h.task(12, 'released'), ['timer text overlaps']);
    await h.say('/parked');
    await h.say('/parked');
    const [first, second] = h.listed();
    const oldButtons = h.buttonsOf(first!.message);
    await h.tap(second!.message, '→ Task');
    h.store.updateTask(h.store.draftOfFinding(p1!.id)!.id, { task_no: 15, updated_at: NOW });
    await h.tap(first!.message, '→ Task', { buttons: oldButtons });
    expect(h.toast()).toBe('P1 is promoted now.');
    expect(h.textOf(first!.message)).toBe('🅿️ P1 timer text overlaps (from #12)\n\n→ Drafted #15');
    expect(h.buttonsOf(first!.message)).toEqual([]);
    await h.tap(first!.message, 'Dismiss', { buttons: oldButtons });
    expect(h.toast()).toBe('P1 is promoted now.');
    expect(h.store.tasksInStates(['draft'])).toHaveLength(1);
  });

  it('a stale Dismiss on a dismissed finding toasts P1 is dismissed now.', async () => {
    const h = harness();
    h.park(h.task(12, 'released'), ['a']);
    await h.say('/parked');
    const { message } = h.listed()[0]!;
    const oldButtons = h.buttonsOf(message);
    await h.tap(message, 'Dismiss');
    await h.tap(message, '→ Task', { buttons: oldButtons });
    expect(h.toast()).toBe('P1 is dismissed now.');
    expect(h.textOf(message)).toBe('🅿️ P1 a (from #12)\n\nDismissed');
  });
});

describe('the Review card Parking Lot buttons (spec 1-17)', () => {
  it('🅿️ P1 → Task: the line reads → Drafting, the P1 button goes, row 1 stays; the Task stays in Review', async () => {
    const h = harness();
    const t12 = h.task(12, 'in_review');
    const [p1] = h.park(t12, ['timer text overlaps', 'label is vague']);
    const card = await h.reviewCard(t12);
    expect(h.buttonsOf(card).map((b) => b.text)).toEqual(['Accept', 'Request changes', '🅿️ P1 → Task', '🅿️ P2 → Task']);
    await h.tap(card, '🅿️ P1 → Task');
    expect(h.textOf(card).split('\n').slice(-2)).toEqual(['🅿️ P1 timer text overlaps → Drafting', '🅿️ P2 label is vague']);
    expect(h.buttonsOf(card).map((b) => b.text)).toEqual(['Accept', 'Request changes', '🅿️ P2 → Task']);
    expect(h.store.parkedFinding(p1!.id)?.status).toBe('promoted');
    expect(h.store.getTask(t12.id)).toMatchObject({ state: 'in_review', review_round: 1 });
    // The card itself is never edited as a /parked message.
    expect(h.store.outboxOfChat(CHAT_ID).filter((row) => row.kind === 'parked_finding')).toEqual([]);
  });

  it('a stale card button: P1 promoted from /parked meanwhile toasts and redraws the card', async () => {
    const h = harness();
    const t12 = h.task(12, 'in_review');
    h.park(t12, ['timer text overlaps']);
    const card = await h.reviewCard(t12);
    const oldButtons = h.buttonsOf(card);
    await h.say('/parked');
    await h.tap(h.listed()[0]!.message, '→ Task');
    expect(h.buttonsOf(card).map((b) => b.text)).toEqual(['Accept', 'Request changes']);
    await h.tap(card, '🅿️ P1 → Task', { buttons: oldButtons });
    expect(h.toast()).toBe('P1 is promoted now.');
    expect(h.textOf(card).split('\n').at(-1)).toBe('🅿️ P1 timer text overlaps → Drafting');
    expect(h.store.tasksInStates(['draft'])).toHaveLength(1);
  });

  it('🅿️ Parked (3) → sends the three open findings of that Task only', async () => {
    const h = harness();
    const t12 = h.task(12, 'in_review');
    h.park(t12, ['a', 'b', 'c']);
    h.park(h.task(3, 'released'), ['elsewhere']);
    const card = await h.reviewCard(t12);
    await h.tap(card, '🅿️ Parked (3) →');
    expect(h.listed().map((m) => m.text)).toEqual(['🅿️ P1 a (from #12)', '🅿️ P2 b (from #12)', '🅿️ P3 c (from #12)']);
    for (const call of h.tg.callsOf('sendMessage').slice(-3)) expect(call).toMatchObject({ reply_parameters: { message_id: card } });
  });

  it('after Accept the card buttons answer as a stale Review; P1 stays in /parked', async () => {
    const h = harness();
    const t12 = h.task(12, 'in_review');
    h.park(t12, ['timer text overlaps']);
    const card = await h.reviewCard(t12);
    const buttons = h.buttonsOf(card);
    h.store.updateTask(t12.id, { state: 'accept_pending', updated_at: NOW });
    await h.tap(card, '🅿️ P1 → Task', { buttons });
    expect(h.toast()).toBe(STALE_TAP_TOAST);
    expect(h.store.tasksInStates(['draft'])).toEqual([]);
    await h.say('/parked');
    expect(h.listed().map((m) => m.text)).toEqual(['🅿️ P1 timer text overlaps (from #12)']);
  });
});
