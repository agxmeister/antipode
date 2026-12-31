import { afterEach, describe, expect, it } from 'vitest';
import { INTERPRETATION_COPY } from '../../src/adapters/telegram/cards/interpretation-card.ts';
import { AMENDED_LINE } from '../../src/adapters/telegram/cards/review.ts';
import { TelegramMessenger } from '../../src/adapters/telegram/messenger.ts';
import { stateToast } from '../../src/adapters/telegram/poller.ts';
import { Intake, messageSource, messageTarget, TOAST } from '../../src/app/intake.ts';
import { Interpretations } from '../../src/app/interpretation.ts';
import { renderIntakeBrief, type IntakeBrief } from '../../src/app/stages.ts';
import { Coordinator, type CoordinatorPolicy } from '../../src/core/coordinator/coordinator.ts';
import { EffectExecutor } from '../../src/core/coordinator/effects.ts';
import type { EffectRow } from '../../src/core/domain/effects.ts';
import type { Event } from '../../src/core/domain/events.ts';
import { ulid } from '../../src/core/domain/ids.ts';
import { INTAKE_QUESTION, INTERPRETATION_CARD } from '../../src/core/domain/notices.ts';
import type { Task } from '../../src/core/domain/task.ts';
import type { Repo } from '../../src/core/ports/repo.ts';
import { fakeClock } from '../helpers/clock.ts';
import { validRecipe } from '../helpers/git.ts';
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

const CRITERIA = ['the jump reaches 2 m', 'the jump matches criterion 2 height', 'landing plays a sound'];

const amendment = (task: number, keep: number[], changes: string) => ({
  kind: 'amendment',
  task,
  criteria: keep.map((ac) => ({ ac, text: CRITERIA[ac - 1]!, required_evidence: 'screenshot' })),
  changes,
});
const newDraft = (title: string) => ({ kind: 'new_draft', title, goal: `${title}.`, criteria: [{ text: 'it is reconciled', required_evidence: 'screenshot' }], questions: [] });
const notActionable = { kind: 'not_actionable', reason: 'asked a question' };

/**
 * Real store, Coordinator, EffectExecutor, TelegramMessenger, Intake and Interpretations over the fake Telegram
 * (AD-24); the Intake Stage is played by calling its output hook as `Stages` does, other Stage effects are stubbed.
 */
