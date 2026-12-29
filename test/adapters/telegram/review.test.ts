import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteEvidenceStore } from '../../../src/adapters/sqlite/evidence-store.ts';
import { CORRECTION_PROMPT } from '../../../src/adapters/telegram/cards/correction-prompt.ts';
import { evidenceCaption } from '../../../src/adapters/telegram/cards/evidence-media.ts';
import { visibleLength } from '../../../src/adapters/telegram/cards/card.ts';
import { parkedMessages } from '../../../src/adapters/telegram/cards/parked.ts';
import { ACCEPTED_LINE, CANCELLED_LINE, PAUSED_LINE, REREVIEW_LINE } from '../../../src/adapters/telegram/cards/review.ts';
import { TelegramMessenger } from '../../../src/adapters/telegram/messenger.ts';
import { EffectExecutor } from '../../../src/core/coordinator/effects.ts';
import type { EffectRow } from '../../../src/core/domain/effects.ts';
import { inReviewOrder, type DemoRow, type EvidenceRow } from '../../../src/core/domain/evidence.ts';
import { ulid } from '../../../src/core/domain/ids.ts';
import type { Task } from '../../../src/core/domain/task.ts';
import { fakeClock } from '../../helpers/clock.ts';
import { createTempHome, OWNER_ID } from '../../helpers/home.ts';
import { openTestStore, type TestStore } from '../../helpers/store.ts';
import { CHAT_ID, fakeTelegram, type FakeTelegram } from '../../helpers/telegram.ts';
import { insertProject, insertTask, NOW } from './fixtures.ts';

let open: TestStore[] = [];
let messengers: TelegramMessenger[] = [];
afterEach(async () => {
  for (const m of messengers) await m.stop();
  for (const s of open) s.close();
  open = [];
  messengers = [];
});

interface Harness {
  ts: TestStore;
  tg: FakeTelegram;
  messenger: TelegramMessenger;
  evidence: SqliteEvidenceStore;
  dataDir: string;
  task: Task;
  settle(): Promise<void>;
  notify(noticeKind: string, payload?: Record<string, unknown>): Promise<void>;
  evidenceRow(overrides?: Partial<EvidenceRow>): EvidenceRow;
  demoRow(overrides?: Partial<DemoRow>): DemoRow;
}

