import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { backOnlineCard } from '../../../src/adapters/telegram/cards/back-online.ts';
import {
  CAPTION_LIMIT,
  escapeHtml,
  fit,
  keyboard,
  TEXT_LIMIT,
  visibleLength,
  type CardEnv,
} from '../../../src/adapters/telegram/cards/card.ts';
import { clip } from '../../../src/core/domain/text.ts';
import { candidatesMessage, PICK_CANCEL } from '../../../src/adapters/telegram/cards/controls.ts';
import { deliveryFailedCard } from '../../../src/adapters/telegram/cards/delivery-failed.ts';
import { effectFailed, importFailed, recipeUnreadable, renderFailure } from '../../../src/adapters/telegram/cards/failure.ts';
import { formatMinutes, formatShare, formatTokens, projectCostText, taskCostText } from '../../../src/adapters/telegram/cards/cost.ts';
import { reviewCardText } from '../../../src/adapters/telegram/cards/review.ts';
import type { CostSample, UsageSample } from '../../../src/core/domain/usage.ts';
import { logText, messageLink, peekCaption, PICK_LOG, roleName, statusText, STATUS_PLACES } from '../../../src/adapters/telegram/cards/read-replies.ts';
import { renderStuckCard, STUCK_FOOTER } from '../../../src/adapters/telegram/cards/stuck-card.ts';
import { TASK_STATES, taskSchema, type Task } from '../../../src/core/domain/task.ts';
import { usageWindowResumedCard } from '../../../src/adapters/telegram/cards/usage-window-resumed.ts';
import { usageWindowWaitCard } from '../../../src/adapters/telegram/cards/usage-window-wait.ts';
import { ULID_PATTERN } from '../../../src/core/domain/ids.ts';
import { FAILURE, STUCK_CARD } from '../../../src/core/domain/notices.ts';
import { STATE_WORDS } from '../../../src/core/domain/state-words.ts';
import { fakeClock } from '../../helpers/clock.ts';
import { insertProject, insertTask } from './fixtures.ts';
import { openTestStore, type TestStore } from '../../helpers/store.ts';

let open: TestStore[] = [];
afterEach(() => {
  for (const s of open) s.close();
  open = [];
});

function env(timeZone = 'UTC'): CardEnv & { ts: TestStore } {
  const ts = openTestStore();
  open.push(ts);
  return { ts, store: ts.store, clock: fakeClock(), timeZone };
}

function text(drafts: ReturnType<typeof deliveryFailedCard.render>): string {
  return String(drafts[0]?.payload.params['text']);
}

describe('card helpers', () => {
  it('escapes HTML and measures visible length with tags removed and entities decoded', () => {
    expect(escapeHtml('a < b && "c" > d')).toBe('a &lt; b &amp;&amp; &quot;c&quot; &gt; d');
    expect(visibleLength('<b>#3 · AC1</b> &lt;ok&gt;')).toBe('#3 · AC1 <ok>'.length);
  });

  it('clip leaves short text alone and ends clipped text with …, never splitting a surrogate pair', () => {
    expect(clip('short', 10)).toBe('short');
    expect(clip('abcdef', 4)).toBe('abc…');
    const emoji = `ab${'😀'.repeat(3)}`;
    const clipped = clip(emoji, 4);
    expect(clipped).toBe('ab…');
    expect(clipped.length).toBeLessThanOrEqual(4);
  });

  it('fit clips a free-text field so the whole visible text is exactly 4096, or 1024 for a caption', () => {
    const long = '<x>'.repeat(3000);
    const message = fit((field) => `<b>#12 · title</b> ${field}`, long);
    expect(visibleLength(message)).toBe(TEXT_LIMIT);
    expect(message.endsWith('…')).toBe(true);
    expect(message).not.toContain('<x>');
    const caption = fit((field) => `<b>#12 · AC1</b> ✅ ${field}`, 'y'.repeat(2000), CAPTION_LIMIT);
    expect(visibleLength(caption)).toBe(CAPTION_LIMIT);
    expect(caption.endsWith('…')).toBe(true);
  });

  it('keyboard inserts one callbacks row per button and uses cb:<ulid> within 64 bytes', () => {
    const e = env();
    const markup = keyboard(e, [[{ text: 'Accept', command: 'accept', round: 2 }, { text: 'Request changes', command: 'request_changes', round: 2 }]]);
    const buttons = markup.inline_keyboard[0] ?? [];
    expect(buttons.map((b) => b.text)).toEqual(['Accept', 'Request changes']);
    for (const button of buttons) {
      expect(Buffer.byteLength(button.callback_data)).toBeLessThanOrEqual(64);
      const id = button.callback_data.slice(3);
      expect(button.callback_data.startsWith('cb:')).toBe(true);
      expect(id).toMatch(ULID_PATTERN);
      expect(e.store.getCallback(id)).toMatchObject({ round: 2, task_id: null, expires_at: null, args: {} });
    }
    expect(e.store.getCallback(buttons[0]!.callback_data.slice(3))?.command).toBe('accept');
  });
});