function harness() {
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
  const recorded: Array<{ kind: string; task_id?: string }> = [];
  executor.register('notify', (effect, row) => messenger.notify(effect, row));
  executor.register('retire_card', (effect, row) => messenger.retireCard(effect, row));
  for (const kind of ['cancel_stage', 'start_stage', 'run_test_step', 'integrate', 'remove_worktree', 'delete_branch', 'commit_contract', 'prepare_branch', 'run_release'] as const) {
    executor.register(kind, (effect) => {
      recorded.push({ kind, ...('task_id' in effect ? { task_id: effect.task_id } : {}) });
    });
  }
  coordinator.onEffectsCommitted(() => executor.notify());
  const repo = {
    fetch: async () => {},
    mainSha: async () => 'sha-main',
    syncMain: async () => {},
    readFile: async (_project: string, _sha: string, path: string) => (path === 'antipod.yaml' ? validRecipe() : undefined),
    listTree: async () => [],
    addTaskWorktree: async () => '/nowhere',
    commitInWorktree: async () => undefined,
  } as unknown as Pick<Repo, 'fetch' | 'mainSha' | 'syncMain' | 'readFile' | 'listTree' | 'addTaskWorktree' | 'commitInWorktree'>;
  const intake = new Intake({ store: ts.store, coordinator, repo, clock, config: () => ({ git: { fetch_interval_ms: 60_000 } }) });
  const interpretations = new Interpretations({ store: ts.store, coordinator, clock, reply: (chatId, render) => messenger.replyControl(chatId, render) });
  messenger.onText((input) => intake.onText(input));
  for (const [command, definition] of intake.callbacks()) messenger.registerCallback(command, definition);
  for (const [command, definition] of interpretations.callbacks()) messenger.registerCallback(command, definition);
  const project = insertProject(ts.store, CHAT_ID, 'training');
  let updateId = 100;

  const settle = async (): Promise<void> => {
    await coordinator.idle();
    await executor.drain();
    await messenger.sender.idle();
  };

  const h = {
    store: ts.store,
    tg,
    coordinator,
    intake,
    project,
    recorded,
    settle,
    /** A numbered Task with contract v1 and AC1..AC3. */
    task(taskNo: number, state: Task['state'], overrides: Partial<Task> = {}): Task {
      const task = insertTask(ts.store, project.id, { task_no: taskNo, state, review_round: 0, budget_used: 3, title: `Task ${taskNo}`, slug: `task-${taskNo}`, config_sha: 'sha-main', ...overrides });
      ts.store.insertContract({ task_id: task.id, version: 1, goal: `Goal of ${taskNo}.`, depends_on: [], created_at: NOW });
      CRITERIA.forEach((text, i) =>
        ts.store.saveCriterion({ task_id: task.id, ac_no: i + 1, text, required_evidence: 'screenshot', infeasible_wanted: null, infeasible_proposal: null, status: 'active' }),
      );
      return task;
    },
    get: (id: string): Task => ts.store.getTask(id)!,
    /** Owner text; resolves its message id. */
    async say(text: string, replyTo?: number): Promise<number> {
      updateId++;
      await messenger.poller.handleUpdate(textUpdate(updateId, text, { messageId: updateId, ...(replyTo === undefined ? {} : { replyTo }) }));
      await settle();
      return updateId;
    },
    /** The newest scratch draft with a live Intake Stage. */
    scratch(): Task {
      const drafts = ts.store.tasksInStates(['draft']).filter((t) => t.project_id === project.id && t.current_stage_id !== null);
      if (drafts.length === 0) throw new Error('no scratch draft');
      return drafts.at(-1)!;
    },
    /** Plays the Intake Stage of the newest scratch draft returning `output`, as `Stages` maps it (AD-3). */
    async intakeReturns(output: Record<string, unknown>): Promise<{ draft: Task; result: Event | undefined }> {
      const draft = h.scratch();
      const stage = ts.store.getStage(draft.current_stage_id!)!;
      const raw = await intake.outputHook({ task: draft, stage, output, usage: null });
      const result = raw !== undefined && 'rows' in raw ? raw.event : raw;
      if (raw === undefined) await coordinator.applyEvent(draft.id, { type: 'stage_failed', stage_id: stage.id, reason: 'unhandled_output' });
      else await coordinator.applyEvent(draft.id, 'rows' in raw ? raw.event : raw, 'rows' in raw ? raw.rows : undefined);
      await settle();
      return { draft, result };
    },
    async notify(task: Task, noticeKind: string, payload: Record<string, unknown>): Promise<number> {
      const effect = { kind: 'notify', notice_kind: noticeKind, task_id: task.id, payload } as const;
      const row: EffectRow = { effect_id: ulid(), task_id: task.id, kind: 'notify', effect, status: 'pending', error: null, created_at: NOW, finished_at: null };
      await messenger.notify(effect, row);
      await messenger.sender.idle();
      return ts.store.outboxOfChat(CHAT_ID).filter((r) => r.payload.method === 'sendMessage').at(-1)!.sent_message_id!;
    },
    async tap(messageId: number, label: string): Promise<void> {
      const button = h.buttonsOf(messageId).find((b) => b.text === label);
      if (button === undefined) throw new Error(`no button ${label} on message ${messageId}`);
      await h.tapData(messageId, button.callback_data);
    },
    async tapData(messageId: number, data: string): Promise<void> {
      updateId++;
      await messenger.poller.handleUpdate(tapUpdate(updateId, data, { messageId }));
      await settle();
    },
    buttonsOf(messageId: number): Array<{ text: string; callback_data: string }> {
      const markup = ts.store.rendersOfMessage(CHAT_ID, messageId).at(-1)?.payload.params['reply_markup'] as Markup | undefined;
      return (markup?.inline_keyboard ?? []).flat();
    },
    textOf(messageId: number): string {
      const renders = ts.store.rendersOfMessage(CHAT_ID, messageId).filter((r) => r.payload.params['text'] !== undefined);
      return String(renders.at(-1)!.payload.params['text']);
    },
    /** The newest send of `kind`. */
    sent(kind: string): { messageId: number; text: string; call: Record<string, unknown> } {
      const row = ts.store.outboxOfChat(CHAT_ID).filter((r) => r.kind === kind && r.payload.method === 'sendMessage').at(-1);
      if (row === undefined) throw new Error(`no ${kind} sent`);
      const call = tg.callsOf('sendMessage').filter((c) => c['text'] === row.payload.params['text']).at(-1)!;
      return { messageId: row.sent_message_id!, text: String(row.payload.params['text']), call };
    },
    sends: (kind: string) => ts.store.outboxOfChat(CHAT_ID).filter((r) => r.kind === kind && r.payload.method === 'sendMessage'),
    lastToast: (): unknown => tg.callsOf('answerCallbackQuery').at(-1)?.['text'],
    interpretations: () => ts.db.prepare('SELECT id, kind, status, target_task_id, contract_version FROM interpretations ORDER BY created_at, id').all() as Array<Record<string, unknown>>,
  };
  return h;
}

