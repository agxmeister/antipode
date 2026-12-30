import { afterEach, describe, expect, it } from 'vitest';
import { CONTROL_REPLY } from '../../src/adapters/telegram/cards/controls.ts';
import { DISCARD_PENDING_LINE, DISCARD_REPLY, UNDO } from '../../src/adapters/telegram/cards/draft-card.ts';
import { stateToast } from '../../src/adapters/telegram/poller.ts';
import type { OutboxRow } from '../../src/core/domain/telegram.ts';
import { CANCELLED_LINE, PAUSED_LINE } from '../../src/adapters/telegram/cards/review.ts';
import { TelegramMessenger } from '../../src/adapters/telegram/messenger.ts';
import { Controls, resolveTarget, type ControlsOptions } from '../../src/app/controls.ts';
import { Coordinator, type CoordinatorPolicy } from '../../src/core/coordinator/coordinator.ts';
import { EffectExecutor } from '../../src/core/coordinator/effects.ts';
import type { EffectRow } from '../../src/core/domain/effects.ts';
import { ulid } from '../../src/core/domain/ids.ts';
import type { Task } from '../../src/core/domain/task.ts';
import { fakeClock } from '../helpers/clock.ts';
import { OWNER_ID } from '../helpers/home.ts';
import { openTestStore, type TestStore } from '../helpers/store.ts';
import { CHAT_ID, fakeTelegram, tapUpdate, textUpdate, type FakeTelegram } from '../helpers/telegram.ts';
import { insertProject, insertTask, NOW } from '../adapters/telegram/fixtures.ts';

const POLICY: CoordinatorPolicy = {
  limits: { iteration_budget: 5, undo_accept_ms: 10_000, undo_discard_ms: 60_000 },
  roles: {},
};

let open: TestStore[] = [];
let messengers: TelegramMessenger[] = [];
afterEach(async () => {
  for (const m of messengers) await m.stop();
  for (const s of open) s.close();
  open = [];
  messengers = [];
});

type Markup = { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };

/** Real store, Coordinator, EffectExecutor and TelegramMessenger over the fake Telegram; Stage effects are stubbed. */
function harness(wrap?: (coordinator: Coordinator, store: TestStore['store']) => ControlsOptions['coordinator']) {
  const ts = openTestStore();
  open.push(ts);
  const tg: FakeTelegram = fakeTelegram();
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
  const cancelledStages: string[] = [];
  executor.register('notify', (effect, row) => messenger.notify(effect, row));
  executor.register('retire_card', (effect, row) => messenger.retireCard(effect, row));
  executor.register('cancel_stage', (effect) => {
    cancelledStages.push(effect.stage_id);
  });
  for (const kind of ['start_stage', 'run_test_step', 'integrate', 'remove_worktree', 'delete_branch', 'commit_contract', 'prepare_branch', 'run_release'] as const) {
    executor.register(kind, () => {});
  }
  coordinator.onEffectsCommitted(() => executor.notify());
  const controls = new Controls({ store: ts.store, coordinator: wrap === undefined ? coordinator : wrap(coordinator, ts.store), reply: (chatId, render) => messenger.replyControl(chatId, render) });
  for (const [command, handler] of controls.commands()) messenger.registerCommand(command, handler);
  for (const [command, definition] of controls.callbacks()) messenger.registerCallback(command, definition);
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
    clock,
    coordinator,
    project,
    cancelledStages,
    settle,
    task(taskNo: number, state: Task['state'], overrides: Partial<Task> = {}): Task {
      return insertTask(ts.store, project.id, { task_no: taskNo, state, review_round: 0, title: `Task ${taskNo}`, ...overrides });
    },
    get: (id: string): Task => ts.store.getTask(id)!,
    /** Sends Owner text (a command), waits for everything it caused, and returns the command's message id. */
    async say(text: string, replyTo?: number): Promise<number> {
      updateId++;
      await messenger.poller.handleUpdate(textUpdate(updateId, text, { messageId: updateId, ...(replyTo === undefined ? {} : { replyTo }) }));
      await settle();
      return updateId;
    },
    /** Taps the button labelled `label` on the message `messageId`. */
    async tap(messageId: number, label: string): Promise<void> {
      const button = h.buttonsOf(messageId).find((b) => b.text === label);
      if (button === undefined) throw new Error(`no button ${label} on message ${messageId}`);
      updateId++;
      await messenger.poller.handleUpdate(tapUpdate(updateId, button.callback_data, { messageId }));
      await settle();
    },
    /** The current keyboard of a sent message: from its send, or its latest edit. */
    buttonsOf(messageId: number): Array<{ text: string; callback_data: string }> {
      const renders = ts.store.rendersOfMessage(CHAT_ID, messageId);
      const markup = renders.at(-1)?.payload.params['reply_markup'] as Markup | undefined;
      return (markup?.inline_keyboard ?? []).flat();
    },
    /** The last message sent, with its id. */
    lastSent(): { text: string; params: Record<string, unknown>; messageId: number; rows: string[][] } {
      const row = ts.store
        .outboxOfChat(CHAT_ID)
        .filter((r) => r.payload.method === 'sendMessage')
        .at(-1)!;
      const markup = row.payload.params['reply_markup'] as Markup | undefined;
      return {
        text: String(row.payload.params['text']),
        params: h.tg.callsOf('sendMessage').at(-1)!,
        messageId: row.sent_message_id!,
        rows: (markup?.inline_keyboard ?? []).map((r) => r.map((b) => b.text)),
      };
    },
    lastEdit: (): Record<string, unknown> => h.tg.callsOf('editMessageText').at(-1)!,
    lastToast: (): unknown => h.tg.callsOf('answerCallbackQuery').at(-1)?.['text'],
    /** Sends a Task's Review card (round 1) as the Coordinator's `review` notice would. */
    async reviewCard(task: Task): Promise<number> {
      ts.store.insertContract({ task_id: task.id, version: 1, goal: 'Add a rest timer.', depends_on: [], created_at: NOW });
      await h.notify(task, 'review', { round: 1 });
      return ts.store.outboxOfChat(CHAT_ID).filter((r) => r.kind === 'review_card').at(-1)!.sent_message_id!;
    },
    async notify(task: Task, noticeKind: string, payload: Record<string, unknown>): Promise<void> {
      const effect = { kind: 'notify', notice_kind: noticeKind, task_id: task.id, payload } as const;
      const row: EffectRow = { effect_id: ulid(), task_id: task.id, kind: 'notify', effect, status: 'pending', error: null, created_at: NOW, finished_at: null };
      await messenger.notify(effect, row);
      await messenger.sender.idle();
    },
    /** A reply to `messageId`, silent. */
    expectReply(text: string, messageId: number): void {
      const row = ts.store
        .outboxOfChat(CHAT_ID)
        .filter((r) => r.kind === CONTROL_REPLY)
        .at(-1)!;
      expect(row.payload.params['text']).toBe(text);
      const sent = h.tg.callsOf('sendMessage').filter((call) => call['text'] === text).at(-1);
      expect(sent).toMatchObject({ reply_parameters: { message_id: messageId }, disable_notification: true });
    },
  };
  return h;
}

