import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REVIEW_TOAST } from '../../src/app/review.ts';
import type { Task } from '../../src/core/domain/task.ts';
import { fakeCalls, type FakeRun } from '../helpers/claude.ts';
import { bootFakeDaemon, stopDaemons, type DaemonHarness } from '../helpers/daemon.ts';
import { createTempRemote, git, type TempRemote } from '../helpers/git.ts';
import { CHAT_ID, tapUpdate, textUpdate } from '../helpers/telegram.ts';

afterEach(stopDaemons);

/** The example Recipe under test (spine AD-24: the end-to-end smoke test registers it). */
const OPENSCAD_RECIPE = readFileSync(fileURLToPath(new URL('../../recipes/examples/openscad.yaml', import.meta.url)), 'utf8');
const MODEL = 'cube([20, 10, 4]);\n';
/** A model the fake `openscad` refuses, as a parser error would. */
const BROKEN = 'cube([20, 10, 4] // BROKEN\n';

/**
 * A fake `openscad` capability (AD-19): it needs `main.scad` in its cwd, fails on one marked BROKEN, and
 * writes a PNG or an STL to the path after `-o`.
 */
const FAKE_OPENSCAD = `#!/bin/sh
out=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    *) shift ;;
  esac
done
[ -f main.scad ] || { echo "ERROR: main.scad not found" >&2; exit 1; }
if grep -q BROKEN main.scad; then echo "ERROR: Parser error in file main.scad, line 1: syntax error" >&2; exit 1; fi
case "$out" in
  *.png) printf 'fake png render of main.scad' > "$out" ;;
  *) printf 'solid main\\nendsolid main\\n' > "$out" ;;
esac
echo "exported $out"
`;

const done = (summary: string): FakeRun => ({ structured_output: { status: 'done', summary } });
const pass: FakeRun = { structured_output: { verdict: 'pass', findings: [] } };
const HOLD: FakeRun = { structured_output: { status: 'done', summary: 'held' }, sleepMs: 60_000 };
const ARTIFACTS = [
  { name: 'iso.png', criterion_id: 'AC1', kind: 'render', degraded: null, caption: 'the cube from an angle, 2 mm taller' },
  { name: 'main.stl', criterion_id: 'AC2', kind: 'file', degraded: null, caption: 'the exported STL' },
];
const produce = (artifacts: unknown[] = ARTIFACTS): FakeRun => ({ steps: ['evidence'], structured_output: { artifacts, demo: null } });
const verify: FakeRun = { verifyEvidence: {} };
/** The bootstrap's lap: Implementer, Validator, Evidence Producer, Validator in Evidence mode. */
const LAP = [done('made the cube 2 mm taller'), pass, produce(), verify];

/** A feature contract waiting in the inbox: complete, so it needs no Intake Stage (AD-5). */
const FEATURE = `title: Fillet
goal: Round the top edges.
criteria:
  - text: the top edges are rounded
    required_evidence: render
`;

interface Smoke extends DaemonHarness {
  remote: TempRemote;
  mainBefore: string;
  /** Pushes one update with the next update id. */
  push(update: (id: number) => Parameters<DaemonHarness['tg']['pushUpdates']>[0]): void;
  register(messageId: number): void;
  texts(): string[];
  bootstrap(no?: number): Task | undefined;
}

async function smoke(runs: FakeRun[], files: Record<string, string> = {}): Promise<Smoke> {
  const remote = createTempRemote();
  const mainBefore = remote.commit({ 'antipod.yaml': OPENSCAD_RECIPE, 'main.scad': MODEL, ...files });
  const scratch = mkdtempSync(join(tmpdir(), 'antipod-openscad-'));
  const openscad = join(scratch, 'openscad');
  writeFileSync(openscad, FAKE_OPENSCAD);
  chmodSync(openscad, 0o755);
  const h = await bootFakeDaemon({ runs, config: { capabilities: { openscad } } });
  let updateId = 0;
  const s: Smoke = {
    ...h,
    remote,
    mainBefore,
    push(update) {
      updateId += 1;
      h.tg.pushUpdates(update(updateId));
    },
    register(messageId) {
      s.push((id) => textUpdate(id, `/register ${remote.dir}`, { messageId }));
    },
    texts: () => h.tg.callsOf('sendMessage').map((call) => String(call['text'])),
    bootstrap: (no = 1) => {
      const project = h.daemon.store.projectByChat(CHAT_ID);
      return project === undefined ? undefined : h.daemon.store.taskByNo(project.id, no);
    },
  };
  return s;
}

