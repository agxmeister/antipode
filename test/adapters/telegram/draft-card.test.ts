import { afterEach, describe, expect, it } from 'vitest';
import type { CardEnv } from '../../../src/adapters/telegram/cards/card.ts';
import { DISCARD_PENDING_LINE, DISCARD_REPLY, DRAFT_CARD, renderDraftCard, UNDO } from '../../../src/adapters/telegram/cards/draft-card.ts';
import { discardEdit, discardReply } from '../../../src/adapters/telegram/cards/controls.ts';
import type { OutboxDraft } from '../../../src/core/domain/telegram.ts';
import type { Task } from '../../../src/core/domain/task.ts';
import { fakeClock } from '../../helpers/clock.ts';
import { openTestStore, type TestStore } from '../../helpers/store.ts';
import { CHAT_ID } from '../../helpers/telegram.ts';
import { insertProject, insertTask, NOW } from './fixtures.ts';

let open: TestStore[] = [];
afterEach(() => {
  for (const s of open) s.close();
  open = [];
});

function setup() {
  const ts = openTestStore();
  open.push(ts);
  const env: CardEnv = { store: ts.store, clock: fakeClock(), timeZone: 'UTC' };
  const project = insertProject(ts.store, CHAT_ID, 'training');
  const task = insertTask(ts.store, project.id, { task_no: 12, state: 'awaiting_approval', review_round: 0, title: 'Rest timer' });
  ts.store.insertContract({ task_id: task.id, version: 1, goal: 'Add a rest timer.', depends_on: [], created_at: NOW });
  ts.store.saveCriterion({ task_id: task.id, ac_no: 1, text: 'it shows', required_evidence: 'screenshot', infeasible_wanted: null, infeasible_proposal: null, status: 'active' });
  const set = (patch: Partial<Task>): Task => {
    ts.store.updateTask(task.id, { ...patch, updated_at: NOW });
    return ts.store.getTask(task.id)!;
  };
  const render = (current: Task, payload?: Record<string, unknown>): OutboxDraft[] => {
    const effect = { kind: 'notify', notice_kind: DRAFT_CARD, task_id: current.id, ...(payload === undefined ? {} : { payload }) } as const;
    return renderDraftCard({ effect, task: current, replyTo: undefined }, env);
  };
  /** Queues `drafts` and marks every row sent, as the sender would. */
  let messageId = 500;
  const send = (drafts: OutboxDraft[]): string[] => {
    const rows = ts.store.enqueueOutbox(CHAT_ID, drafts, null, NOW);
    for (const row of rows) ts.store.markOutboxSent(row.id, row.target_message_id ?? ++messageId, NOW);
    return rows.map((row) => row.id);
  };
  return { ts, env, task, set, render, send };
}

const text = (draft: OutboxDraft | undefined): string => String(draft?.payload.params['text']);
const heading = (draft: OutboxDraft | undefined): string => text(draft).split('\n')[0]!;
const keyboardOf = (draft: OutboxDraft | undefined) => (draft?.payload.params['reply_markup'] as { inline_keyboard: unknown[][] }).inline_keyboard;

describe('Draft card heading (DESIGN draft-card.titlePattern, spec 1-14b)', () => {
  it('reads #n · title · draft while open, discard-pending or discarded, and #n · title once approved', () => {
    const s = setup();
    const opened = s.render(s.task);
    expect(heading(opened[0])).toBe('<b>#12 · Rest timer</b> · draft');
    s.send(opened);

    const pending = s.render(s.set({ state: 'discard_pending', undo_expires_at: '2026-11-08T12:01:00.000Z' }));
    expect(heading(pending[0])).toBe('<b>#12 · Rest timer</b> · draft');
    expect(text(pending[0]).endsWith(`\n\n${DISCARD_PENDING_LINE}`)).toBe(true);
    expect(pending[0]!.target_outbox_id).toBeDefined();

    const discarded = s.render(s.set({ state: 'cancelled', undo_expires_at: null }), { closed: 'discarded' });
    expect(heading(discarded[0])).toBe('<b>#12 · Rest timer</b> · draft');
    expect(text(discarded[0]).endsWith('\n\nDiscarded')).toBe(true);
  });

  it('approved: #n · title with no draft marker', () => {
    const s = setup();
    s.send(s.render(s.task));
    const approved = s.render(s.set({ state: 'queued' }));
    expect(heading(approved[0])).toBe('<b>#12 · Rest timer</b>');
  });
});