describe('notice templates', () => {
  it('usage_window_wait: ⏸ line with the local reset time, replying to the card', () => {
    const e = env('UTC');
    const [draft] = usageWindowWaitCard.render({ task_id: 't1', task_no: 12, resets_at: '2026-11-08T14:20:00.000Z', reply_to: 55 }, e);
    expect(draft).toMatchObject({
      kind: 'usage_window_wait',
      task_id: 't1',
      payload: { method: 'sendMessage', params: { text: '⏸ #12 waiting for usage window · resumes ~14:20', reply_parameters: { message_id: 55 } } },
    });
    const [berlin] = usageWindowWaitCard.render({ task_id: 't1', task_no: 12, resets_at: '2026-11-08T14:20:00.000Z' }, env('Europe/Berlin'));
    expect(berlin?.payload.params['text']).toBe('⏸ #12 waiting for usage window · resumes ~15:20');
    expect(berlin?.payload.params['reply_parameters']).toBeUndefined();
  });

  it('usage_window_resumed and back_online copy', () => {
    const e = env();
    expect(usageWindowResumedCard.render({ task_id: 't1', task_no: 12 }, e)[0]?.payload.params['text']).toBe('#12 resumed');
    expect(backOnlineCard.render({ tasks: 2 }, e)[0]?.payload.params['text']).toBe('Back online · 2 Tasks resumed.');
    expect(backOnlineCard.render({ tasks: 1 }, e)[0]?.payload.params['text']).toBe('Back online · 1 Task resumed.');
  });

  it('delivery_failed copy for a Review row, another Task row and no Task; the reason is escaped and clipped', () => {
    const e = env();
    expect(text(deliveryFailedCard.render({ task_no: 12, review: true, reason: '400: Bad <file>' }, e))).toBe(
      "❌ #12 Review couldn't be delivered: 400: Bad &lt;file&gt;",
    );
    expect(text(deliveryFailedCard.render({ task_no: 12, review: false, reason: 'x' }, e))).toBe("❌ #12 message couldn't be delivered: x");
    expect(text(deliveryFailedCard.render({ task_no: null, review: false, reason: 'x' }, e))).toBe("❌ Message couldn't be delivered: x");
    const long = text(deliveryFailedCard.render({ task_no: 12, review: true, reason: 'r'.repeat(10_000) }, e));
    expect(visibleLength(long)).toBe(TEXT_LIMIT);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('Stuck card (DESIGN stuck-card)', () => {
  const NOW = '2026-11-08T12:00:00.000Z';

  function stuckTask(e: ReturnType<typeof env>): Task {
    e.store.insertProject({ id: 'p1', name: 'training', paused_at: null, telegram_chat_id: -1, repo_url: null, exclusive_capabilities: [], created_at: NOW });
    const task = taskSchema.parse({
      id: 't1', project_id: 'p1', kind: 'feature', task_no: 12, state: 'stuck', current_stage_id: null, budget_used: 3, budget_limit: 3, review_round: 0,
      resume_state: null, stuck_reason: 'stored reason', waiting_reason: null, undo_expires_at: null, config_sha: null, title: 'Rest <timer>', slug: 'rest-timer', created_at: NOW, updated_at: NOW,
    });
    e.store.insertTask(task);
    for (const [i, summary] of ['first try', 'second try', 'third try', 'fourth try'].entries()) {
      const id = `s${i}`;
      e.store.insertStage({ id, task_id: 't1', role: 'implementer', attempt: 1, status: 'succeeded', reason: null, created_at: NOW, started_at: NOW, ended_at: NOW });
      e.store.setStageOutput(id, { status: 'done', summary });
    }
    return task;
  }

  function notice(task: Task, payload: Record<string, unknown>) {
    return { effect: { kind: 'notify' as const, notice_kind: STUCK_CARD, task_id: task.id, payload }, task, replyTo: undefined };
  }

  it('renders title, reason, the last three laps, the buttons and the footer', () => {
    const e = env();
    const task = stuckTask(e);
    const [draft] = renderStuckCard(notice(task, { reason: 'AC2 & AC3 conflict' }), e);
    expect(draft!.kind).toBe('stuck_card');
    expect(draft!.payload.params['text']).toBe(
      ['🧱 <b>#12 · Rest &lt;timer&gt;</b> · Stuck', 'AC2 &amp; AC3 conflict', '', 'Lap 2: second try', 'Lap 3: third try', 'Lap 4: fourth try', '', STUCK_FOOTER].join('\n'),
    );
    const markup = draft!.payload.params['reply_markup'] as { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> };
    expect(markup.inline_keyboard.map((row) => row.map((b) => b.text))).toEqual([['Raise budget +2', 'Cancel Task']]);
    const raise = e.store.getCallback(markup.inline_keyboard[0]![0]!.callback_data.slice(3));
    expect(raise).toMatchObject({ command: 'raise_budget', task_id: 't1', round: null, args: { amount: 2 } });
  });

  it('edits the sent card: confirm swaps the buttons, closed replaces buttons and footer with a state line; nothing without a sent card', () => {
    const e = env();
    const task = stuckTask(e);
    expect(renderStuckCard(notice(task, { mode: 'confirm' }), e)).toEqual([]);
    const [sent] = e.store.enqueueOutbox(-1, renderStuckCard(notice(task, { reason: 'why' }), e), null, NOW);
    const [confirm] = renderStuckCard(notice(task, { mode: 'confirm' }), e);
    expect(confirm).toMatchObject({ kind: 'stuck_card', target_outbox_id: sent!.id, payload: { method: 'editMessageText', params: { text: sent!.payload.params['text'] } } });
    const buttons = (confirm!.payload.params['reply_markup'] as { inline_keyboard: Array<Array<{ text: string }>> }).inline_keyboard;
    expect(buttons.map((row) => row.map((b) => b.text))).toEqual([['Confirm cancel #12', 'Keep']]);
    const [raised] = renderStuckCard(notice(task, { closed: 'raised', amount: 2 }), e);
    expect(raised!.payload.params['text']).toBe(['🧱 <b>#12 · Rest &lt;timer&gt;</b> · Stuck', 'why', '', 'Lap 2: second try', 'Lap 3: third try', 'Lap 4: fourth try', '', '⏳ Budget +2 · resuming'].join('\n'));
    expect(raised!.payload.params['reply_markup']).toEqual({ inline_keyboard: [] });
    const [cancelled] = renderStuckCard(notice(task, { closed: 'cancelled' }), e);
    expect(String(cancelled!.payload.params['text']).endsWith('Lap 4: fourth try\n\nCancelled')).toBe(true);
    const [paused] = renderStuckCard(notice(task, { closed: 'paused' }), e);
    expect(String(paused!.payload.params['text']).endsWith('Lap 4: fourth try\n\n⏸ Paused by you')).toBe(true);
    expect(paused!.payload.params['reply_markup']).toEqual({ inline_keyboard: [] });
    const [amended] = renderStuckCard(notice(task, { closed: 'amended' }), e);
    expect(String(amended!.payload.params['text']).endsWith('Lap 4: fourth try\n\n⏳ Amended · resuming')).toBe(true);
  });

  it('stuck on unsatisfiable dependencies: Cancel Task alone, also when Keep restores the buttons (2026-11-22)', () => {
    const e = env();
    const task = stuckTask(e);
    e.store.appendStageEvent({
      id: 'ev1', task_id: 't1', stage_id: null, event_type: 'deps_unsatisfiable', payload: '{}', status: 'applied', ignore_reason: null,
      from_state: 'waiting_on_dependencies', to_state: 'stuck', created_at: NOW,
    });
    const texts = (draft: { payload: { params: Record<string, unknown> } }) =>
      (draft.payload.params['reply_markup'] as { inline_keyboard: Array<Array<{ text: string }>> }).inline_keyboard.map((row) => row.map((b) => b.text));
    const [first] = renderStuckCard(notice(task, { reason: 'depends on cancelled #3' }), e);
    expect(texts(first!)).toEqual([['Cancel Task']]);
    expect(String(first!.payload.params['text']).endsWith(STUCK_FOOTER)).toBe(true);
    e.store.enqueueOutbox(-1, [first!], null, NOW);
    const [restored] = renderStuckCard(notice(task, { mode: 'restore' }), e);
    expect(texts(restored!)).toEqual([['Cancel Task']]);
  });
});

describe('State words (EXPERIENCE.md → Voice and Tone)', () => {
  it('give every Task state the words of the EXPERIENCE.md table', () => {
    const doc = readFileSync(new URL('../../../docs/planning-artifacts/ux-designs/ux-antipod-2026-11-05/EXPERIENCE.md', import.meta.url), 'utf8');
    const section = doc.slice(doc.indexOf('**State words.**'), doc.indexOf('\n## ', doc.indexOf('**State words.**')));
    const rows = [...section.matchAll(/^\| `([a-z_]+)` \| ([^|]+?) \|$/gm)];
    expect(rows).toHaveLength(TASK_STATES.length);
    const table = Object.fromEntries(rows.map((m) => [m[1], m[2]]));
    expect(Object.keys(STATE_WORDS).sort()).toEqual([...TASK_STATES].sort());
    expect(STATE_WORDS).toEqual(table);
  });
});

describe('read-only replies (spec 1-15)', () => {
  function task(overrides: Partial<Task> = {}): Task {
    return taskSchema.parse({
      id: 'T1', project_id: 'P1', kind: 'feature', task_no: 12, state: 'in_review', current_stage_id: null, budget_used: 2, budget_limit: 5,
      review_round: 1, resume_state: null, stuck_reason: null, waiting_reason: null, undo_expires_at: null, config_sha: null, title: 'Rest timer',
      created_at: '2026-11-08T12:00:00.000Z', updated_at: '2026-11-08T12:00:00.000Z', ...overrides,
    });
  }

  it('roleName capitalizes the role with dashes as spaces', () => {
    expect(roleName('evidence-producer')).toBe('Evidence producer');
    expect(roleName('implementer')).toBe('Implementer');
  });

  it('the Peek caption clips its line so the caption fits 1024', () => {
    const caption = peekCaption({ task: task(), role: 'implementer', line: 'x'.repeat(5000), elapsedMs: 59_000 });
    expect(caption.startsWith('Implementer · x')).toBe(true);
    expect(caption.endsWith('… · lap 2/5 · 0 min')).toBe(true);
    expect(visibleLength(caption)).toBeLessThanOrEqual(CAPTION_LIMIT);
  });

  it('a Needs you line from a non -100 chat has no link', () => {
    expect(messageLink(-100_123, 7)).toBe('https://t.me/c/123/7');
    expect(messageLink(-4567, 7)).toBeUndefined();
    expect(messageLink(4567, 7)).toBeUndefined();
    const links = new Map<string, string>();
    const link = messageLink(-4567, 7);
    if (link !== undefined) links.set('T1', link);
    expect(statusText({ tasks: [task()], links, elsewhere: [], openReviews: 0, blockers: new Map() })).toBe('<b>Needs you</b>\n❓ #12 Rest timer · ready for review');
  });

  it('the /status lap shows from implementing to verifying only, lap 0 after an amendment, and a held draft says why', () => {
    const line = (overrides: Partial<Task>) => statusText({ tasks: [task(overrides)], links: new Map(), elsewhere: [], openReviews: 0, blockers: new Map() }).split('\n')[1];
    const withLap = TASK_STATES.filter((state) => STATUS_PLACES[state] !== undefined && line({ state })!.includes('(lap 2/5)'));
    expect([...withLap].sort()).toEqual(['evidencing', 'implementing', 'testing', 'triage', 'validating', 'verifying']);
    expect(line({ state: 'implementing', budget_used: 0 })).toBe('⏳ #12 Rest timer · being implemented (lap 0/5)');
    expect(line({ state: 'draft', waiting_reason: 'usage_window' })).toBe('⏳ #12 Rest timer · being revised · waiting for usage window');
  });

  it('every state but discard_pending has a group', () => {
    expect(TASK_STATES.filter((state) => STATUS_PLACES[state] === undefined)).toEqual(['discard_pending']);
  });

  it('the /status text is clipped at 4096 on a whole line, then …, and still ends with the Elsewhere line', () => {
    const tasks = Array.from({ length: 200 }, (_, i) => task({ id: `T${i}`, task_no: i + 1, state: 'queued', title: `${'long title '.repeat(10)}<${i}>` }));
    const text = statusText({ tasks, links: new Map(), elsewhere: [{ name: 'Unity', running: 1 }], openReviews: 0, blockers: new Map() });
    expect(visibleLength(text)).toBeLessThanOrEqual(TEXT_LIMIT);
    expect(text.startsWith('<b>Queued</b>\n⏳ #1 ')).toBe(true);
    expect(text.endsWith('\n…\n\nElsewhere: Unity 1 running')).toBe(true);
    const plain = statusText({ tasks, links: new Map(), elsewhere: [], openReviews: 0, blockers: new Map() });
    expect(visibleLength(plain)).toBeLessThanOrEqual(TEXT_LIMIT);
    expect(plain.endsWith('\n…')).toBe(true);
  });

  it('the /log title omits a missing title', () => {
    expect(logText(task({ title: null }), [])).toBe('<b>#12</b> · Stage log');
  });

  it('the /log text drops the oldest lines behind … n earlier when it overflows', () => {
    const entries = Array.from({ length: 300 }, (_, i) => ({ role: 'implementer', status: 'failed' as const, reason: `reason ${i}`, durationMs: 90_000 }));
    const text = logText(task(), entries);
    expect(visibleLength(text)).toBeLessThanOrEqual(TEXT_LIMIT);
    const lines = text.split('\n');
    expect(lines[0]).toBe('<b>#12 · Rest timer</b> · Stage log');
    expect(lines[1]).toMatch(/^… \d+ earlier$/);
    const dropped = Number(/\d+/.exec(lines[1]!)![0]);
    expect(lines.length - 2 + dropped).toBe(300);
    expect(lines.at(-1)).toBe('Implementer · failed: reason 299 · ~2 min');
  });

  it('candidatesMessage binds its buttons to the given command, pick_cancel by default', () => {
    const e = env();
    const t = insertTask(e.ts.store, insertProject(e.ts.store, null).id, { task_no: 12 });
    const id = (drafts: ReturnType<typeof candidatesMessage>) =>
      String((drafts[0]!.payload.params['reply_markup'] as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard[0]![0]!.callback_data).slice(3);
    expect(e.store.getCallback(id(candidatesMessage([t], 1, e)))?.command).toBe(PICK_CANCEL);
    expect(e.store.getCallback(id(candidatesMessage([t], 1, e, PICK_LOG)))?.command).toBe(PICK_LOG);
  });
});

describe('the cost line and the Cost reply (spec 1-16, DESIGN cost-line)', () => {
  const sample = (over: Partial<CostSample> & { stage_id: string; task_id: string; project_id: string }): CostSample => ({
    role: 'implementer',
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 500_000,
    cache_creation_input_tokens: 0,
    cost_usd: null,
    duration_ms: 0,
    share: null,
    weekly_share: null,
    created_at: '2026-11-08T12:00:00.000Z',
    ...over,
  });

  /** A Task with one inserted Stage per sample, so the rows satisfy their foreign keys. */
  function withSamples(e: CardEnv & { ts: TestStore }, rows: Array<Partial<CostSample>>, overrides: Partial<Task> = {}) {
    const project = insertProject(e.ts.store, null, `p-${Math.random()}`);
    const task = insertTask(e.ts.store, project.id, { task_no: 12, title: 'Rest timer', ...overrides });
    const samples = rows.map((row, index) => {
      const stage_id = `${task.id}-s${index}`;
      e.ts.store.insertStage({ id: stage_id, task_id: task.id, role: row.role ?? 'implementer', attempt: 1, status: 'succeeded', reason: null, created_at: '2026-11-08T12:00:00.000Z', started_at: null, ended_at: null });
      const full = sample({ ...row, stage_id, task_id: task.id, project_id: project.id });
      e.ts.store.insertCostSample(full);
      return full;
    });
    return { project, task, samples };
  }

  it('formats tokens 850, 38k, 1.2M; minutes rounded, <1 min under one; share one decimal under 1', () => {
    expect([formatTokens(850), formatTokens(38_400), formatTokens(1_200_000), formatTokens(999_600)]).toEqual(['850', '38k', '1.2M', '1M']);
    expect([formatMinutes(59_999), formatMinutes(14 * 60_000 + 20_000), formatMinutes(90_000)]).toEqual(['<1 min', '~14 min', '~2 min']);
    expect([formatShare([3, null, 1]), formatShare([0.4]), formatShare([null]), formatShare([])]).toEqual(['4% window', '0.4% window', '— window', '— window']);
    expect(formatShare([0.96])).toBe('1% window');
  });

  it('Review line: three samples, 38k tokens, 14 min, shares 3 + 1 → the last block of the Review card', () => {
    const e = env();
    const { task } = withSamples(e, [
      { input_tokens: 20_000, output_tokens: 2_000, cache_creation_input_tokens: 0, duration_ms: 8 * 60_000, share: 3 },
      { role: 'validator', input_tokens: 10_000, output_tokens: 1_000, duration_ms: 4 * 60_000, share: null },
      { role: 'evidence-producer', input_tokens: 4_000, output_tokens: 500, cache_creation_input_tokens: 500, duration_ms: 2 * 60_000, share: 1 },
    ]);
    const card = reviewCardText(task, 12, 1, e);
    expect(card.split('\n').at(-1)).toBe('~38k tok · ~14 min · 4% window');
    expect(card.split('\n').at(-2)).toBe('');
  });

  it('No share: estimator only, the line reads `— window`; no samples, no line', () => {
    const e = env();
    const { task } = withSamples(e, [{ input_tokens: 38_000, duration_ms: 14 * 60_000 }]);
    expect(reviewCardText(task, 12, 1, e).split('\n').at(-1)).toBe('~38k tok · ~14 min · — window');
    const bare = insertTask(e.ts.store, task.project_id, { task_no: 13, title: 'Other' });
    expect(reviewCardText(bare, 13, 1, e)).toBe('<b>#13 · Other</b>');
  });

  it('/cost: This window, By Task (top 5 by tokens), This Project', () => {
    const e = env();
    const project = insertProject(e.ts.store, null, 'training');
    const tasks = new Map<string, Task>();
    const samples: CostSample[] = [];
    for (let n = 1; n <= 6; n++) {
      const task = insertTask(e.ts.store, project.id, { task_no: n, title: `Task ${n}` });
      tasks.set(task.id, task);
      samples.push(sample({ stage_id: `s${n}`, task_id: task.id, project_id: project.id, input_tokens: n * 1_000, duration_ms: 60_000, share: 1 }));
    }
    const latest: UsageSample = {
      id: 'u',
      five_hour_utilization: 42,
      five_hour_resets_at: '2026-11-08T19:05:00.000Z',
      weekly_utilization: 10,
      weekly_resets_at: '2026-11-12T00:00:00.000Z',
      source: 'reading',
      taken_at: '2026-11-08T12:00:00.000Z',
    };
    const now = new Date('2026-11-08T19:04:59.000Z');
    expect(projectCostText({ samples, tasks, latest, now }, e).split('\n')).toEqual([
      '<b>This window</b>',
      '42% used · resets ~19:05',
      '',
      '<b>By Task</b>',
      '#6 Task 6 · ~6k tok · ~1 min · 1% window',
      '#5 Task 5 · ~5k tok · ~1 min · 1% window',
      '#4 Task 4 · ~4k tok · ~1 min · 1% window',
      '#3 Task 3 · ~3k tok · ~1 min · 1% window',
      '#2 Task 2 · ~2k tok · ~1 min · 1% window',
      '',
      '<b>This Project</b>',
      '~21k tok · ~6 min · 6% window',
    ]);
    expect(projectCostText({ samples, tasks, latest: undefined, now }, e).split('\n').slice(0, 2)).toEqual(['<b>This window</b>', '—']);
    // The window has reset since the newest sample (retro R15).
    const reset = new Date('2026-11-08T19:05:00.000Z');
    expect(projectCostText({ samples, tasks, latest, now: reset }, e).split('\n').slice(0, 2)).toEqual(['<b>This window</b>', '—']);
    expect(projectCostText({ samples: [], tasks, latest, now }, e)).toBe('No usage recorded yet.');
  });

  it('/cost <n>: the title line, then one role line per Stage sample, oldest first; clipped to 4096', () => {
    const e = env();
    const { task, samples } = withSamples(
      e,
      [
        { input_tokens: 12_000, duration_ms: 6 * 60_000, share: 3 },
        { role: 'validator', input_tokens: 850, duration_ms: 30_000, share: null },
        { role: 'evidence-producer', input_tokens: 2_000, duration_ms: 2 * 60_000, share: 0.5 },
      ],
      { title: 'Rest <timer>' },
    );
    expect(taskCostText(task, samples).split('\n')).toEqual([
      '<b>#12 · Rest &lt;timer&gt;</b> · ~15k tok · ~9 min · 4% window',
      'Implementer · ~12k tok · ~6 min · 3% window',
      'Validator · ~850 tok · <1 min · — window',
      'Evidence producer · ~2k tok · ~2 min · 0.5% window',
    ]);
    const many = Array.from({ length: 200 }, (_, i) => sample({ stage_id: `m${i}`, task_id: task.id, project_id: task.project_id, input_tokens: 1_000 }));
    expect(visibleLength(taskCostText(task, many))).toBeLessThanOrEqual(TEXT_LIMIT);
    expect(taskCostText(task, many).endsWith('…')).toBe(true);
    expect(taskCostText(task, [])).toBe('No usage recorded yet.');
  });
});

describe('failure (Owner decision 2026-12-27)', () => {
  const render = (task: Task | undefined, payload?: Record<string, unknown>) =>
    renderFailure({ effect: { kind: 'notify', notice_kind: FAILURE, ...(payload === undefined ? {} : { payload }) }, task, replyTo: undefined });

  it('names the Task when it has a number, and only the failure for a Project or an unnumbered draft', () => {
    const e = env();
    const project = insertProject(e.ts.store, 1);
    const numbered = insertTask(e.ts.store, project.id, { task_no: 12 });
    const payload = { what: "couldn't send review card", reason: 'a < b' };
    expect(text(render(numbered, payload))).toBe("⚠️ #12 couldn't send review card: a &lt; b");
    expect(render(numbered, payload)[0]).toMatchObject({ kind: FAILURE, task_id: numbered.id });
    expect(text(render({ ...numbered, task_no: null }, payload))).toBe("⚠️ couldn't send review card: a &lt; b");
    expect(text(render(undefined, { what: importFailed('.antipod/inbox/a&b.yaml'), reason: 'x' }))).toBe("⚠️ couldn't import .antipod/inbox/a&amp;b.yaml: x");
    expect(text(render(undefined, { what: recipeUnreadable('c0ffee0123456789'), reason: 'x' }))).toBe('⚠️ Recipe unreadable at c0ffee0: x');
  });

  it('names a failed effect by what it was to do', () => {
    expect(effectFailed({ kind: 'notify', notice_kind: 'review_card' })).toBe("couldn't send review card");
    expect(effectFailed({ kind: 'start_stage', stage_id: 's', task_id: 't', role: 'evidence-producer', attempt: 1 })).toBe("couldn't start the evidence-producer Stage");
    expect(effectFailed({ kind: 'commit_contract', task_id: 't' })).toBe("couldn't commit contract");
  });

  it('throws without what and reason', () => {
    expect(() => render(undefined)).toThrow('needs payload.what');
  });
});