describe('Owner Messages about existing Tasks: the I/O matrix (spec 1-14c)', () => {
  it('Stuck reply → card; Confirm → #9 v2 with AC2 dropped, implementing, budget 0, Stuck card Amended, a new Draft card; the card reads Confirmed', async () => {
    const h = harness();
    const t9 = h.task(9, 'stuck', { stuck_reason: 'criterion 2 contradicts existing jump height' });
    const stuck = await h.notify(t9, 'stuck_card', { reason: 'criterion 2 contradicts existing jump height' });
    const msg = await h.say('drop criterion 2, new task for it', stuck);
    expect(messageSource(h.store, h.scratch().id)).toEqual({ target: t9.id, origin: 'reply:stuck_card' });

    const { draft } = await h.intakeReturns({ instructions: [amendment(9, [1, 3], 'Drop AC2'), newDraft('Reconcile jump height with AC2')] });
    expect(h.get(draft.id).state).toBe('cancelled');
    const card = h.sent(INTERPRETATION_CARD);
    expect(card.text).toBe(['<b>#9</b> · understood as:', 'Drop AC2', 'New draft: "Reconcile jump height with AC2"', '', 'Restarts #9 from implementing.'].join('\n'));
    expect(card.call).toMatchObject({ disable_notification: true, reply_parameters: { message_id: msg } });
    expect(h.buttonsOf(card.messageId).map((b) => b.text)).toEqual(['Confirm', 'Edit']);
    expect(h.interpretations()).toEqual([expect.objectContaining({ kind: 'confirm', status: 'pending', target_task_id: t9.id, contract_version: 1 })]);
    expect(h.get(t9.id).state).toBe('stuck');

    await h.tap(card.messageId, 'Confirm');
    expect(h.get(t9.id)).toMatchObject({ state: 'implementing', budget_used: 0, title: 'Task 9' });
    expect(h.store.latestContract(t9.id)).toMatchObject({ version: 2, goal: 'Goal of 9.' });
    expect(h.store.criteriaOf(t9.id).map((c) => [c.ac_no, c.status])).toEqual([
      [1, 'active'],
      [2, 'dropped'],
      [3, 'active'],
    ]);
    expect(h.recorded.filter((e) => e.task_id === t9.id).map((e) => e.kind)).toEqual(['commit_contract', 'start_stage']);
    expect(h.textOf(stuck).endsWith('\n\n⏳ Amended · resuming')).toBe(true);
    expect(h.buttonsOf(stuck)).toEqual([]);
    const created = h.store.tasksInStates(['awaiting_approval']);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ task_no: 10, title: 'Reconcile jump height with AC2' });
    expect(h.sent('draft_card').text).toContain('<b>#10 · Reconcile jump height with AC2</b> · draft');
    expect(h.store.intakeMessagesOf(created[0]!.id)[0]).toMatchObject({ sender: 'owner', text: 'drop criterion 2, new task for it', message_id: msg });
    expect(h.textOf(card.messageId)).toBe(INTERPRETATION_COPY.confirmed);
    expect(h.buttonsOf(card.messageId)).toEqual([]);
    expect(h.interpretations()[0]).toMatchObject({ status: 'confirmed' });

    // A second Confirm on the closed row is stale and applies nothing.
    const confirm = h.store.rendersOfMessage(CHAT_ID, card.messageId)[0]!.payload.params['reply_markup'] as Markup;
    await h.tapData(card.messageId, confirm.inline_keyboard[0]![0]!.callback_data);
    expect(h.lastToast()).toBe('#9 is being implemented now.');
    expect(h.store.latestContract(t9.id)?.version).toBe(2);
    expect(h.store.tasksInStates(['awaiting_approval'])).toHaveLength(1);
  });

  it('Review amend: a Correction-prompt reply dropping AC1 on #12 in review; on Confirm the Review card reads Amended · resuming', async () => {
    const h = harness();
    const t12 = h.task(12, 'in_review', { review_round: 1 });
    const review = await h.notify(t12, 'review', { round: 1 });
    await h.notify(t12, 'review_card', { mode: 'changes', round: 1 });
    const prompt = h.sent('correction_prompt').messageId;
    await h.say('drop the first criterion', prompt);
    expect(messageSource(h.store, h.scratch().id)).toEqual({ target: t12.id, origin: 'reply:correction_prompt' });
    await h.intakeReturns({ instructions: [amendment(12, [2, 3], 'Drop AC1')] });
    const card = h.sent(INTERPRETATION_CARD);
    expect(card.text).toBe(['<b>#12</b> · understood as:', 'Drop AC1', '', 'Restarts #12 from implementing.'].join('\n'));
    await h.tap(card.messageId, 'Confirm');
    expect(h.get(t12.id)).toMatchObject({ state: 'implementing', budget_used: 0 });
    expect(h.textOf(review).endsWith(`\n\n${AMENDED_LINE}`)).toBe(true);
    expect(h.buttonsOf(review)).toEqual([]);
  });

  it('Queued amend: "#15 also needs a dark theme" shows no restart line; Confirm writes v2 and #15 stays queued', async () => {
    const h = harness();
    const t15 = h.task(15, 'queued', { budget_used: 0 });
    await h.say('#15 also needs a dark theme');
    expect(messageSource(h.store, h.scratch().id)).toEqual({ target: t15.id, origin: 'number' });
    const added = { ...amendment(15, [1, 2, 3], 'Add AC4: dark theme'), criteria: [...amendment(15, [1, 2, 3], '').criteria, { text: 'a dark theme is offered', required_evidence: 'screenshot' }] };
    await h.intakeReturns({ instructions: [added] });
    const card = h.sent(INTERPRETATION_CARD);
    expect(card.text).toBe(['<b>#15</b> · understood as:', 'Add AC4: dark theme'].join('\n'));
    await h.tap(card.messageId, 'Confirm');
    expect(h.get(t15.id)).toMatchObject({ state: 'queued', budget_used: 0 });
    expect(h.store.latestContract(t15.id)?.version).toBe(2);
    expect(h.store.criteriaOf(t15.id).map((c) => [c.ac_no, c.text])).toContainEqual([4, 'a dark theme is offered']);
    expect(h.recorded.filter((e) => e.task_id === t15.id)).toEqual([]);
    expect(h.textOf(card.messageId)).toBe('Confirmed');
  });

  it('By number: "cancel #12" while implementing shows Cancel #12 · branch kept; Confirm cancels it', async () => {
    const h = harness();
    const t12 = h.task(12, 'implementing');
    await h.say('cancel #12');
    await h.intakeReturns({ instructions: [{ kind: 'cancel', task: 12 }] });
    const card = h.sent(INTERPRETATION_CARD);
    expect(card.text).toBe(['<b>#12</b> · understood as:', 'Cancel #12 · branch kept'].join('\n'));
    await h.tap(card.messageId, 'Confirm');
    expect(h.get(t12.id).state).toBe('cancelled');
    expect(h.textOf(card.messageId)).toBe('Confirmed');
  });

  it('Refused: "cancel #9" or an amendment of #9 while it is being merged replies #9 is being merged now. and stores no row', async () => {
    const h = harness();
    h.task(9, 'integrating');
    for (const output of [{ instructions: [{ kind: 'cancel', task: 9 }] }, { instructions: [amendment(9, [1], 'Drop AC2 and AC3')] }]) {
      const msg = await h.say('cancel #9');
      const { draft } = await h.intakeReturns(output);
      expect(h.get(draft.id).state).toBe('cancelled');
      const reply = h.sends('intake_reply').at(-1)!;
      expect(reply.payload.params).toMatchObject({ text: '#9 is being merged now.', reply_parameters: { message_id: msg } });
    }
    expect(h.sends('intake_reply')).toHaveLength(2);
    expect(h.sends(INTERPRETATION_CARD)).toEqual([]);
    expect(h.interpretations()).toEqual([]);
  });

  it('Draft cancel: "cancel #14" awaiting approval; Confirm discards it and the Draft card shows Undo', async () => {
    const h = harness();
    const t14 = h.task(14, 'awaiting_approval');
    const draftCard = await h.notify(t14, 'draft_card', {});
    await h.say('cancel #14');
    await h.intakeReturns({ instructions: [{ kind: 'cancel', task: 14 }] });
    const card = h.sent(INTERPRETATION_CARD);
    expect(card.text).toBe(['<b>#14</b> · understood as:', 'Cancel #14 · branch kept'].join('\n'));
    await h.tap(card.messageId, 'Confirm');
    expect(h.get(t14.id).state).toBe('discard_pending');
    expect(h.textOf(draftCard).endsWith('\n\nDiscarded · undo within 1 min')).toBe(true);
    expect(h.buttonsOf(draftCard).map((b) => b.text)).toEqual(['Undo']);
  });

  it('Ambiguous Task: a question with #12 / #9; tap #12 starts Intake on #12; a second question there is dropped and its card goes out', async () => {
    const h = harness();
    const t9 = h.task(9, 'stuck');
    const t12 = h.task(12, 'in_review', { review_round: 1 });
    const msg = await h.say('drop the vibration');
    const first = h.scratch();
    expect(messageSource(h.store, first.id)).toEqual({});
    await h.intakeReturns({ question: { text: 'Which Task?', quick_answers: ['#12 Task 12', '#9 Task 9'] }, instructions: [notActionable] });
    expect(h.get(first.id).state).toBe('cancelled');
    const question = h.sent(INTAKE_QUESTION);
    expect(question.text).toBe('Which Task?');
    expect(question.call).toMatchObject({ disable_notification: true, reply_parameters: { message_id: msg } });
    expect(h.buttonsOf(question.messageId).map((b) => b.text)).toEqual(['#12 Task 12', '#9 Task 9']);
    expect(h.interpretations()).toEqual([expect.objectContaining({ kind: 'question', status: 'pending', target_task_id: null })]);
    const oldButtons = h.buttonsOf(question.messageId);

    await h.tap(question.messageId, '#12 Task 12');
    expect(h.lastToast()).toBe(TOAST.answered);
    expect(h.textOf(question.messageId)).toBe('Answer: #12 Task 12');
    expect(h.buttonsOf(question.messageId)).toEqual([]);
    const rerun = h.scratch();
    expect(rerun.id).not.toBe(first.id);
    expect(messageSource(h.store, rerun.id)).toEqual({ target: t12.id, origin: 'answer', answer: { question: 'Which Task?', answer: '#12 Task 12' } });
    expect(h.store.intakeMessagesOf(rerun.id)).toMatchObject([{ sender: 'owner', text: 'drop the vibration', message_id: msg }]);

    // The rerun never asks again: its question is dropped and the amendment's card goes out.
    await h.intakeReturns({ question: { text: 'Really?', quick_answers: ['Yes', 'No'] }, instructions: [amendment(12, [1, 2], 'Drop AC3')] });
    expect(h.sends(INTAKE_QUESTION)).toHaveLength(1);
    expect(h.sent(INTERPRETATION_CARD).text.startsWith('<b>#12</b> · understood as:\nDrop AC3')).toBe(true);
    expect(h.get(t9.id).state).toBe('stuck');

    // A tap on the answered question (no Task named) acts no more.
    await h.tapData(question.messageId, oldButtons[1]!.callback_data);
    expect(h.lastToast()).toBe(TOAST.answered);
    expect(h.store.tasksInStates(['draft']).filter((t) => t.current_stage_id !== null)).toHaveLength(0);
  });

  it('Ambiguous AC: a Stuck-card reply gets AC1 / AC2 / AC3; the tap reruns Intake on #9 with the answer; a second tap is stale', async () => {
    const h = harness();
    const t9 = h.task(9, 'stuck', { stuck_reason: 'contradiction' });
    const stuck = await h.notify(t9, 'stuck_card', { reason: 'contradiction' });
    await h.say('drop the old one', stuck);
    await h.intakeReturns({ question: { text: 'Which criterion?', quick_answers: ['AC1', 'AC2', 'AC3'] }, instructions: [notActionable] });
    const question = h.sent(INTAKE_QUESTION);
    expect(h.buttonsOf(question.messageId).map((b) => b.text)).toEqual(['AC1', 'AC2', 'AC3']);
    const ac1 = h.buttonsOf(question.messageId)[0]!;
    await h.tap(question.messageId, 'AC2');
    expect(messageSource(h.store, h.scratch().id)).toEqual({ target: t9.id, origin: 'reply:stuck_card', answer: { question: 'Which criterion?', answer: 'AC2' } });
    await h.intakeReturns({ instructions: [amendment(9, [1, 3], 'Drop AC2')] });
    expect(h.sent(INTERPRETATION_CARD).text.startsWith('<b>#9</b> · understood as:\nDrop AC2')).toBe(true);

    await h.tapData(question.messageId, ac1.callback_data);
    expect(h.lastToast()).toBe('#9 is stuck now.');
    expect(h.store.tasksInStates(['draft']).filter((t) => t.current_stage_id !== null)).toHaveLength(0);
  });

  it('Stale confirm: #9 changed state, or its contract version, before Confirm: toast with its state, buttons removed, nothing applied', async () => {
    const h = harness();
    const t9 = h.task(9, 'stuck');
    await h.say('#9 drop criterion 2');
    await h.intakeReturns({ instructions: [amendment(9, [1, 3], 'Drop AC2')] });
    const card = h.sent(INTERPRETATION_CARD);
    h.store.updateTask(t9.id, { state: 'implementing', updated_at: NOW });
    await h.tap(card.messageId, 'Confirm');
    expect(h.lastToast()).toBe('#9 is being implemented now.');
    expect(h.buttonsOf(card.messageId)).toEqual([]);
    expect(h.textOf(card.messageId)).toBe(card.text);
    expect(h.store.latestContract(t9.id)?.version).toBe(1);
    expect(h.interpretations()[0]).toMatchObject({ status: 'stale' });

    // A version bump alone also makes it stale.
    h.store.updateTask(t9.id, { state: 'stuck', updated_at: NOW });
    await h.say('#9 drop criterion 3');
    await h.intakeReturns({ instructions: [amendment(9, [1, 2], 'Drop AC3')] });
    const second = h.sent(INTERPRETATION_CARD);
    h.store.insertContract({ task_id: t9.id, version: 2, goal: 'Goal of 9.', depends_on: [], created_at: NOW });
    await h.tap(second.messageId, 'Confirm');
    expect(h.lastToast()).toBe(stateToast(h.get(t9.id)));
    expect(h.get(t9.id).state).toBe('stuck');
    expect(h.store.latestContract(t9.id)?.version).toBe(2);
  });

  it('Edit: the card reads Edited and What should change on #9? asks again; its reply targets #9', async () => {
    const h = harness();
    const t9 = h.task(9, 'stuck');
    await h.say('#9 drop criterion 2');
    await h.intakeReturns({ instructions: [amendment(9, [1, 3], 'Drop AC2')] });
    const card = h.sent(INTERPRETATION_CARD);
    await h.tap(card.messageId, 'Edit');
    expect(h.textOf(card.messageId)).toBe('Edited');
    expect(h.buttonsOf(card.messageId)).toEqual([]);
    const prompt = h.sent('correction_prompt');
    expect(prompt.text).toBe('What should change on #9?');
    expect(prompt.call).toMatchObject({ reply_markup: { force_reply: true } });
    expect(h.interpretations()[0]).toMatchObject({ status: 'edited' });
    expect(h.get(t9.id).state).toBe('stuck');
    await h.say('drop criterion 3 instead', prompt.messageId);
    expect(messageSource(h.store, h.scratch().id)).toEqual({ target: t9.id, origin: 'reply:correction_prompt' });
    // Confirm on the edited card is stale.
    await h.tapData(card.messageId, (h.store.rendersOfMessage(CHAT_ID, card.messageId)[0]!.payload.params['reply_markup'] as Markup).inline_keyboard[0]![0]!.callback_data);
    expect(h.lastToast()).toBe('#9 is stuck now.');
    expect(h.store.latestContract(t9.id)?.version).toBe(1);
  });

  it('No target: "add dark mode" with no question is a new draft as today', async () => {
    const h = harness();
    await h.say('add dark mode');
    expect(messageSource(h.store, h.scratch().id)).toEqual({});
    const { draft } = await h.intakeReturns({ instructions: [newDraft('Dark mode')] });
    expect(h.get(draft.id)).toMatchObject({ state: 'awaiting_approval', task_no: 1 });
    expect(h.sends(INTERPRETATION_CARD)).toEqual([]);
  });
});