describe('closing the /cancel discard reply (spec 1-14b, review loop 1)', () => {
  function discarded() {
    const s = setup();
    s.send(s.render(s.task));
    const pending = s.set({ state: 'discard_pending', undo_expires_at: '2026-11-08T12:01:00.000Z' });
    s.send(s.render(pending));
    return { ...s, pending };
  }

  it('the reply carries Undo bound to the card UNDO command, expiring with the window', () => {
    const s = discarded();
    const [reply] = discardReply(s.pending, 77, s.env);
    expect(reply).toMatchObject({ kind: DISCARD_REPLY, task_id: s.task.id });
    expect(text(reply)).toBe(DISCARD_PENDING_LINE);
    expect(keyboardOf(reply)).toHaveLength(1);
    const data = (keyboardOf(reply)[0]![0] as { text: string; callback_data: string }).callback_data;
    expect(s.ts.store.getCallback(data.slice('cb:'.length))).toMatchObject({ command: UNDO, task_id: s.task.id, expires_at: '2026-11-08T12:01:00.000Z' });
  });

  it('undone: the Draft card is restored and every open reply (sent or edited into Which Task?) reads Restored with no keyboard', () => {
    const s = discarded();
    const [sent] = s.send(discardReply(s.pending, 77, s.env));
    const [edited] = s.send(discardEdit(s.pending, 88, s.env));
    const drafts = s.render(s.set({ state: 'awaiting_approval', undo_expires_at: null }));
    const closes = drafts.filter((d) => d.kind === DISCARD_REPLY);
    expect(closes.map((d) => d.target_outbox_id)).toEqual([sent, edited]);
    for (const close of closes) expect(close.payload).toEqual({ method: 'editMessageText', params: { text: 'Restored', reply_markup: { inline_keyboard: [] } } });
    expect(drafts.filter((d) => d.kind === DRAFT_CARD)).toHaveLength(1);

    // Closed once: later renders of the open card leave the replies alone.
    s.send(closes);
    expect(s.render(s.ts.store.getTask(s.task.id)!).filter((d) => d.kind === DISCARD_REPLY)).toEqual([]);
  });

  it('undo_expired: the replies read Discarded; a failed reply is left alone', () => {
    const s = discarded();
    const [sent] = s.send(discardReply(s.pending, 77, s.env));
    const failed = s.ts.store.enqueueOutbox(CHAT_ID, discardReply(s.pending, 78, s.env), null, NOW)[0]!;
    s.ts.store.markOutboxFailed(failed.id, 3, '400: bad');
    const drafts = s.render(s.set({ state: 'cancelled', undo_expires_at: null }), { closed: 'discarded' });
    const closes = drafts.filter((d) => d.kind === DISCARD_REPLY);
    expect(closes).toEqual([
      { kind: DISCARD_REPLY, task_id: s.task.id, target_outbox_id: sent, payload: { method: 'editMessageText', params: { text: 'Discarded', reply_markup: { inline_keyboard: [] } } } },
    ]);
  });

  it('a discarded draft whose card was never sent still closes its reply', () => {
    const s = setup();
    const pending = s.set({ state: 'discard_pending', undo_expires_at: '2026-11-08T12:01:00.000Z' });
    s.send(discardReply(pending, 77, s.env));
    const drafts = s.render(s.set({ state: 'cancelled', undo_expires_at: null }), { closed: 'discarded' });
    expect(drafts.map((d) => [d.kind, text(d)])).toEqual([[DISCARD_REPLY, 'Discarded']]);
  });
});