function harness(taskOverrides: Partial<Task> = {}): Harness {
  const ts = openTestStore();
  open.push(ts);
  const tg = fakeTelegram();
  const dataDir = join(createTempHome().root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const evidence = new SqliteEvidenceStore(ts.db, dataDir);
  const messenger = new TelegramMessenger({
    api: tg.api,
    store: ts.store,
    clock: fakeClock(),
    config: () => ({ ownerId: OWNER_ID, staleAfterMs: 300_000, outboxRetries: 2, conflictDownAfterMs: 300_000 }),
    timeZone: 'UTC',
    setTimer: () => ({ cancel() {} }),
    evidence,
    dataDir,
  });
  messengers.push(messenger);
  messenger.sender.start();
  const project = insertProject(ts.store, CHAT_ID, 'training');
  const task = insertTask(ts.store, project.id, { task_no: 12, review_round: 1, ...taskOverrides });
  ts.store.updateTask(task.id, { title: 'Rest timer', updated_at: NOW });
  ts.store.insertContract({ task_id: task.id, version: 1, goal: 'Add a rest timer after each set.', depends_on: [], created_at: NOW });
  ts.store.saveCriterion({ task_id: task.id, ac_no: 1, text: 'timer starts', required_evidence: 'screencast', infeasible_wanted: null, infeasible_proposal: null, status: 'active' });
  ts.store.saveCriterion({ task_id: task.id, ac_no: 2, text: 'default 90 s', required_evidence: 'screenshot', infeasible_wanted: null, infeasible_proposal: null, status: 'active' });
  const h: Harness = {
    ts,
    tg,
    messenger,
    evidence,
    dataDir,
    task: ts.store.getTask(task.id)!,
    settle: () => messenger.sender.idle(),
    async notify(noticeKind, payload) {
      const effect = { kind: 'notify', notice_kind: noticeKind, task_id: task.id, ...(payload === undefined ? {} : { payload }) } as const;
      const row: EffectRow = { effect_id: ulid(), task_id: task.id, kind: 'notify', effect, status: 'pending', error: null, created_at: NOW, finished_at: null };
      await messenger.notify(effect, row);
      await messenger.sender.idle();
    },
    evidenceRow(overrides = {}) {
      const id = ulid();
      const row: EvidenceRow = {
        id, task_id: task.id, round: 1, criterion_id: 'AC1', kind: 'screenshot', path: `evidence/training/12/r1/${id}.png`, bytes: 3,
        degraded: null, before_of: null, caption: 'the timer starts', stage_id: null, superseded: false, created_at: NOW, ...overrides,
      };
      evidence.insertEvidence(row);
      return row;
    },
    demoRow(overrides = {}) {
      const id = ulid();
      const row: DemoRow = { id, task_id: task.id, round: 1, path: `evidence/training/12/r1/demo-${id}.apk`, bytes: 1000, what_to_try: 'tap Start after a set', stage_id: null, superseded: false, created_at: NOW, ...overrides };
      evidence.insertDemo(row);
      return row;
    },
  };
  return h;
}

type Markup = { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
const buttons = (params: Record<string, unknown> | undefined): string[] => ((params?.['reply_markup'] as Markup | undefined)?.inline_keyboard ?? []).flat().map((b) => b.text);
const media = (tg: FakeTelegram) => tg.effective().filter((call) => ['sendPhoto', 'sendVideo', 'sendDocument', 'sendMessage'].includes(call.method));

describe('the Review group (AD-10, DESIGN review-card)', () => {
  it('a chain of links is sent oldest first, and a cycle still sends every row once', () => {
    const row = (id: string, criterion_id: string, before_of: string | null) => ({ id, criterion_id, kind: 'screenshot' as const, before_of });
    const ids = (rows: Array<ReturnType<typeof row>>) => inReviewOrder(rows).map((r) => r.id);
    expect(ids([row('A', 'AC2', null), row('B', 'AC2', 'A'), row('C', 'AC1', 'B')])).toEqual(['A', 'B', 'C']);
    expect(ids([row('A', 'AC1', 'B'), row('B', 'AC1', 'A')]).sort()).toEqual(['A', 'B']);
  });

  it('before/after messages go first: composites and linked pairs, before then after, then the rest by criterion (CAP-22, retro A14)', async () => {
    const h = harness({ review_round: 2 });
    const row = (criterion_id: string, caption: string, extra: Partial<EvidenceRow> = {}) => h.evidenceRow({ round: 2, criterion_id, caption, ...extra });
    row('AC1', 'plain one');
    const before = row('AC1', 'BEFORE');
    row('AC2', 'plain two');
    row('AC2', 'AFTER', { before_of: before.id });
    row('AC2', 'composite', { kind: 'composite' });
    row('AC1', 'after the last Review', { before_of: 'PRIOR' });
    await h.notify('review', { round: 2 });
    const captions = media(h.tg).slice(0, -1).map((call) => String(call.payload['caption']).replace(/^.*✅ /, ''));
    expect(captions).toEqual(['after the last Review', 'BEFORE', 'AFTER', 'composite', 'plain one', 'plain two']);
  });

  it('one silent media message per current row, ordered by AC then row order, then the loud card with Accept · Request changes', async () => {
    const h = harness();
    const shot = h.evidenceRow({ criterion_id: 'AC2', kind: 'screenshot', caption: 'the default is 90 s', degraded: 'emulator only' });
    const video = h.evidenceRow({ criterion_id: 'AC1', kind: 'screencast', path: 'evidence/training/12/r1/v.mp4', caption: 'the timer starts' });
    h.evidenceRow({ criterion_id: 'AC1', superseded: true, caption: 'old' });
    const log = h.evidenceRow({ criterion_id: 'AC2', kind: 'test_result', path: 'evidence/training/12/r1/log.txt', caption: 'the test log' });
    await h.notify('review', { round: 1 });
    const calls = media(h.tg);
    expect(calls.map((call) => call.method)).toEqual(['sendVideo', 'sendPhoto', 'sendDocument', 'sendMessage']);
    expect(calls.slice(0, 3).map((call) => call.payload['disable_notification'])).toEqual([true, true, true]);
    expect(calls[0]!.payload['caption']).toBe('<b>#12 · AC1</b> ✅ the timer starts');
    expect(calls[1]!.payload['caption']).toBe('<b>#12 · AC2</b> ⚠️ the default is 90 s · degraded: emulator only');
    expect(calls[2]!.payload['caption']).toBe('<b>#12 · AC2</b> ✅ the test log');
    // Uploaded from the data dir, never as an album.
    expect(h.tg.callsOf('sendMediaGroup')).toEqual([]);
    const outbox = h.ts.store.outboxOfChat(CHAT_ID);
    expect(outbox.map((row) => row.kind)).toEqual(['evidence', 'evidence', 'evidence', 'review_card']);
    expect(outbox[0]!.payload.params['video']).toEqual({ file_path: join(h.dataDir, video.path) });
    expect(outbox[1]!.payload.params['photo']).toEqual({ file_path: join(h.dataDir, shot.path) });
    expect(outbox[2]!.payload.params['document']).toEqual({ file_path: join(h.dataDir, log.path) });
    expect(outbox.every((row) => row.round === 1 && row.task_id === h.task.id)).toBe(true);
    const card = calls[3]!.payload;
    expect(card['disable_notification']).toBe(false);
    expect(card['text']).toBe(['<b>#12 · Rest timer</b>', '', 'Add a rest timer after each set.', '', 'AC1 ✅ AC2 ⚠️'].join('\n'));
    expect(buttons(card)).toEqual(['Accept', 'Request changes']);
    const data = (card['reply_markup'] as Markup).inline_keyboard[0]!.map((b) => h.ts.store.getCallback(b.callback_data.slice(3)));
    expect(data.map((cb) => [cb?.command, cb?.round, cb?.task_id])).toEqual([
      ['accept', 1, h.task.id],
      ['request_changes', 1, h.task.id],
    ]);
  });

  it('Changed: from round 2 and the open Parking Lot lines, at most 5 prose lines', async () => {
    const h = harness({ review_round: 2 });
    const now = NOW;
    const impl = (summary: string) => {
      const id = ulid();
      h.ts.store.insertStage({ id, task_id: h.task.id, role: 'implementer', attempt: 1, status: 'succeeded', reason: null, created_at: now, started_at: now, ended_at: now });
      h.ts.store.setStageOutput(id, { status: 'done', summary });
      return id;
    };
    impl('added the timer');
    const triage = impl('timer enlarged and centered\nmore detail on the second line');
    h.ts.store.insertParkedFindings(h.task.id, triage, [1, 2, 3, 4, 5].map((n) => ({ criterion_id: 'AC1', note: `finding ${n}` })), now);
    h.evidenceRow({ round: 2, criterion_id: 'AC1' });
    await h.notify('review', { round: 2 });
    const text = String(h.tg.callsOf('sendMessage')[0]!['text']);
    expect(text).toBe(
      [
        '<b>#12 · Rest timer</b>',
        'Changed: timer enlarged and centered',
        '',
        'Add a rest timer after each set.',
        '',
        'AC1 ✅ AC2 ✅',
        '',
        '🅿️ P1 finding 1',
        '🅿️ P2 finding 2',
        '🅿️ … and 3 more parked',
      ].join('\n'),
    );
  });

  it('the Demo goes after the media and before the card; over 50 MB it is a text line; none without a row', async () => {
    const h = harness();
    const row = h.evidenceRow({ criterion_id: 'AC1' });
    const demo = h.demoRow();
    await h.notify('review', { round: 1 });
    const calls = media(h.tg);
    expect(calls.map((call) => call.method)).toEqual(['sendPhoto', 'sendDocument', 'sendMessage']);
    expect(calls[1]!.payload).toMatchObject({ caption: 'Demo · tap Start after a set', disable_notification: true });
    expect(h.ts.store.outboxOfChat(CHAT_ID)[1]).toMatchObject({ kind: 'demo', payload: { params: { document: { file_path: join(h.dataDir, demo.path) } } } });
    expect(row.round).toBe(1);

    const big = harness();
    big.evidenceRow({ criterion_id: 'AC1' });
    big.demoRow({ bytes: 60 * 1024 * 1024 });
    await big.notify('review', { round: 1 });
    const bigCalls = media(big.tg);
    expect(bigCalls.map((call) => call.method)).toEqual(['sendPhoto', 'sendMessage', 'sendMessage']);
    expect(bigCalls[1]!.payload).toMatchObject({ text: 'Demo · tap Start after a set · file too large, not sent', disable_notification: true });

    const none = harness();
    none.evidenceRow({ criterion_id: 'AC1' });
    none.demoRow({ superseded: true });
    await none.notify('review', { round: 1 });
    expect(media(none.tg).map((call) => call.method)).toEqual(['sendPhoto', 'sendMessage']);
  });

  it('a caption is clipped to 1024 characters', () => {
    const caption = evidenceCaption(12, { criterion_id: 'AC1', caption: 'x'.repeat(2000), degraded: 'r'.repeat(50) } as EvidenceRow);
    expect(caption.replace(/<[^>]*>/g, '').length).toBe(1024);
    expect(caption.endsWith('…')).toBe(true);
  });
});

describe('Review card edits (DESIGN review-card)', () => {
  async function sentCard(h: Harness): Promise<{ id: string; message: number; text: string }> {
    h.evidenceRow();
    await h.notify('review', { round: 1 });
    const send = h.ts.store.outboxOfChat(CHAT_ID).find((row) => row.kind === 'review_card')!;
    return { id: send.id, message: send.sent_message_id!, text: String(send.payload.params['text']) };
  }

  it('accepted: state line and [Undo] until undo_expires_at; restore: Row 1 back; settled: state line, no keyboard', async () => {
    const h = harness();
    const card = await sentCard(h);
    h.ts.store.updateTask(h.task.id, { state: 'accept_pending', undo_expires_at: '2026-11-08T12:00:10.000Z', updated_at: NOW });
    const before = h.tg.callsOf('editMessageText').length;
    await h.notify('review_card', { mode: 'accepted', round: 1 });
    const accepted = h.tg.callsOf('editMessageText')[before]!;
    expect(accepted).toMatchObject({ message_id: card.message, text: `${card.text}\n\n${ACCEPTED_LINE}` });
    expect(buttons(accepted)).toEqual(['Undo']);
    const undo = h.ts.store.getCallback((accepted['reply_markup'] as Markup).inline_keyboard[0]![0]!.callback_data.slice(3));
    expect(undo).toMatchObject({ command: 'undo_accept', round: 1, expires_at: '2026-11-08T12:00:10.000Z' });

    await h.notify('review_card', { mode: 'restore', round: 1 });
    const restored = h.tg.callsOf('editMessageText').at(-1)!;
    expect(restored['text']).toBe(card.text);
    expect(buttons(restored)).toEqual(['Accept', 'Request changes']);

    await h.notify('review_card', { mode: 'settled', round: 1 });
    const settled = h.tg.callsOf('editMessageText').at(-1)!;
    expect(settled).toMatchObject({ text: `${card.text}\n\n${ACCEPTED_LINE}`, reply_markup: { inline_keyboard: [] } });
  });

  it('changes: the keyboard goes and the force-reply prompt follows, kind correction_prompt with task and round', async () => {
    const h = harness();
    const card = await sentCard(h);
    await h.notify('review_card', { mode: 'changes', round: 1 });
    expect(h.tg.callsOf('editMessageText').at(-1)).toMatchObject({ message_id: card.message, text: card.text, reply_markup: { inline_keyboard: [] } });
    const prompt = h.tg.callsOf('sendMessage').at(-1)!;
    expect(prompt).toMatchObject({ text: 'What should change on #12?', reply_markup: { force_reply: true }, disable_notification: true });
    const row = h.ts.store.outboxOfChat(CHAT_ID).at(-1)!;
    expect(row).toMatchObject({ kind: CORRECTION_PROMPT, task_id: h.task.id, round: 1 });
    expect(h.ts.store.getTelegramMessage(CHAT_ID, row.sent_message_id!)).toMatchObject({ kind: CORRECTION_PROMPT, task_id: h.task.id, round: 1 });
  });

  it('after Integration the state line becomes the Release outcome (EXPERIENCE Review card, Owner decisions 2026-12-03)', async () => {
    const h = harness();
    const card = await sentCard(h);
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ mode: 'released', label: 'internal build <0.4.2>' }, '📦 Released internal build &lt;0.4.2&gt;'],
      [{ mode: 'released' }, '📦 Released'],
      [{ mode: 'merged' }, '✅ Merged · no release step'],
      [{ mode: 'release_failed' }, '❌ Merged · release failed'],
      [{ mode: 'left' }, '✅ Merged · not released'],
    ];
    for (const [payload, line] of cases) {
      await h.notify('review_card', { ...payload, round: 1 });
      expect(h.tg.callsOf('editMessageText').at(-1)).toMatchObject({ message_id: card.message, text: `${card.text}\n\n${line}`, reply_markup: { inline_keyboard: [] } });
    }
  });

  it('paused: ⏸ Paused by you, no keyboard; cancelled (also after a pause): Cancelled · branch kept, no keyboard', async () => {
    const h = harness();
    const card = await sentCard(h);
    const cases: Array<[string, string]> = [
      ['paused', PAUSED_LINE],
      ['restore', ''],
      ['paused', PAUSED_LINE],
      ['cancelled', CANCELLED_LINE],
    ];
    for (const [mode, line] of cases) {
      await h.notify('review_card', { mode, round: 1 });
      const edit = h.tg.callsOf('editMessageText').at(-1)!;
      if (mode === 'restore') {
        expect(edit['text']).toBe(card.text);
        expect(buttons(edit)).toEqual(['Accept', 'Request changes']);
      } else {
        expect(edit).toMatchObject({ message_id: card.message, text: `${card.text}\n\n${line}`, reply_markup: { inline_keyboard: [] } });
      }
    }
    expect(PAUSED_LINE).toBe('⏸ Paused by you');
    expect(CANCELLED_LINE).toBe('Cancelled · branch kept');
  });

  it('a Review after Integration rework carries the Re-review line under the title (FR-29)', async () => {
    const h = harness({ review_round: 2 });
    const event = (event_type: string) => ({ id: ulid(), task_id: h.task.id, stage_id: null, event_type, payload: JSON.stringify({ type: event_type }), status: 'applied' as const, ignore_reason: null, from_state: null, to_state: null, created_at: NOW });
    for (const type of ['evidence_verified', 'rebase_or_revalidation_failed', 'evidence_verified']) h.ts.store.appendStageEvent(event(type));
    await h.notify('review', { round: 2 });
    const text = String(h.tg.callsOf('sendMessage').at(-1)!['text']);
    expect(text.split('\n').slice(0, 2)).toEqual(['<b>#12 · Rest timer</b>', REREVIEW_LINE]);
  });

  it('renders nothing for a round whose card was never sent', async () => {
    const h = harness();
    await h.notify('review_card', { mode: 'accepted', round: 1 });
    expect(h.ts.store.outboxOfChat(CHAT_ID)).toEqual([]);
  });
});