describe('Owner controls: the I/O matrix (spec 1-14)', () => {
  it('Pause by reply: /pause replying to #12 Review card pauses it, the card reads ⏸ Paused by you without buttons', async () => {
    const h = harness();
    const t = h.task(12, 'in_review', { review_round: 1 });
    const card = await h.reviewCard(t);
    const cmd = await h.say('/pause', card);
    expect(h.get(t.id)).toMatchObject({ state: 'paused', resume_state: 'in_review' });
    expect(h.lastEdit()).toMatchObject({ message_id: card, reply_markup: { inline_keyboard: [] } });
    expect(String(h.lastEdit()['text']).endsWith(`\n\n${PAUSED_LINE}`)).toBe(true);
    h.expectReply('⏸ #12 paused', cmd);
    expect(h.project.paused_at).toBeNull();
    expect(h.store.getProject(h.project.id)!.paused_at).toBeNull();

    // `/resume` as a reply to the same card restores it (existing `restore`).
    const resume = await h.say('/resume', card);
    expect(h.get(t.id).state).toBe('in_review');
    expect(h.lastEdit()).toMatchObject({ message_id: card });
    expect(h.buttonsOf(card).map((b) => b.text)).toEqual(['Accept', 'Request changes']);
    h.expectReply('▶️ #12 resumed', resume);
  });

  it('Pause by id: /pause 12 on an implementing Task cancels its Stage and pauses it', async () => {
    const h = harness();
    const stageId = ulid();
    const t = h.task(12, 'implementing');
    h.store.insertStage({ id: stageId, task_id: t.id, role: 'implementer', attempt: 1, status: 'running', reason: null, created_at: NOW, started_at: NOW, ended_at: null });
    h.store.updateTask(t.id, { current_stage_id: stageId, updated_at: NOW });
    const cmd = await h.say('/pause 12');
    expect(h.get(t.id)).toMatchObject({ state: 'paused', resume_state: 'implementing', current_stage_id: null });
    expect(h.store.getStage(stageId)).toMatchObject({ status: 'cancelled', reason: 'pause' });
    expect(h.cancelledStages).toEqual([stageId]);
    h.expectReply('⏸ #12 paused', cmd);
    // `#12` is accepted too, and the event is a plain pause (no `by`).
    const pause = h.store.stageEventsOfTask(t.id).find((e) => e.event_type === 'pause')!;
    expect(JSON.parse(pause.payload)).toEqual({ type: 'pause' });
  });

  it('Resume single: /resume 12 on a Task paused from stuck sends a new Stuck card', async () => {
    const h = harness();
    const t = h.task(12, 'paused', { resume_state: 'stuck', stuck_reason: 'criterion 2 contradicts jump height' });
    const cmd = await h.say('/resume #12');
    expect(h.get(t.id).state).toBe('stuck');
    const stuck = h.store.outboxOfChat(CHAT_ID).filter((r) => r.kind === 'stuck_card');
    expect(stuck).toHaveLength(1);
    expect(String(stuck[0]!.payload.params['text'])).toContain('criterion 2 contradicts jump height');
    h.expectReply('▶️ #12 resumed', cmd);
  });

  it('Cancel: /cancel 12 → Cancel Task cancels it, keeps the Branch, edits the message to Cancelled', async () => {
    const h = harness();
    const t = h.task(12, 'queued');
    const cmd = await h.say('/cancel 12');
    const confirm = h.lastSent();
    expect(confirm.text).toBe('Cancel #12? The Branch is kept.');
    expect(confirm.rows).toEqual([['Cancel Task', 'Keep']]);
    expect(confirm.params).toMatchObject({ reply_parameters: { message_id: cmd }, disable_notification: true });
    expect(h.get(t.id).state).toBe('queued');
    await h.tap(confirm.messageId, 'Cancel Task');
    expect(h.get(t.id).state).toBe('cancelled');
    expect(h.lastEdit()).toMatchObject({ message_id: confirm.messageId, text: 'Cancelled', reply_markup: { inline_keyboard: [] } });
    expect(h.lastToast()).toBe('Cancelled.');
    expect(h.store.effectsOfTask(t.id).map((r) => r.kind)).not.toContain('delete_branch');
  });

  it('Cancel single: /cancel with one cancellable numbered Task asks to confirm it; unnumbered, revising, discarded, Integration and terminal Tasks never match', async () => {
    const h = harness();
    h.task(10, 'released');
    h.task(11, 'cancelled');
    insertTask(h.store, h.project.id, { task_no: null, state: 'awaiting_approval' });
    h.task(13, 'draft');
    h.task(15, 'discard_pending');
    h.task(16, 'integrating');
    h.task(17, 'merged');
    h.task(18, 'release_failed');
    h.task(19, 'paused', { resume_state: 'integrating' });
    h.task(12, 'stuck', { stuck_reason: 'x' });
    const cmd = await h.say('/cancel');
    expect(h.lastSent().text).toBe('Cancel #12? The Branch is kept.');
    expect(h.lastSent().params).toMatchObject({ reply_parameters: { message_id: cmd } });
  });

  it('Cancel candidates: Which Task? with #14 then #12, one per row; a tap turns it into the confirmation in place', async () => {
    const h = harness();
    const t12 = h.task(12, 'implementing', { title: 'Rest timer' });
    const t14 = h.task(14, 'queued', { title: 'Dark mode' });
    const cmd = await h.say('/cancel');
    const which = h.lastSent();
    expect(which.text).toBe('Which Task?');
    expect(which.rows).toEqual([['#14 Dark mode'], ['#12 Rest timer']]);
    expect(which.params).toMatchObject({ reply_parameters: { message_id: cmd }, disable_notification: true });
    await h.tap(which.messageId, '#14 Dark mode');
    expect(h.lastEdit()).toMatchObject({ message_id: which.messageId, text: 'Cancel #14? The Branch is kept.' });
    expect(h.buttonsOf(which.messageId).map((b) => b.text)).toEqual(['Cancel Task', 'Keep']);
    await h.tap(which.messageId, 'Cancel Task');
    expect(h.get(t14.id).state).toBe('cancelled');
    expect(h.get(t12.id).state).toBe('implementing');
    expect(h.lastEdit()).toMatchObject({ message_id: which.messageId, text: 'Cancelled' });
  });

  it('Unknown id: /pause 99 replies No Task #99 in Training.', async () => {
    const h = harness();
    h.task(12, 'implementing');
    const cmd = await h.say('/pause 99');
    h.expectReply('No Task #99 in Training.', cmd);
    expect(h.store.getProject(h.project.id)!.paused_at).toBeNull();
  });

  it('Wrong state: /resume 12 on a running Task replies #12 is being implemented now.', async () => {
    const h = harness();
    const t = h.task(12, 'implementing');
    const cmd = await h.say('/resume 12');
    h.expectReply('#12 is being implemented now.', cmd);
    expect(h.store.stageEventsOfTask(t.id)).toEqual([]);
  });

  it('Nothing matches: /cancel with no non-terminal Task replies Nothing to cancel.', async () => {
    const h = harness();
    h.task(12, 'released');
    const cmd = await h.say('/cancel');
    h.expectReply('Nothing to cancel.', cmd);
  });

  it('Project pause: /pause with no reply or argument sets paused_at and pauses every active Task; again, the same reply', async () => {
    const h = harness();
    const t12 = h.task(12, 'implementing');
    const t14 = h.task(14, 'queued');
    const done = h.task(9, 'released');
    const cmd = await h.say('/pause');
    const pausedAt = h.store.getProject(h.project.id)!.paused_at;
    expect(pausedAt).toBe(h.clock.now().toISOString());
    expect([h.get(t12.id).state, h.get(t14.id).state, h.get(done.id).state]).toEqual(['paused', 'paused', 'released']);
    expect(JSON.parse(h.store.stageEventsOfTask(t12.id).at(-1)!.payload)).toEqual({ type: 'pause', by: 'project' });
    h.expectReply('⏸ Training paused', cmd);
    h.clock.advance(5_000);
    const again = await h.say('/pause');
    h.expectReply('⏸ Training paused', again);
    expect(h.store.getProject(h.project.id)!.paused_at).toBe(pausedAt);
  });

  it('Project resume: clears paused_at, resumes the Tasks Project pause paused, not one paused before it', async () => {
    const h = harness();
    const t9 = h.task(9, 'queued');
    const t12 = h.task(12, 'implementing');
    const t14 = h.task(14, 'queued');
    await h.say('/pause 9');
    h.clock.advance(1_000);
    await h.say('/pause');
    expect([t9, t12, t14].map((t) => h.get(t.id).state)).toEqual(['paused', 'paused', 'paused']);
    h.clock.advance(1_000);
    const cmd = await h.say('/resume');
    expect(h.store.getProject(h.project.id)!.paused_at).toBeNull();
    expect(h.get(t9.id).state).toBe('paused');
    expect(h.get(t12.id).state).toBe('implementing');
    expect(h.get(t14.id).state).toBe('queued');
    expect(JSON.parse(h.store.stageEventsOfTask(t12.id).at(-1)!.payload)).toEqual({ type: 'resume', by: 'project' });
    h.expectReply('▶️ Training resumed', cmd);
  });
});

