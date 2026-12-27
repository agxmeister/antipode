import { afterEach, describe, expect, it, vi } from 'vitest';
import { FAILURE } from '../../src/adapters/telegram/cards/failure.ts';
import { TelegramMessenger } from '../../src/adapters/telegram/messenger.ts';
import { reportFailedEffect, reportFailure } from '../../src/app/failures.ts';
import { Coordinator } from '../../src/core/coordinator/coordinator.ts';
import { EffectExecutor } from '../../src/core/coordinator/effects.ts';
import type { Effect } from '../../src/core/domain/effects.ts';
import { ulid } from '../../src/core/domain/ids.ts';
import { silentLog } from '../../src/core/ports/log.ts';
import { fakeClock } from '../helpers/clock.ts';
import { bootFakeDaemon, stopDaemons } from '../helpers/daemon.ts';
import { openTestStore, type TestStore } from '../helpers/store.ts';
import { CHAT_ID, fakeTelegram } from '../helpers/telegram.ts';
import { insertProject, insertTask } from '../adapters/telegram/fixtures.ts';

let open: TestStore[] = [];
afterEach(async () => {
  await stopDaemons();
  for (const s of open) s.close();
  open = [];
});

/** The executor, Coordinator and Telegram adapter wired as the daemon wires them; `texts` reads the outbox. */
function harness() {
  const ts = openTestStore();
  open.push(ts);
  const clock = fakeClock();
  const coordinator = new Coordinator({ store: ts.store, clock, policy: () => ({ limits: { iteration_budget: 5, undo_accept_ms: 10_000, undo_discard_ms: 60_000 }, roles: {} }) });
  const executor = new EffectExecutor(ts.store, clock, silentLog, { onFailed: (row, error) => reportFailedEffect(coordinator, silentLog, row, error) });
  coordinator.onEffectsCommitted(() => executor.notify());
  const messenger = new TelegramMessenger({ api: fakeTelegram().api, store: ts.store, clock, config: () => ({ ownerId: 1, staleAfterMs: 1, outboxRetries: 1, conflictDownAfterMs: 1 }) });
  executor.register('notify', (effect, row) => messenger.notify(effect, row));
  const project = insertProject(ts.store, CHAT_ID);
  const task = insertTask(ts.store, project.id, { task_no: 12 });
  const insert = (taskId: string | null, effect: Effect): string => {
    const effect_id = ulid();
    ts.store.insertEffect({ effect_id, task_id: taskId, kind: effect.kind, effect, status: 'pending', error: null, created_at: clock.now().toISOString(), finished_at: null });
    return effect_id;
  };
  const texts = () => ts.store.outboxOfChat(CHAT_ID).map((row) => row.payload.params['text']);
  return { ...ts, coordinator, executor, messenger, project, task, insert, texts };
}

describe('failed effects reach the Owner (retro A7)', () => {
  it('each failed effect of a Task queues its own failure notice naming the action and the error', async () => {
    const h = harness();
    h.executor.register('prepare_branch', () => {
      throw new Error('fatal: bad object\nmore');
    });
    const failed = [
      h.insert(h.task.id, { kind: 'prepare_branch', task_id: h.task.id }),
      h.insert(h.task.id, { kind: 'notify', notice_kind: 'no_such_card', task_id: h.task.id }),
      h.insert(h.task.id, { kind: 'start_stage', stage_id: 's', task_id: h.task.id, role: 'triage', attempt: 1 }),
    ];
    await h.executor.drain();
    expect(failed.map((id) => h.store.getEffect(id)?.status)).toEqual(['failed', 'failed', 'failed']);
    expect(h.texts()).toEqual([
      "⚠️ #12 couldn't prepare branch: fatal: bad object more",
      "⚠️ #12 couldn't send no such card: no template for notice no_such_card",
      "⚠️ #12 couldn't start the triage Stage: no_handler",
    ]);
    expect(h.store.outboxOfChat(CHAT_ID).map((row) => row.kind)).toEqual([FAILURE, FAILURE, FAILURE]);
    expect(h.store.latestNotify(h.task.id, FAILURE, `effect:${failed[0]}`)).toBeDefined();
  });

  it('a failed effect of a Project and no Task is told in the Project chat', async () => {
    const h = harness();
    h.insert(null, { kind: 'scan_inbox', project_id: h.project.id });
    await h.executor.drain();
    expect(h.texts()).toEqual(["⚠️ couldn't scan inbox: no_handler"]);
    expect(h.store.latestProjectNotify(h.project.id, FAILURE, 'effect:scan_inbox:no_handler')?.status).toBe('done');
  });

  it('a scan that keeps failing is told once per error, not once per scan', async () => {
    const h = harness();
    let error = 'ls-tree failed';
    h.executor.register('scan_inbox', () => {
      throw new Error(error);
    });
    const scan = async () => {
      h.insert(null, { kind: 'scan_inbox', project_id: h.project.id });
      await h.executor.drain();
    };
    await scan();
    await scan();
    expect(h.texts()).toEqual(["⚠️ couldn't scan inbox: ls-tree failed"]);
    error = 'disk full';
    await scan();
    expect(h.texts()).toEqual(["⚠️ couldn't scan inbox: ls-tree failed", "⚠️ couldn't scan inbox: disk full"]);
  });

  it('a failure notice whose renderer throws queues nothing more', async () => {
    const h = harness();
    const render = vi.fn(() => {
      throw new Error('template broke');
    });
    h.messenger.registerNotice(FAILURE, render);
    h.insert(h.task.id, { kind: 'remove_worktree', task_id: h.task.id });
    await h.executor.drain();
    expect(render).toHaveBeenCalledTimes(1);
    expect(h.store.effectsOfTask(h.task.id).map((row) => [row.kind, row.status])).toEqual([
      ['remove_worktree', 'failed'],
      ['notify', 'failed'],
    ]);
    expect(h.texts()).toEqual([]);
  });

  it('a notice that cannot be queued is logged and never rejects', async () => {
    const h = harness();
    const errors: Array<Record<string, unknown>> = [];
    const log = { ...silentLog, error: (fields: Record<string, unknown>) => void errors.push(fields) };
    await reportFailure(h.coordinator, log, { task_id: 'gone' }, 'k', "couldn't x", new Error('why'));
    expect(errors).toMatchObject([{ event: 'failure_notice_failed', task_id: 'gone', key: 'k' }]);
  });
});

describe('the daemon wiring (retro A7)', () => {
  it('a failed effect becomes a notice, and a failing scheduler step a desktop alert', async () => {
    const h = await bootFakeDaemon();
    const project = await h.daemon.coordinator.createProject('training');
    h.daemon.store.bindProjectChat(project.id, CHAT_ID);
    h.daemon.executor.register('scan_inbox', () => {
      throw new Error('git broke');
    });
    await h.daemon.coordinator.requestInboxScan(project.id);
    await vi.waitFor(() =>
      expect(h.tg.callsOf('sendMessage')).toMatchObject([{ text: "⚠️ couldn't scan inbox: git broke", disable_notification: true }]),
    );

    vi.spyOn(h.daemon.store, 'queuedTasks').mockImplementation(() => {
      throw new Error('database is locked');
    });
    await h.daemon.tick();
    await h.daemon.tick();
    expect(h.alerts).toEqual([{ title: 'Antipode scheduler failing', body: 'queued failed: database is locked. antipod.log has details.' }]);
  });
});