describe('Interpretations: replays and refusals (spec 1-14c)', () => {
  it('cancel naming a draft being revised, a discarded draft, or a released or cancelled Task replies #n is … now. and stores no row', async () => {
    const h = harness();
    const tasks = [h.task(14, 'draft'), h.task(15, 'discard_pending'), h.task(16, 'released'), h.task(17, 'cancelled')];
    for (const t of tasks) {
      const msg = await h.say(`cancel #${t.task_no}`);
      await h.intakeReturns({ instructions: [{ kind: 'cancel', task: t.task_no }] });
      expect(h.sends('intake_reply').at(-1)!.payload.params).toMatchObject({ text: stateToast(h.get(t.id)), reply_parameters: { message_id: msg } });
      expect(h.get(t.id).state).toBe(t.state);
    }
    expect(h.sends('intake_reply').map((r) => r.payload.params['text'])).toEqual([
      '#14 is being revised now.',
      '#15 is discarded · undo open now.',
      '#16 is released now.',
      '#17 is cancelled now.',
    ]);
    expect(h.interpretations()).toEqual([]);
    expect(h.sends(INTERPRETATION_CARD)).toEqual([]);
  });

  it('a typed reply to the Interpretation card targets its Task', async () => {
    const h = harness();
    const t9 = h.task(9, 'stuck');
    await h.say('#9 drop criterion 2');
    await h.intakeReturns({ instructions: [amendment(9, [1, 3], 'Drop AC2')] });
    const card = h.sent(INTERPRETATION_CARD);
    await h.say('no, drop criterion 3', card.messageId);
    expect(messageSource(h.store, h.scratch().id)).toEqual({ target: t9.id, origin: 'reply:interpretation_card' });
  });

  it('a typed reply to a question with a target targets that Task', async () => {
    const h = harness();
    const t9 = h.task(9, 'stuck');
    const stuck = await h.notify(t9, 'stuck_card', { reason: 'x' });
    await h.say('drop the old one', stuck);
    await h.intakeReturns({ question: { text: 'Which criterion?', quick_answers: ['AC1', 'AC2'] }, instructions: [notActionable] });
    await h.say('the second one', h.sent(INTAKE_QUESTION).messageId);
    expect(messageSource(h.store, h.scratch().id)).toEqual({ target: t9.id, origin: 'reply:intake_question' });
  });

  it('a rerun after an answer returning new_draft and a question leaves the new draft with no open question', async () => {
    const h = harness();
    await h.say('add a theme');
    await h.intakeReturns({ question: { text: 'Which theme?', quick_answers: ['Dark', 'Light'] }, instructions: [notActionable] });
    await h.tap(h.sent(INTAKE_QUESTION).messageId, 'Dark');
    const { draft } = await h.intakeReturns({ question: { text: 'Also light?', quick_answers: ['Yes', 'No'] }, instructions: [newDraft('Dark theme')] });
    expect(h.get(draft.id).state).toBe('awaiting_approval');
    expect(h.store.questionsOf(draft.id)).toEqual([]);
    expect(h.sends(INTAKE_QUESTION)).toHaveLength(1);
  });

  it('messageSource reads a Correction target stored under the spec 1-11 key', () => {
    const h = harness();
    const t9 = h.task(9, 'in_review');
    const draft = insertTask(h.store, h.project.id, { task_no: null, state: 'cancelled' });
    h.store.appendStageEvent({
      id: ulid(),
      task_id: draft.id,
      stage_id: null,
      event_type: 'new_draft',
      payload: JSON.stringify({ type: 'new_draft', source: { text: 'bigger', correction_of: t9.id } }),
      status: 'applied',
      ignore_reason: null,
      from_state: null,
      to_state: 'draft',
      created_at: NOW,
    });
    expect(messageSource(h.store, draft.id)).toEqual({ target: t9.id, origin: 'reply:correction_prompt' });
  });

  it('a replayed hook stores one row and sends one card', async () => {
    const h = harness();
    h.task(9, 'stuck');
    await h.say('#9 drop criterion 2');
    const draft = h.scratch();
    const stage = h.store.getStage(draft.current_stage_id!)!;
    const output = { instructions: [amendment(9, [1, 3], 'Drop AC2')] };
    await h.intake.outputHook({ task: draft, stage, output, usage: null });
    await h.intake.outputHook({ task: draft, stage, output, usage: null });
    await h.settle();
    expect(h.interpretations()).toHaveLength(1);
    expect(h.sends(INTERPRETATION_CARD)).toHaveLength(1);
  });

  it('an amendment using a kind outside the Recipe, or carrying infeasible, is unhandled; so are amendment with cancel and a missing Task', async () => {
    const h = harness();
    h.task(9, 'stuck');
    const outputs = [
      { instructions: [{ ...amendment(9, [1], 'AC1 as a render'), criteria: [{ ac: 1, text: 'a render', required_evidence: 'render' }] }] },
      { instructions: [{ ...amendment(9, [1], 'AC1 haptics'), criteria: [{ ac: 1, text: 'vibrates', required_evidence: 'file', infeasible: { wanted: 'haptics', proposal: 'a log' } }] }] },
      { instructions: [amendment(9, [1], 'Drop AC2'), { kind: 'cancel', task: 9 }] },
      { instructions: [{ kind: 'cancel', task: 99 }] },
    ];
    for (const output of outputs) {
      await h.say('#9 something');
      const { result } = await h.intakeReturns(output);
      expect(result).toBeUndefined();
    }
    expect(h.interpretations()).toEqual([]);
  });

  it('messageTarget: a reply to an open Task, else exactly one #n of an open Task, else none; a Draft-card reply to a draft is not a target', () => {
    const h = harness();
    const t9 = h.task(9, 'stuck');
    const t14 = h.task(14, 'awaiting_approval');
    h.task(3, 'released');
    const reply = (taskId: string, kind: string) => ({ chat_id: CHAT_ID, message_id: 1, task_id: taskId, round: null, kind });
    expect(messageTarget(h.store, h.project, reply(t9.id, 'stuck_card'), 'drop it')).toEqual({ task: h.get(t9.id), origin: 'reply:stuck_card' });
    expect(messageTarget(h.store, h.project, reply(t14.id, 'draft_card'), 'cancel #9')).toEqual({ task: h.get(t9.id), origin: 'number' });
    expect(messageTarget(h.store, h.project, undefined, 'cancel #9, really #9')?.task.id).toBe(t9.id);
    expect(messageTarget(h.store, h.project, undefined, '#9 and #14')).toBeUndefined();
    expect(messageTarget(h.store, h.project, undefined, 'cancel #3')).toBeUndefined();
    expect(messageTarget(h.store, h.project, undefined, 'issue#9 or ##9')).toBeUndefined();
  });
});