describe('the Stuck card resends the last Evidence (EXPERIENCE Stuck card)', () => {
  it('the newest round with current rows goes first as silent media, in the same group; no rows: card only', async () => {
    const h = harness({ state: 'stuck', review_round: 1, stuck_reason: 'AC2 contradicts the design' });
    h.evidenceRow({ round: 1, criterion_id: 'AC1', caption: 'round one' });
    h.evidenceRow({ round: 2, criterion_id: 'AC2', caption: 'round two, b' });
    h.evidenceRow({ round: 2, criterion_id: 'AC1', caption: 'round two, a' });
    await h.notify('stuck_card', { reason: 'AC2 contradicts the design' });
    const calls = media(h.tg);
    expect(calls.map((call) => call.method)).toEqual(['sendPhoto', 'sendPhoto', 'sendMessage']);
    expect(calls.slice(0, 2).map((call) => [call.payload['caption'], call.payload['disable_notification']])).toEqual([
      ['<b>#12 · AC1</b> ✅ round two, a', true],
      ['<b>#12 · AC2</b> ✅ round two, b', true],
    ]);
    expect(calls[2]!.payload).toMatchObject({ disable_notification: false });
    expect(String(calls[2]!.payload['text'])).toContain('· Stuck');
    const outbox = h.ts.store.outboxOfChat(CHAT_ID);
    expect(new Set(outbox.map((row) => row.effect_id)).size).toBe(1);

    const bare = harness({ state: 'stuck', stuck_reason: 'no Evidence yet' });
    await bare.notify('stuck_card', { reason: 'no Evidence yet' });
    expect(media(bare.tg).map((call) => call.method)).toEqual(['sendMessage']);
  });
});