function stateOf(s: Smoke, no = 1): string | undefined {
  return s.bootstrap(no)?.state;
}

/** The newest sent text and keyboard of the Review card. */
function reviewCard(s: Smoke): { text: string; buttons: Array<{ text: string; callback_data: string }>; messageId: number } {
  const send = s.daemon.store.outboxOfChat(CHAT_ID).find((row) => row.kind === 'review_card' && row.payload.method === 'sendMessage' && row.status === 'sent');
  if (send === undefined) throw new Error('no Review card sent');
  let text = '';
  let markup: { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } | undefined;
  for (const row of s.daemon.store.rendersOfMessage(CHAT_ID, send.sent_message_id!)) {
    if (row.status !== 'sent') continue;
    if (typeof row.payload.params['text'] === 'string') text = row.payload.params['text'];
    if (row.payload.params['reply_markup'] !== undefined) markup = row.payload.params['reply_markup'] as typeof markup;
  }
  return { text, buttons: markup?.inline_keyboard.flat() ?? [], messageId: send.sent_message_id! };
}

describe('end-to-end smoke: the openscad example Recipe bootstraps over the fake Telegram (AD-24, CAP-3)', () => {
  it('/register, the bootstrap Review, Accept, 10 s: released, Project active, Branch gone, main unchanged; a waiting feature starts', async () => {
    const s = await smoke([...LAP, HOLD], { '.antipod/inbox/fillet.yaml': FEATURE });
    s.register(5);
    await vi.waitFor(() => expect(s.texts()).toContain('Hinge registered · bootstrap running'), { timeout: 15_000 });
    expect(s.tg.callsOf('sendMessage').find((call) => call['text'] === 'Hinge registered · bootstrap running')).toMatchObject({
      disable_notification: true,
      reply_parameters: { message_id: 5, allow_sending_without_reply: true },
    });
    const boot = s.bootstrap()!;
    expect(boot).toMatchObject({ kind: 'bootstrap', title: 'Bootstrap · Recipe check' });
    expect(s.daemon.store.criteriaOf(boot.id).map((c) => [`AC${c.ac_no}`, c.required_evidence])).toEqual([
      ['AC1', 'render'],
      ['AC2', 'file'],
    ]);

    // The inbox feature is approved while the bootstrap runs: it waits at the gate.
    await vi.waitFor(() => expect(s.daemon.store.tasksInStates(['awaiting_approval'])).toHaveLength(1), { timeout: 15_000 });
    const draft = s.daemon.store.tasksInStates(['awaiting_approval'])[0]!;
    expect((await s.daemon.coordinator.approveDraft(draft.id, { config_sha: s.mainBefore, evidence_kinds: ['render', 'file'] })).ok).toBe(true);

    await vi.waitFor(() => expect(stateOf(s)).toBe('in_review'), { timeout: 30_000 });
    await vi.waitFor(() => expect(reviewCard(s).buttons.map((b) => b.text)).toEqual(['Accept', 'Request changes']));
    await s.daemon.tick();
    expect(s.daemon.store.getTask(draft.id)).toMatchObject({ state: 'queued', task_no: 2, waiting_reason: 'bootstrap' });

    // The Review: one silent media message per criterion, then the loud card titled from the contract.
    const media = s.tg.effective().filter((call) => ['sendPhoto', 'sendDocument'].includes(call.method));
    expect(media.map((call) => [call.method, call.payload['caption'], call.payload['disable_notification']])).toEqual([
      ['sendPhoto', '<b>#1 · AC1</b> ✅ the cube from an angle, 2 mm taller', true],
      ['sendDocument', '<b>#1 · AC2</b> ✅ the exported STL', true],
    ]);
    const card = reviewCard(s);
    expect(card.text.split('\n')[0]).toBe('<b>#1 · Bootstrap · Recipe check</b>');
    expect(card.text).toContain('AC1 ✅ AC2 ✅');
    // The Implementer was asked for one small visible change and nothing else.
    expect(fakeCalls(s.fake)[0]!.stdin).toContain('### Bootstrap');

    // Re-register while the bootstrap is open: no new Task.
    s.register(6);
    await vi.waitFor(() => expect(s.texts()).toContain('Hinge registered'), { timeout: 15_000 });
    expect(s.bootstrap(3)).toBeUndefined();

    // Accept: `Accepted.`, the card shows `✅ Accepted` with Undo.
    s.push((id) => tapUpdate(id, card.buttons.find((b) => b.text === 'Accept')!.callback_data, { messageId: card.messageId }));
    await vi.waitFor(() => expect(s.tg.callsOf('answerCallbackQuery').map((call) => call['text'])).toContain(REVIEW_TOAST.bootstrapAccepted));
    await vi.waitFor(() => expect(reviewCard(s).buttons.map((b) => b.text)).toEqual(['Undo']));
    expect(reviewCard(s).text.endsWith('\n\n✅ Accepted')).toBe(true);

    // Undo within the window: the Review keyboard is back, same round, the Project not yet accepted.
    const undo = reviewCard(s).buttons.find((b) => b.text === 'Undo')!;
    s.push((id) => tapUpdate(id, undo.callback_data, { messageId: card.messageId }));
    await vi.waitFor(() => expect(s.tg.callsOf('answerCallbackQuery').map((call) => call['text'])).toContain(REVIEW_TOAST.undone));
    await vi.waitFor(() => expect(reviewCard(s).buttons.map((b) => b.text)).toEqual(['Accept', 'Request changes']));
    expect(stateOf(s)).toBe('in_review');
    expect(s.bootstrap()?.review_round).toBe(1);
    expect(s.daemon.store.projectByChat(CHAT_ID)?.bootstrap_accepted_at ?? null).toBeNull();

    // Accept again.
    const again = reviewCard(s).buttons.find((b) => b.text === 'Accept')!;
    s.push((id) => tapUpdate(id, again.callback_data, { messageId: card.messageId }));
    await vi.waitFor(() => expect(s.tg.callsOf('answerCallbackQuery').map((call) => call['text']).filter((t) => t === REVIEW_TOAST.bootstrapAccepted)).toHaveLength(2));
    await vi.waitFor(() => expect(reviewCard(s).buttons.map((b) => b.text)).toEqual(['Undo']));
    expect(stateOf(s)).toBe('accept_pending');
    const branch = `antipod/1-bootstrap-recipe-check`;
    expect(git(s.remote.dir, 'branch', '--list', branch)).not.toBe('');

    // 10 s pass: released, never integrated.
    s.clock.advance(10_001);
    await s.daemon.tick();
    await vi.waitFor(() => expect(stateOf(s)).toBe('released'));
    await vi.waitFor(() => expect(s.daemon.store.effectsOfTask(boot.id).find((row) => row.kind === 'delete_branch')?.status).toBe('done'));
    await vi.waitFor(() => expect(reviewCard(s).text.endsWith('\n\n✅ Project active')).toBe(true));
    expect(reviewCard(s).buttons).toEqual([]);
    expect(s.tg.callsOf('editMessageText').map((call) => String(call['text'])).filter((text) => text.endsWith('✅ Project active'))).toHaveLength(1);
    expect(s.daemon.store.projectByChat(CHAT_ID)?.bootstrap_accepted_at).toBe(s.clock.now().toISOString());
    expect(git(s.remote.dir, 'branch', '--list', 'antipod/1-*')).toBe('');
    expect(git(join(s.daemon.paths.data, 'repos', 'hinge.git'), 'for-each-ref', 'refs/heads/antipod/1-*', 'refs/remotes/origin/antipod/1-*')).toBe('');
    expect(existsSync(join(s.daemon.paths.data, 'worktrees', 'hinge', '1'))).toBe(false);
    expect(s.remote.sha('main')).toBe(s.mainBefore);
    // No release reply, no Integration.
    expect(s.daemon.store.effectsOfTask(boot.id).map((row) => row.kind)).not.toContain('integrate');
    expect(s.daemon.store.outboxOfChat(CHAT_ID).filter((row) => row.kind === 'released')).toEqual([]);

    // The gate opens: the feature starts.
    await s.daemon.tick();
    await vi.waitFor(() => expect(s.daemon.store.getTask(draft.id)?.state).toBe('implementing'));

    // Re-register after release: no new bootstrap.
    s.register(7);
    await vi.waitFor(() => expect(s.texts().filter((text) => text === 'Hinge registered')).toHaveLength(2), { timeout: 15_000 });
    expect(s.daemon.store.tasksInStates(['queued'])).toEqual([]);
  });

  it('test fails on the first lap: cancelled(onboarding_blocked), the loud notice and the test log; re-register starts a new bootstrap', async () => {
    const s = await smoke([done('made the cube taller'), HOLD], {});
    s.remote.commit({ 'main.scad': BROKEN });
    s.register(5);
    await vi.waitFor(() => expect(stateOf(s)).toBe('cancelled'), { timeout: 30_000 });
    expect(s.bootstrap()).toMatchObject({ cancel_reason: 'onboarding_blocked', budget_used: 1 });
    const headline = "Hinge can't start: Recipe produces no visual Evidence (test failed).";
    await vi.waitFor(() => expect(s.tg.callsOf('sendDocument')).toHaveLength(1));
    expect(s.tg.callsOf('sendMessage').find((call) => call['text'] === headline)).toMatchObject({ disable_notification: false });
    const log = s.tg.callsOf('sendDocument')[0]!;
    expect(log).toMatchObject({ caption: 'test log', disable_notification: true });
    // No Implementer rerun; the Branch is kept.
    expect(fakeCalls(s.fake)).toHaveLength(1);
    expect(git(s.remote.dir, 'branch', '--list', 'antipod/1-*')).toBe('antipod/1-bootstrap-recipe-check');

    // Re-register after the block: bootstrap #2.
    s.register(6);
    await vi.waitFor(() => expect(s.texts().filter((text) => text === 'Hinge registered · bootstrap running')).toHaveLength(2), { timeout: 15_000 });
    expect(s.bootstrap(2)).toMatchObject({ kind: 'bootstrap', title: 'Bootstrap · Recipe check' });
  });

  it('Evidence missing: the Producer lists no file Evidence; the notice names the evidence step and attaches its log', async () => {
    const s = await smoke([done('made the cube taller'), pass, produce(ARTIFACTS.slice(0, 1)), HOLD]);
    s.register(5);
    await vi.waitFor(() => expect(stateOf(s)).toBe('cancelled'), { timeout: 30_000 });
    expect(s.bootstrap()?.cancel_reason).toBe('onboarding_blocked');
    await vi.waitFor(() => expect(s.tg.callsOf('sendDocument')).toHaveLength(1));
    expect(s.texts()).toContain("Hinge can't start: Recipe produces no visual Evidence (evidence failed).");
    expect(s.tg.callsOf('sendDocument')[0]).toMatchObject({ caption: 'evidence log' });
    const document = s.tg.callsOf('sendDocument')[0]!['document'];
    expect(document).toBeDefined();
    expect(fakeCalls(s.fake)).toHaveLength(3);
  });

  it('a Degraded artifact of another kind does not stand in for a declared kind: the bootstrap is blocked (CAP-3, retro A14)', async () => {
    const standIn = ARTIFACTS.map((item) => ({ ...item, kind: 'measurement', degraded: 'no renderer here' }));
    const s = await smoke([done('made the cube taller'), pass, produce(standIn), HOLD]);
    s.register(5);
    await vi.waitFor(() => expect(stateOf(s)).toBe('cancelled'), { timeout: 30_000 });
    const missing = s.daemon.store.stageEventsOfTask(s.bootstrap()!.id).find((row) => row.event_type === 'evidence_missing')!;
    expect(missing.payload).toContain('a bootstrap accepts no Degraded stand-in');
  });

  it('a Stage that keeps failing: the notice names the Stage with the last failure and sends no document', async () => {
    const s = await smoke([{ result: false, exit: 1, stderr: 'boom\n' }]);
    s.register(5);
    await vi.waitFor(() => expect(stateOf(s)).toBe('cancelled'), { timeout: 30_000 });
    expect(s.bootstrap()).toMatchObject({ cancel_reason: 'onboarding_blocked', stuck_reason: null });
    await vi.waitFor(() => expect(s.texts().some((text) => text.startsWith("Hinge can't start"))).toBe(true));
    const notice = s.texts().find((text) => text.startsWith("Hinge can't start"))!;
    const [headline, failure] = notice.split('\n');
    expect(headline).toBe("Hinge can't start: Recipe produces no visual Evidence (implementer Stage failed).");
    expect(failure).toMatch(/^last failure: \S+ \(exit 1: boom\)$/);
    expect(s.tg.callsOf('sendDocument')).toEqual([]);
    expect(fakeCalls(s.fake)).toHaveLength(3);
  });
});