describe('Owner controls: edges (spec 1-14 Tasks)', () => {
  it('/pause foo names no Task: No Task #foo in Training., and the Project is not paused', async () => {
    const h = harness();
    const t = h.task(12, 'implementing');
    const cmd = await h.say('/pause foo');
    h.expectReply('No Task #foo in Training.', cmd);
    expect(h.store.getProject(h.project.id)!.paused_at).toBeNull();
    expect(h.get(t.id).state).toBe('implementing');
  });

  it('nine cancellable Tasks show eight candidates, newest first', async () => {
    const h = harness();
    for (let n = 1; n <= 9; n++) h.task(n, 'queued', { title: `Task ${n}` });
    await h.say('/cancel');
    expect(h.lastSent().rows).toEqual([9, 8, 7, 6, 5, 4, 3, 2].map((n) => [`#${n} Task ${n}`]));
  });

  it('pausing a stuck Task closes its Stuck card with ⏸ Paused by you', async () => {
    const h = harness();
    const t = h.task(12, 'stuck', { stuck_reason: 'needs the Owner' });
    await h.notify(t, 'stuck_card', { reason: 'needs the Owner' });
    const card = h.store.outboxOfChat(CHAT_ID).find((r) => r.kind === 'stuck_card')!.sent_message_id!;
    const cmd = await h.say('/pause', card);
    expect(h.get(t.id).state).toBe('paused');
    expect(h.lastEdit()).toMatchObject({ message_id: card, reply_markup: { inline_keyboard: [] } });
    expect(String(h.lastEdit()['text']).endsWith('⏸ Paused by you')).toBe(true);
    h.expectReply('⏸ #12 paused', cmd);
  });

  it('a Task paused one by one after a Project pause stays paused on Project /resume', async () => {
    const h = harness();
    const t12 = h.task(12, 'implementing');
    await h.say('/pause');
    h.clock.advance(1_000);
    // Queued after the Project pause (approved later), then paused one by one.
    const t15 = h.task(15, 'queued');
    await h.say('/pause 15');
    h.clock.advance(1_000);
    await h.say('/resume');
    expect(h.get(t12.id).state).toBe('implementing');
    expect(h.get(t15.id).state).toBe('paused');
  });

  it('cancelling a Task in review, and one paused from review, edits its Review card to Cancelled · branch kept', async () => {
    for (const pausedFirst of [false, true]) {
      const h = harness();
      const t = h.task(12, 'in_review', { review_round: 1 });
      const card = await h.reviewCard(t);
      if (pausedFirst) await h.say('/pause 12');
      await h.say('/cancel', card);
      await h.tap(h.lastSent().messageId, 'Cancel Task');
      expect(h.get(t.id).state).toBe('cancelled');
      const edit = h.tg.callsOf('editMessageText').filter((e) => e['message_id'] === card).at(-1)!;
      expect(edit).toMatchObject({ reply_markup: { inline_keyboard: [] } });
      expect(String(edit['text']).endsWith(`\n\n${CANCELLED_LINE}`)).toBe(true);
      expect(String(edit['text'])).not.toContain(PAUSED_LINE);
    }
  });

  it('Keep edits the confirmation to Kept; a later tap on a stale button gets where the Task is now and loses its buttons', async () => {
    const h = harness();
    const t = h.task(12, 'queued');
    await h.say('/cancel 12');
    const first = h.lastSent().messageId;
    const firstButtons = h.buttonsOf(first);
    await h.tap(first, 'Keep');
    expect(h.lastEdit()).toMatchObject({ message_id: first, text: 'Kept', reply_markup: { inline_keyboard: [] } });
    expect(h.get(t.id).state).toBe('queued');

    // A second confirmation is cancelled; the first's old `Keep` (bound to the /cancel states) is stale now.
    await h.say('/cancel 12');
    await h.tap(h.lastSent().messageId, 'Cancel Task');
    expect(h.get(t.id).state).toBe('cancelled');
    const keep = firstButtons.find((b) => b.text === 'Keep')!;
    await messengers[0]!.poller.handleUpdate(tapUpdate(999, keep.callback_data, { messageId: first }));
    await h.settle();
    expect(h.lastToast()).toBe('#12 is cancelled now.');
  });

  it('a candidate tap on a Task cancelled meanwhile gets the state toast', async () => {
    const h = harness();
    const t12 = h.task(12, 'queued');
    h.task(14, 'queued');
    await h.say('/cancel');
    const which = h.lastSent().messageId;
    await h.coordinator.cancelTask(t12.id);
    await h.settle();
    await h.tap(which, '#12 Task 12');
    expect(h.lastToast()).toBe('#12 is cancelled now.');
    // The other candidate keeps a working button (retro R12).
    expect(h.lastEdit()).toMatchObject({ message_id: which, text: 'Which Task?' });
    expect(h.buttonsOf(which).map((b) => b.text)).toEqual(['#14 Task 14']);
    await h.tap(which, '#14 Task 14');
    expect(h.lastEdit()).toMatchObject({ message_id: which, text: 'Cancel #14? The Branch is kept.' });
  });

  it('a stale candidate tap on a message that already asks about another Task leaves that question alone', async () => {
    const h = harness();
    const t12 = h.task(12, 'queued');
    h.task(14, 'queued');
    await h.say('/cancel');
    const which = h.lastSent().messageId;
    const old12 = h.buttonsOf(which).find((b) => b.text === '#12 Task 12')!;
    await h.tap(which, '#14 Task 14');
    await h.coordinator.cancelTask(t12.id);
    await h.settle();
    await messengers[0]!.poller.handleUpdate(tapUpdate(998, old12.callback_data, { messageId: which }));
    await h.settle();
    expect(h.lastToast()).toBe('#12 is cancelled now.');
    expect(h.buttonsOf(which).map((b) => b.text)).toEqual(['Cancel Task', 'Keep']);
  });

  it('a stale candidate tap with nothing left to cancel says so', async () => {
    const h = harness();
    const again = h.task(15, 'queued');
    const more = h.task(16, 'queued');
    await h.say('/cancel');
    const second = h.lastSent().messageId;
    await h.coordinator.cancelTask(again.id);
    await h.coordinator.cancelTask(more.id);
    await h.settle();
    await h.tap(second, '#15 Task 15');
    expect(h.lastEdit()).toMatchObject({ message_id: second, text: 'Nothing to cancel.', reply_markup: { inline_keyboard: [] } });
  });

  it('refused events: /pause and /resume reply with the re-read state; a refused Cancel Task gets the state toast and no Cancelled edit', async () => {
    const refused = { applied: false as const, ignored: 'invalid' as const };
    const h = harness((coordinator, store) => ({
      pauseProject: (id) => coordinator.pauseProject(id),
      resumeProject: (id) => coordinator.resumeProject(id),
      // The Task moved on before the Coordinator saw the command.
      pauseTask: async (id) => {
        store.updateTask(id, { state: 'testing', updated_at: NOW });
        return refused;
      },
      resumeTask: async (id) => {
        store.updateTask(id, { state: 'in_review', updated_at: NOW });
        return refused;
      },
      cancelTask: async () => refused,
      applyEvent: (id, event) => coordinator.applyEvent(id, event),
    }));
    const a = h.task(12, 'implementing');
    const pause = await h.say('/pause 12');
    h.expectReply('#12 is being tested now.', pause);
    const b = h.task(14, 'paused', { resume_state: 'queued' });
    const resume = await h.say('/resume 14');
    h.expectReply('#14 is ready for review now.', resume);

    await h.say('/cancel 12');
    const confirm = h.lastSent().messageId;
    const edits = h.tg.callsOf('editMessageText').length;
    await h.tap(confirm, 'Cancel Task');
    expect(h.lastToast()).toBe('#12 is being tested now.');
    expect(h.tg.callsOf('editMessageText').slice(edits).map((e) => e['text'])).not.toContain('Cancelled');
    expect([h.get(a.id).state, h.get(b.id).state]).toEqual(['testing', 'in_review']);
  });

  it('Project /pause edits an in_review Task card to ⏸ Paused by you and Project /resume restores its buttons', async () => {
    const h = harness();
    const t = h.task(12, 'in_review', { review_round: 1 });
    const card = await h.reviewCard(t);
    await h.say('/pause');
    expect(h.get(t.id).state).toBe('paused');
    expect(h.lastEdit()).toMatchObject({ message_id: card, reply_markup: { inline_keyboard: [] } });
    expect(String(h.lastEdit()['text']).endsWith(`\n\n${PAUSED_LINE}`)).toBe(true);
    await h.say('/resume');
    expect(h.get(t.id).state).toBe('in_review');
    expect(h.lastEdit()).toMatchObject({ message_id: card });
    expect(String(h.lastEdit()['text'])).not.toContain(PAUSED_LINE);
    expect(h.buttonsOf(card).map((b) => b.text)).toEqual(['Accept', 'Request changes']);
  });

  it('Project /pause closes a stuck Task Stuck card and Project /resume sends a new one', async () => {
    const h = harness();
    const t = h.task(12, 'stuck', { stuck_reason: 'needs the Owner' });
    await h.notify(t, 'stuck_card', { reason: 'needs the Owner' });
    const card = h.store.outboxOfChat(CHAT_ID).find((r) => r.kind === 'stuck_card')!.sent_message_id!;
    await h.say('/pause');
    expect(h.get(t.id).state).toBe('paused');
    expect(h.lastEdit()).toMatchObject({ message_id: card, reply_markup: { inline_keyboard: [] } });
    expect(String(h.lastEdit()['text']).endsWith('⏸ Paused by you')).toBe(true);
    await h.say('/resume');
    expect(h.get(t.id).state).toBe('stuck');
    const sends = h.store.outboxOfChat(CHAT_ID).filter((r) => r.kind === 'stuck_card' && r.payload.method === 'sendMessage');
    expect(sends).toHaveLength(2);
    expect(sends[1]!.sent_message_id).not.toBe(card);
    expect(String(sends[1]!.payload.params['text'])).toContain('needs the Owner');
  });

  it('a command never runs Intake (AD-9): no Stage is started by a control', async () => {
    const h = harness();
    const t = h.task(12, 'queued');
    await h.say('/pause 12');
    await h.say('/resume 12');
    await h.say('/cancel 12');
    expect(h.store.stagesOfTask(t.id)).toEqual([]);
  });

  it('resolveTarget: a reply to a bot message about a Task of another Project is not a target', () => {
    const h = harness();
    const other = insertProject(h.store, null, 'other');
    const foreign = insertTask(h.store, other.id, { task_no: 12 });
    const reply = { chat_id: CHAT_ID, message_id: 1, task_id: foreign.id, round: null, kind: 'review_card' };
    expect(resolveTarget(h.store, h.project, reply, '')).toEqual({ kind: 'none' });
    const mine = h.task(12, 'queued');
    expect(resolveTarget(h.store, h.project, reply, '#12')).toEqual({ kind: 'task', task: h.get(mine.id) });
    expect(resolveTarget(h.store, h.project, undefined, '#')).toEqual({ kind: 'unknown', label: '' });
  });
});