describe('notice templates', () => {
  it('a notify with an unregistered notice_kind fails its effect with no template', async () => {
    const h = harness();
    const executor = new EffectExecutor(h.ts.store, fakeClock());
    executor.register('notify', (effect, row) => h.messenger.notify(effect, row));
    const effectId = ulid();
    h.ts.store.insertEffect({
      effect_id: effectId,
      task_id: h.task.id,
      kind: 'notify',
      effect: { kind: 'notify', notice_kind: 'no_such_notice', task_id: h.task.id },
      status: 'pending',
      error: null,
      created_at: NOW,
      finished_at: null,
    });
    await executor.drain();
    expect(h.ts.store.getEffect(effectId)).toMatchObject({ status: 'failed', error: expect.stringMatching(/^no template/) });
    expect(h.ts.store.outboxOfChat(CHAT_ID)).toEqual([]);
  });

  it('every notice kind the Coordinator emits has a template', async () => {
    const h = harness();
    for (const kind of ['draft_card', 'stuck_card', 'review', 'review_card', 'intake_reply', 'usage_window_wait', 'usage_window_resumed', 'released', 'release_failed', 'failure']) {
      expect(h.messenger.hasNotice(kind), kind).toBe(true);
    }
  });
});

describe('the Release notices (EXPERIENCE Review card, State Patterns; Owner decisions 2026-12-03)', () => {
  async function withCard(h: Harness): Promise<number> {
    await h.notify('review', { round: 1 });
    return h.ts.store.outboxOfChat(CHAT_ID).find((row) => row.kind === 'review_card')!.sent_message_id!;
  }

  it('released is a silent reply to the Review card: with a label, without one, or with no release step', async () => {
    const h = harness({ state: 'released' });
    const card = await withCard(h);
    await h.notify('released', { label: '0.4.2' });
    await h.notify('released', {});
    await h.notify('released', { no_release_step: true });
    const replies = h.tg.callsOf('sendMessage').slice(-3);
    expect(replies.map((call) => call['text'])).toEqual(['📦 Released as 0.4.2.', '📦 Released.', '✅ Merged · no release step']);
    for (const reply of replies) expect(reply).toMatchObject({ disable_notification: true, reply_parameters: { message_id: card } });
  });

  it('release_failed is loud with Retry release · Leave it bound to the Task; retrying and left edit it without buttons', async () => {
    const h = harness({ state: 'release_failed' });
    const card = await withCard(h);
    await h.notify('release_failed', { reason: 'exit 2: <upload> refused' });
    const notice = h.tg.callsOf('sendMessage').at(-1)!;
    expect(notice).toMatchObject({ text: '❌ #12 merged · release failed: exit 2: &lt;upload&gt; refused. Main not rolled back.', disable_notification: false, reply_parameters: { message_id: card } });
    expect(buttons(notice)).toEqual(['Retry release', 'Leave it']);
    const ids = (notice['reply_markup'] as Markup).inline_keyboard.flat().map((b) => b.callback_data.slice(3));
    expect(ids.map((id) => h.ts.store.getCallback(id))).toMatchObject([
      { command: 'retry_release', task_id: h.task.id },
      { command: 'leave_it', task_id: h.task.id },
    ]);
    const sent = h.ts.store.outboxOfChat(CHAT_ID).filter((row) => row.kind === 'release_failed').at(-1)!;
    await h.notify('release_failed', { mode: 'retrying' });
    expect(h.tg.callsOf('editMessageText').at(-1)).toMatchObject({ message_id: sent.sent_message_id, text: '⏳ Retrying release', reply_markup: { inline_keyboard: [] } });
    await h.notify('release_failed', { mode: 'left' });
    expect(h.tg.callsOf('editMessageText').at(-1)).toMatchObject({ message_id: sent.sent_message_id, text: 'Left unreleased', reply_markup: { inline_keyboard: [] } });
  });

  it('onboarding_blocked for evidence_missing with no evidence run: the Stage form with the last failure, no document', async () => {
    const h = harness({ kind: 'bootstrap', state: 'cancelled' });
    await h.notify('onboarding_blocked', { step: 'evidence', stage_id: ulid(), role: 'evidence-producer', reason: 'no Evidence for AC2' });
    const notice = h.tg.callsOf('sendMessage').at(-1)!;
    expect(notice).toMatchObject({
      text: "Training can't start: Recipe produces no visual Evidence (evidence-producer Stage failed).\nlast failure: no Evidence for AC2",
      disable_notification: false,
    });
    expect(h.tg.callsOf('sendDocument')).toEqual([]);
  });
});