describe('the Intake brief with a target or open Tasks (spec 1-14c)', () => {
  const base: IntakeBrief = { draftId: 'd', title: null, evidenceKinds: ['screenshot'], source: undefined, contract: undefined, criteria: [], questions: [], messages: [] };
  const target = (state: Task['state']) => ({ taskNo: 9, title: 'Jump', state, origin: 'reply:stuck_card', criteria: [] });

  it('offers correction only for a Task in review; amendment, cancel and a new draft for any target', () => {
    const review = renderIntakeBrief({ ...base, target: target('in_review') });
    expect(review).toContain('one `correction` with `task` 9');
    const stuck = renderIntakeBrief({ ...base, target: target('stuck') });
    expect(stuck).not.toContain('`correction`');
    expect(stuck).toContain('### Target Task #9');
    expect(stuck).toContain("reply to #9's Stuck card");
    expect(stuck).toContain('State: stuck\n');
    expect(renderIntakeBrief({ ...base, target: target('in_review') })).toContain('State: in_review, ready for review');
    expect(stuck).toContain('one `amendment` with `task` 9, `criteria` the whole revised set');
    expect(stuck).toContain('one `cancel` with `task` 9');
    expect(stuck).toContain('one `new_draft` alongside');
    expect(stuck).toContain('a `question` with one quick answer per candidate (`AC1`, `AC2`)');
  });

  it('lists the open Tasks with no target, and on a rerun shows the answer and asks no question', () => {
    const open = renderIntakeBrief({ ...base, openTasks: [{ taskNo: 12, title: 'Rest timer', state: 'in_review' }, { taskNo: 9, title: 'Jump', state: 'stuck' }] });
    expect(open).toContain('### Open Tasks\n\n- #12 Rest timer · in_review\n- #9 Jump · stuck');
    expect(open).toContain('written `#n title`');
    const rerun = renderIntakeBrief({ ...base, target: { ...target('stuck'), origin: 'answer' }, answer: { question: 'Which Task?', answer: '#9 Jump' } });
    expect(rerun).toContain('You asked: Which Task?\nThe Owner answered: #9 Jump');
    expect(rerun).toContain('The Owner picked #9 in answer to your question.');
    expect(rerun).not.toContain('`question`');
  });

  it('says "after reviewing it" for a Correction-prompt reply only when the Task is in review', () => {
    const prompt = (state: Task['state'], resumeState: Task['state'] | null = null) =>
      renderIntakeBrief({ ...base, target: { ...target(state), resumeState, origin: 'reply:correction_prompt' } });
    expect(prompt('in_review')).toContain('a reply to "What should change on #9?" after reviewing it.');
    expect(prompt('paused', 'in_review')).toContain('after reviewing it.');
    expect(prompt('stuck')).toContain('a reply to "What should change on #9?".');
    expect(prompt('stuck')).not.toContain('after reviewing it');
  });
});