describe('/cancel on drafts and from Integration (spec 1-14b)', () => {
  type H = ReturnType<typeof harness>;
  /** A numbered open draft with a contract and its Draft card sent. */
  async function draft(h: H, taskNo: number, title = 'Rest timer'): Promise<{ task: Task; card: number }> {
    const task = h.task(taskNo, 'awaiting_approval', { title });
    h.store.insertContract({ task_id: task.id, version: 1, goal: 'Add a rest timer.', depends_on: [], created_at: NOW });
    h.store.saveCriterion({ task_id: task.id, ac_no: 1, text: 'it shows', required_evidence: 'screenshot', infeasible_wanted: null, infeasible_proposal: null, status: 'active' });
    await h.notify(task, 'draft_card', {});
    const card = h.store.outboxOfChat(CHAT_ID).filter((r) => r.kind === 'draft_card' && r.task_id === task.id).at(-1)!.sent_message_id!;
    return { task, card };
  }

  function expectDiscardReply(h: H, row: OutboxRow | undefined, task: Task): void {
    expect(row).toBeDefined();
    expect(row!.payload.params['text']).toBe(DISCARD_PENDING_LINE);
    const markup = row!.payload.params['reply_markup'] as Markup;
    expect(markup.inline_keyboard.map((r) => r.map((b) => b.text))).toEqual([['Undo']]);
    const id = markup.inline_keyboard[0]![0]!.callback_data.slice('cb:'.length);
    expect(h.store.getCallback(id)).toMatchObject({ command: UNDO, task_id: task.id, expires_at: h.get(task.id).undo_expires_at });
    expect(h.get(task.id).undo_expires_at).not.toBeNull();
  }

  const replies = (h: H) => h.store.outboxOfChat(CHAT_ID).filter((r) => r.kind === DISCARD_REPLY);

  it('Cancel draft: /cancel 12 on an open draft discards it at once; the card shows Undo, a silent reply has its own Undo', async () => {
    const h = harness();
    const { task, card } = await draft(h, 12);
    const cmd = await h.say('/cancel 12');
    expect(h.get(task.id).state).toBe('discard_pending');
    const cardEdit = h.tg.callsOf('editMessageText').filter((e) => e['message_id'] === card).at(-1)!;
    expect(String(cardEdit['text']).endsWith(`\n\n${DISCARD_PENDING_LINE}`)).toBe(true);
    expect((cardEdit['reply_markup'] as Markup).inline_keyboard.flat().map((b) => b.text)).toEqual(['Undo']);
    const [reply] = replies(h);
    expectDiscardReply(h, reply, task);
    const sent = h.tg.callsOf('sendMessage').filter((c) => c['text'] === DISCARD_PENDING_LINE).at(-1);
    expect(sent).toMatchObject({ reply_parameters: { message_id: cmd }, disable_notification: true });
    // No confirmation, no cancel event: the Draft card's discard path.
    expect(h.store.outboxOfChat(CHAT_ID).filter((r) => r.kind === 'cancel_confirm')).toEqual([]);
    expect(h.store.stageEventsOfTask(task.id).map((e) => e.event_type)).toEqual(['discarded']);
  });

  it('Cancel draft by reply to its card, and as the only candidate', async () => {
    const h = harness();
    const a = await draft(h, 12);
    await h.say('/cancel', a.card);
    expect(h.get(a.task.id).state).toBe('discard_pending');
    const b = await draft(h, 13, 'Dark mode');
    h.task(14, 'merged');
    await h.say('/cancel');
    expect(h.get(b.task.id).state).toBe('discard_pending');
    expect(replies(h)).toHaveLength(2);
  });

  it('Draft candidate: Which Task? lists the draft and the implementing Task; tapping the draft discards it and edits the message into the reply', async () => {
    const h = harness();
    const { task } = await draft(h, 12);
    const t14 = h.task(14, 'implementing', { title: 'Dark mode' });
    await h.say('/cancel');
    const which = h.lastSent();
    expect(which.rows).toEqual([['#14 Dark mode'], ['#12 Rest timer']]);
    await h.tap(which.messageId, '#12 Rest timer');
    expect(h.get(task.id).state).toBe('discard_pending');
    expect(h.get(t14.id).state).toBe('implementing');
    const [edit] = replies(h);
    expect(edit!.target_message_id).toBe(which.messageId);
    expectDiscardReply(h, edit, task);
    expect(h.buttonsOf(which.messageId).map((b) => b.text)).toEqual(['Undo']);
  });

  it.each([
    ['integrating', {}, 'being merged'],
    ['merged', {}, 'merged, releasing'],
    ['release_failed', {}, 'merged, release failed'],
    ['paused', { resume_state: 'integrating' }, 'paused'],
  ] as const)('Cancel refused: /cancel 9 on a Task %s replies with its state and applies nothing', async (state, overrides, words) => {
    const h = harness();
    const t = h.task(9, state, overrides);
    const cmd = await h.say('/cancel 9');
    h.expectReply(stateToast(h.get(t.id)), cmd);
    expect(stateToast(h.get(t.id))).toBe(`#9 is ${words} now.`);
    expect(h.store.stageEventsOfTask(t.id)).toEqual([]);
    expect(h.store.outboxOfChat(CHAT_ID).filter((r) => r.kind === 'cancel_confirm')).toEqual([]);
  });

  it('/pause 12 on an open draft names its state; /cancel on a revising or discarded draft replies with the state and applies nothing', async () => {
    const h = harness();
    const { task } = await draft(h, 12);
    const pause = await h.say('/pause 12');
    h.expectReply('#12 is waiting for your approval now.', pause);
    expect(h.store.stageEventsOfTask(task.id)).toEqual([]);
    const revising = h.task(13, 'draft');
    const cancelRevising = await h.say('/cancel 13');
    h.expectReply('#13 is being revised now.', cancelRevising);
    const pending = h.task(14, 'discard_pending', { undo_expires_at: '2026-11-08T12:01:00.000Z' });
    const cancelPending = await h.say('/cancel 14');
    h.expectReply('#14 is discarded · undo open now.', cancelPending);
    expect([revising, pending].map((t) => h.store.stageEventsOfTask(t.id))).toEqual([[], []]);
    expect(replies(h)).toEqual([]);
  });

  it('a candidate tap on a Task paused from integrating meanwhile gets the state toast and no confirmation', async () => {
    const h = harness();
    const t9 = h.task(9, 'paused', { resume_state: 'implementing', title: 'Task 9' });
    h.task(14, 'queued');
    await h.say('/cancel');
    const which = h.lastSent().messageId;
    h.store.updateTask(t9.id, { resume_state: 'integrating', updated_at: NOW });
    await h.tap(which, '#9 Task 9');
    expect(h.lastToast()).toBe('#9 is paused now.');
    expect(h.store.outboxOfChat(CHAT_ID).filter((r) => r.kind === 'cancel_confirm')).toEqual([]);
    expect(h.store.stageEventsOfTask(t9.id)).toEqual([]);
  });

  it('a confirm Cancel tap after the Task moved to integrating gets the state toast and no Cancelled edit', async () => {
    const h = harness();
    const t = h.task(12, 'queued');
    await h.say('/cancel 12');
    const confirm = h.lastSent().messageId;
    h.store.updateTask(t.id, { state: 'integrating', updated_at: NOW });
    const edits = h.tg.callsOf('editMessageText').length;
    await h.tap(confirm, 'Cancel Task');
    expect(h.lastToast()).toBe('#12 is being merged now.');
    expect(h.tg.callsOf('editMessageText').slice(edits).map((e) => e['text'])).not.toContain('Cancelled');
    expect(h.get(t.id).state).toBe('integrating');
  });

  it('Coordinator refusal: cancelTask on a merged Task is ignored(invalid)', async () => {
    const h = harness();
    const t = h.task(12, 'merged');
    expect(await h.coordinator.cancelTask(t.id)).toEqual({ applied: false, ignored: 'invalid' });
    expect(h.get(t.id).state).toBe('merged');
  });

  it('a refused discard: /cancel 12 replies with the state and no Undo; a candidate tap gets the state toast', async () => {
    const refused = { applied: false as const, ignored: 'invalid' as const };
    const h = harness((coordinator, store) => ({
      pauseProject: (id) => coordinator.pauseProject(id),
      resumeProject: (id) => coordinator.resumeProject(id),
      pauseTask: (id) => coordinator.pauseTask(id),
      resumeTask: (id) => coordinator.resumeTask(id),
      cancelTask: (id) => coordinator.cancelTask(id),
      // The draft went back to revision before the Coordinator saw the discard.
      applyEvent: async (id) => {
        store.updateTask(id, { state: 'draft', updated_at: NOW });
        return refused;
      },
    }));
    const { task } = await draft(h, 12);
    const cmd = await h.say('/cancel 12');
    h.expectReply('#12 is being revised now.', cmd);
    expect(replies(h)).toEqual([]);

    h.store.updateTask(task.id, { state: 'awaiting_approval', updated_at: NOW });
    h.task(14, 'queued');
    await h.say('/cancel');
    const which = h.lastSent().messageId;
    await h.tap(which, '#12 Rest timer');
    expect(h.lastToast()).toBe('#12 is being revised now.');
    expect(replies(h)).toEqual([]);
  });

  it('a discard whose Task cannot be re-read is a refusal: no Undo is built from the pre-event Task', async () => {
    const h = harness((coordinator) => ({
      pauseProject: (id) => coordinator.pauseProject(id),
      resumeProject: (id) => coordinator.resumeProject(id),
      pauseTask: (id) => coordinator.pauseTask(id),
      resumeTask: (id) => coordinator.resumeTask(id),
      cancelTask: (id) => coordinator.cancelTask(id),
      // Applied, but the Task is not left in discard_pending.
      applyEvent: async () => ({ applied: true as const, state: 'discard_pending' as const, effects: 0 }),
    }));
    const { task } = await draft(h, 12);
    const cmd = await h.say('/cancel 12');
    h.expectReply('#12 is waiting for your approval now.', cmd);
    expect(replies(h)).toEqual([]);
    expect(h.get(task.id).state).toBe('awaiting_approval');
  });
});