describe('the Parking Lot on the Review card and /parked messages (spec 1-17)', () => {
  function park(h: Harness, notes: readonly string[]) {
    const triage = ulid();
    h.ts.store.insertStage({ id: triage, task_id: h.task.id, role: 'triage', attempt: 1, status: 'succeeded', reason: null, created_at: NOW, started_at: NOW, ended_at: NOW });
    return h.ts.store.insertParkedFindings(h.task.id, triage, notes.map((note) => ({ criterion_id: 'AC1', note })), NOW);
  }

  async function card(h: Harness) {
    h.evidenceRow();
    await h.notify('review', { round: 1 });
    const send = h.ts.store.outboxOfChat(CHAT_ID).find((row) => row.kind === 'review_card')!;
    return { message: send.sent_message_id!, text: String(send.payload.params['text']), markup: send.payload.params['reply_markup'] as Markup };
  }

  const rowsOf = (markup: Markup | undefined) => (markup?.inline_keyboard ?? []).map((row) => row.map((b) => b.text));
  const callbackOf = (h: Harness, markup: Markup, row: number, col: number) => h.ts.store.getCallback(markup.inline_keyboard[row]![col]!.callback_data.slice(3));

  function promoteTo(h: Harness, findingId: string, taskNo: number | null) {
    h.ts.store.setParkedStatus(findingId, 'open', 'promoted');
    insertTask(h.ts.store, h.task.project_id, { state: 'draft', task_no: taskNo, review_round: 0, source_finding_id: findingId });
  }

  it('row 2: one 🅿️ Pn → Task per open finding for 1–2, bound to in_review and the round', async () => {
    const h = harness();
    const [p1, p2] = park(h, ['timer text overlaps', 'label is vague']);
    const sent = await card(h);
    expect(rowsOf(sent.markup)).toEqual([['Accept', 'Request changes'], ['🅿️ P1 → Task', '🅿️ P2 → Task']]);
    expect(callbackOf(h, sent.markup, 1, 0)).toMatchObject({ command: 'parked_card_promote', task_id: h.task.id, round: 1, args: { finding_id: p1!.id } });
    expect(callbackOf(h, sent.markup, 1, 1)).toMatchObject({ args: { finding_id: p2!.id } });
  });

  it('row 2 with 3 or more open: one 🅿️ Parked (n) →; with none, no row 2', async () => {
    const h = harness();
    park(h, ['a', 'b', 'c']);
    const sent = await card(h);
    expect(rowsOf(sent.markup)).toEqual([['Accept', 'Request changes'], ['🅿️ Parked (3) →']]);
    expect(callbackOf(h, sent.markup, 1, 0)).toMatchObject({ command: 'parked_list', task_id: h.task.id, round: 1 });
    const bare = harness();
    expect(rowsOf((await card(bare)).markup)).toEqual([['Accept', 'Request changes']]);
  });

  it('card promote: the line gains → Drafting, the button goes, row 1 stays; then → Drafted #n; a revert removes the suffix and the button is back', async () => {
    const h = harness();
    const [p1] = park(h, ['timer text overlaps', 'label is vague']);
    const sent = await card(h);
    h.ts.store.setParkedStatus(p1!.id, 'open', 'promoted');
    const draft = insertTask(h.ts.store, h.task.project_id, { state: 'draft', task_no: null, review_round: 0, source_finding_id: p1!.id });
    await h.notify('review_card', { mode: 'parked', round: 1 });
    let edit = h.tg.callsOf('editMessageText').at(-1)!;
    expect(edit['message_id']).toBe(sent.message);
    expect(String(edit['text']).split('\n').slice(-2)).toEqual(['🅿️ P1 timer text overlaps → Drafting', '🅿️ P2 label is vague']);
    expect(rowsOf(edit['reply_markup'] as Markup)).toEqual([['Accept', 'Request changes'], ['🅿️ P2 → Task']]);

    h.ts.store.updateTask(draft.id, { task_no: 15, state: 'awaiting_approval', updated_at: NOW });
    await h.notify('review_card', { mode: 'parked', round: 1 });
    edit = h.tg.callsOf('editMessageText').at(-1)!;
    expect(String(edit['text']).split('\n').at(-2)).toBe('🅿️ P1 timer text overlaps → Drafted #15');

    h.ts.store.updateTask(draft.id, { task_no: null, state: 'cancelled', updated_at: NOW });
    h.ts.store.setParkedStatus(p1!.id, 'promoted', 'open');
    await h.notify('review_card', { mode: 'parked', round: 1 });
    edit = h.tg.callsOf('editMessageText').at(-1)!;
    expect(edit['text']).toBe(sent.text);
    expect(rowsOf(edit['reply_markup'] as Markup)).toEqual([['Accept', 'Request changes'], ['🅿️ P1 → Task', '🅿️ P2 → Task']]);
  });

  it('a dismissed finding leaves the card; after Request changes a parked redraw keeps the card without buttons', async () => {
    const h = harness();
    const [, p2] = park(h, ['timer text overlaps', 'label is vague']);
    await card(h);
    await h.notify('review_card', { mode: 'changes', round: 1 });
    h.ts.store.setParkedStatus(p2!.id, 'open', 'dismissed');
    await h.notify('review_card', { mode: 'parked', round: 1 });
    const edit = h.tg.callsOf('editMessageText').at(-1)!;
    expect(String(edit['text']).split('\n').at(-1)).toBe('🅿️ P1 timer text overlaps');
    expect(edit['reply_markup']).toEqual({ inline_keyboard: [] });
  });

  it('after Accept the card has no row 2 and keeps the promoted suffix; a parked redraw outside Review renders nothing', async () => {
    const h = harness();
    const [p1] = park(h, ['timer text overlaps']);
    const sent = await card(h);
    promoteTo(h, p1!.id, 15);
    h.ts.store.updateTask(h.task.id, { state: 'accept_pending', undo_expires_at: '2026-11-08T12:00:10.000Z', updated_at: NOW });
    await h.notify('review_card', { mode: 'accepted', round: 1 });
    const accepted = h.tg.callsOf('editMessageText').at(-1)!;
    expect(rowsOf(accepted['reply_markup'] as Markup)).toEqual([['Undo']]);
    expect(String(accepted['text'])).toContain('🅿️ P1 timer text overlaps → Drafted #15');
    const edits = h.tg.callsOf('editMessageText').length;
    await h.notify('review_card', { mode: 'parked', round: 1 });
    expect(h.tg.callsOf('editMessageText')).toHaveLength(edits);
    // Restore (Undo) rebuilds both rows from the rows: P1 is promoted, so no finding button.
    h.ts.store.updateTask(h.task.id, { state: 'in_review', undo_expires_at: null, updated_at: NOW });
    await h.notify('review_card', { mode: 'restore', round: 1 });
    expect(rowsOf(h.tg.callsOf('editMessageText').at(-1)!['reply_markup'] as Markup)).toEqual([['Accept', 'Request changes']]);
    expect(sent.message).toBeGreaterThan(0);
  });

  it('parked_finding edits a tapped /parked message to its state line with no buttons; a tap on the Review card is left to the card', async () => {
    const h = harness();
    const [p1, p2] = park(h, ['timer text overlaps', 'label is vague']);
    const sent = await card(h);
    h.messenger.replyControl(CHAT_ID, (env) => parkedMessages([p1!, p2!], undefined, env));
    await h.settle();
    const list = h.ts.store.outboxOfChat(CHAT_ID).filter((row) => row.kind === 'parked_finding');
    expect(list.map((row) => row.payload.params['text'])).toEqual(['🅿️ P1 timer text overlaps (from #12)', '🅿️ P2 label is vague (from #12)']);
    expect(h.tg.callsOf('sendMessage').at(-1)).toMatchObject({ disable_notification: true });
    const listMarkup = list[0]!.payload.params['reply_markup'] as Markup;
    expect(rowsOf(listMarkup)).toEqual([['→ Task', 'Dismiss']]);
    expect(callbackOf(h, listMarkup, 0, 0)).toMatchObject({ command: 'parked_promote', task_id: h.task.id, round: null, args: { finding_id: p1!.id } });
    expect(callbackOf(h, listMarkup, 0, 1)).toMatchObject({ command: 'parked_dismiss', task_id: h.task.id, round: null });

    const tapped = list[0]!.sent_message_id!;
    const states: Array<[() => void, string, string[][]]> = [
      [() => promoteTo(h, p1!.id, null), '→ Drafting', []],
      [() => h.ts.db.prepare('UPDATE tasks SET task_no = 15 WHERE source_finding_id = ?').run(p1!.id), '→ Drafted #15', []],
      [() => h.ts.store.setParkedStatus(p1!.id, 'promoted', 'open'), '→ Not drafted', [['→ Task', 'Dismiss']]],
      [() => h.ts.store.setParkedStatus(p1!.id, 'open', 'dismissed'), 'Dismissed', []],
    ];
    for (const [change, line, buttons] of states) {
      change();
      await h.notify('parked_finding', { finding_id: p1!.id, chat_id: CHAT_ID, message_id: tapped });
      const edit = h.tg.callsOf('editMessageText').at(-1) as { reply_markup: Markup };
      expect(edit).toMatchObject({ message_id: tapped, text: `🅿️ P1 timer text overlaps (from #12)\n\n${line}` });
      expect(rowsOf(edit.reply_markup)).toEqual(buttons);
      if (buttons.length > 0) {
        expect(callbackOf(h, edit.reply_markup, 0, 0)).toMatchObject({ command: 'parked_promote', task_id: h.task.id, round: null, args: { finding_id: p1!.id } });
        expect(callbackOf(h, edit.reply_markup, 0, 1)).toMatchObject({ command: 'parked_dismiss', task_id: h.task.id, round: null, args: { finding_id: p1!.id } });
      }
    }
    const edits = h.tg.callsOf('editMessageText').length;
    await h.notify('parked_finding', { finding_id: p2!.id, chat_id: CHAT_ID, message_id: sent.message });
    expect(h.tg.callsOf('editMessageText')).toHaveLength(edits);
  });

  it('a goal starting with 🅿️ is kept; a rebuilt card past the text limit keeps its sent text', async () => {
    const h = harness();
    h.ts.store.insertContract({ task_id: h.task.id, version: 2, goal: '🅿️ parking spots near the gym', depends_on: [], created_at: NOW });
    const [p1] = park(h, ['timer text overlaps']);
    const sent = await card(h);
    promoteTo(h, p1!.id, null);
    await h.notify('review_card', { mode: 'parked', round: 1 });
    const text = String(h.tg.callsOf('editMessageText').at(-1)!['text']);
    expect(text).toContain('🅿️ parking spots near the gym');
    expect(text.split('\n').at(-1)).toBe('🅿️ P1 timer text overlaps → Drafting');
    // A sent card already at the limit: the suffix would push it over, so the edit keeps the sent text.
    const full = `${sent.text.slice(0, sent.text.lastIndexOf('\n\n'))}\n\n${'x'.repeat(4096 - sent.text.length + 1)}\n\n🅿️ P1 timer text overlaps`;
    expect(visibleLength(full)).toBeLessThanOrEqual(4096);
    expect(visibleLength(`${full} → Drafting`)).toBeGreaterThan(4096);
    h.ts.db.prepare("UPDATE outbox SET payload = json_set(payload, '$.params.text', ?) WHERE kind = 'review_card' AND json_extract(payload, '$.method') = 'sendMessage'").run(full);
    await h.notify('review_card', { mode: 'parked', round: 1 });
    expect(h.tg.callsOf('editMessageText').at(-1)!['text']).toBe(full);
  });

  it('an empty list reads Parking Lot is empty.', async () => {
    const h = harness();
    h.messenger.replyControl(CHAT_ID, (env) => parkedMessages([], 5, env));
    await h.settle();
    expect(h.tg.callsOf('sendMessage').at(-1)).toMatchObject({ text: 'Parking Lot is empty.' });
  });
});
