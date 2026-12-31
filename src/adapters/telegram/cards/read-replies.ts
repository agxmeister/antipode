import { STATE_WORDS } from '../../../core/domain/state-words.ts';
import type { Task, TaskState, WaitingReason } from '../../../core/domain/task.ts';
import type { OutboxDraft } from '../../../core/domain/telegram.ts';
import { clip, ELLIPSIS, oneLine } from '../../../core/domain/text.ts';
import { CAPTION_LIMIT, escapeHtml, fit, replyTo, textMessage, TEXT_LIMIT, visibleLength, type CardEnv } from './card.ts';
import { evidenceMedia } from './evidence-media.ts';
import { reviewCardText } from './review.ts';

/**
 * Outbox kinds of the read-only commands (`/peek`, `/status`, `/evidence`, `/log`, spec 1-15). They are
 * replies queued directly, never Coordinator notices, all silent, and none ends in `_card`, so none is
 * ever a Task's card (AD-10).
 */
export const PEEK_REPLY = 'peek_reply';
export const STATUS_REPLY = 'status_reply';
export const EVIDENCE_ARCHIVE = 'evidence_archive';
export const REVIEW_ARCHIVE = 'review_archive';
export const LOG_REPLY = 'log_reply';
export const LOG_FILE = 'log_file';

/** Callback commands of the `Which Task?` buttons; bound to no state, so a tap always answers. */
export const PICK_PEEK = 'pick_peek';
export const PICK_EVIDENCE = 'pick_evidence';
export const PICK_LOG = 'pick_log';

/** Task states that run a Stage: what `/peek` looks at (spec 1-15). */
export const PEEK_STATES: readonly TaskState[] = ['implementing', 'testing', 'validating', 'triage', 'evidencing', 'verifying', 'integrating'];

/** Owner-facing copy of the read-only commands (EXPERIENCE State Patterns, spec 1-15). */
export const READ_COPY = {
  nothingRunning: 'Nothing running.',
  nextUp: (taskNo: number) => `Nothing running. Next up: #${taskNo}`,
  nothingToPeek: (taskNo: number, state: TaskState) => `#${taskNo} is ${STATE_WORDS[state]} — nothing to peek.`,
  noTasks: 'No Tasks yet. Send a request to start one.',
  noEvidence: 'No Evidence yet.',
  taskNoEvidence: (taskNo: number) => `#${taskNo} has no Evidence yet.`,
  noLogs: 'No Stage logs yet.',
} as const;

const TITLE_MAX = 80;
const LINE_MAX = 200;
const ELSEWHERE_MAX = 1_000;
const MINUTE_MS = 60_000;
/** Done shows only the newest few (EXPERIENCE Status list). */
export const DONE_SHOWN = 5;

function titleOf(task: Task): string {
  return oneLine(task.title ?? (task.kind === 'bootstrap' ? 'Bootstrap' : ''));
}

/** A Stage role as the Owner reads it: capitalized, dashes as spaces (`evidence-producer` → `Evidence producer`). */
export function roleName(role: string): string {
  const words = role.replace(/-/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// ---------------------------------------------------------------------------------------------- /peek

/** A file to show with a Peek: an image as a photo, a video as a video. */
export interface PeekVisual {
  file_path: string;
  video: boolean;
}

export interface PeekInput {
  task: Task;
  /** The Stage role (`implementer`). */
  role: string;
  /** The first line of the live stream, or the state words. */
  line: string;
  elapsedMs: number;
  visual?: PeekVisual | undefined;
}

/** `${Role} · ${line} · lap n/budget · n min` (DESIGN `peek-reply`), clipped to a caption. */
export function peekCaption(input: PeekInput): string {
  const minutes = Math.max(0, Math.floor(input.elapsedMs / MINUTE_MS));
  const role = escapeHtml(roleName(input.role));
  const tail = ` · lap ${input.task.budget_used}/${input.task.budget_limit} · ${minutes} min`;
  return fit((field) => `${role} · ${field}${tail}`, clip(oneLine(input.line), LINE_MAX), CAPTION_LIMIT);
}

/** The Peek reply: the visual with the caption, or the caption as text when there is none (DESIGN `Peek reply`). */
export function peekReply(input: PeekInput, replyToMessage: number | undefined): OutboxDraft[] {
  const caption = peekCaption(input);
  if (input.visual === undefined) return [textMessage(PEEK_REPLY, caption, { task_id: input.task.id, reply_to: replyToMessage })];
  const file = { file_path: input.visual.file_path };
  const params: Record<string, unknown> = input.visual.video ? { video: file, caption } : { photo: file, caption };
  if (replyToMessage !== undefined) params['reply_parameters'] = replyTo(replyToMessage);
  return [{ kind: PEEK_REPLY, task_id: input.task.id, payload: { method: input.visual.video ? 'sendVideo' : 'sendPhoto', params } }];
}

// -------------------------------------------------------------------------------------------- /status

export type StatusGroup = 'needs_you' | 'running' | 'queued' | 'done';

/** Which group each state is listed in, with its glyph (Owner decisions 2026-12-13); `discard_pending` is omitted. */
export const STATUS_PLACES: Readonly<Partial<Record<TaskState, { group: StatusGroup; glyph: string }>>> = {
  awaiting_approval: { group: 'needs_you', glyph: '❓' },
  in_review: { group: 'needs_you', glyph: '❓' },
  stuck: { group: 'needs_you', glyph: '🧱' },
  release_failed: { group: 'needs_you', glyph: '❌' },
  draft: { group: 'running', glyph: '⏳' },
  implementing: { group: 'running', glyph: '⏳' },
  testing: { group: 'running', glyph: '⏳' },
  validating: { group: 'running', glyph: '⏳' },
  triage: { group: 'running', glyph: '⏳' },
  evidencing: { group: 'running', glyph: '⏳' },
  verifying: { group: 'running', glyph: '⏳' },
  accept_pending: { group: 'running', glyph: '⏳' },
  integrating: { group: 'running', glyph: '⏳' },
  merged: { group: 'running', glyph: '⏳' },
  queued: { group: 'queued', glyph: '⏳' },
  waiting_on_dependencies: { group: 'queued', glyph: '⏳' },
  paused: { group: 'queued', glyph: '⏸' },
  released: { group: 'done', glyph: '📦' },
  cancelled: { group: 'done', glyph: '❌' },
};

/** The states listed under **Running**: what `Elsewhere:` counts. */
export const RUNNING_STATES: readonly TaskState[] = (Object.keys(STATUS_PLACES) as TaskState[]).filter((state) => STATUS_PLACES[state]?.group === 'running');

const GROUP_HEADERS: ReadonlyArray<[StatusGroup, string]> = [
  ['needs_you', 'Needs you'],
  ['running', 'Running'],
  ['queued', 'Queued'],
  ['done', 'Done'],
];

/** `https://t.me/c/<id>/<msg>`: a supergroup message link; undefined for a chat that is not a `-100…` supergroup. */
export function messageLink(chatId: number, messageId: number): string | undefined {
  const id = String(chatId);
  return id.startsWith('-100') && id.length > 4 ? `https://t.me/c/${id.slice(4)}/${messageId}` : undefined;
}

export interface StatusInput {
  /** The Project's Tasks; unnumbered ones are skipped. */
  tasks: readonly Task[];
  /** Link of each Needs you Task's latest card, by Task id. */
  links: ReadonlyMap<string, string>;
  /** The other bound Projects, display names, with their running count. */
  elsewhere: ReadonlyArray<{ name: string; running: number }>;
  /** Open Reviews across all Projects, as the backpressure gate counts them (AD-11). */
  openReviews: number;
  /** By Task id, the numbers of the dependencies a waiting Task still needs on `main`. */
  blockers: ReadonlyMap<string, readonly number[]>;
}

/** States whose line shows the lap (EXPERIENCE `Status list`). */
const LAP_STATES: readonly TaskState[] = ['implementing', 'testing', 'validating', 'triage', 'evidencing', 'verifying'];

/** Why a Task waits at a gate (EXPERIENCE State Patterns); `open_reviews` also needs the count. */
const WAITING_WORDS: Readonly<Record<Exclude<WaitingReason, 'open_reviews'>, string>> = {
  paused: 'Project paused',
  usage_window: 'waiting for usage window',
  concurrency: 'waiting for a free slot',
  bootstrap: 'waiting for the bootstrap Review',
  capability: 'waiting for a tool another Project is using',
};

/** The waiting reason of a Task's line, as the last scheduler tick stored it (at most a second old); undefined when there is none. */
function waitingWords(task: Task, input: StatusInput): string | undefined {
  if (task.state === 'waiting_on_dependencies') {
    const blockers = input.blockers.get(task.id) ?? [];
    return blockers.length === 0 ? undefined : `after ${blockers.map((no) => `#${no}`).join(', ')}`;
  }
  const reason = task.waiting_reason as WaitingReason | null;
  if (reason === null) return undefined;
  if (reason !== 'open_reviews') return WAITING_WORDS[reason];
  // Every Review was answered since the last tick: `0 open Reviews` would read as a fault.
  if (input.openReviews === 0) return undefined;
  return `waiting on ${input.openReviews} open Review${input.openReviews === 1 ? '' : 's'}`;
}

/** The state words, with the lap or the waiting reason where there is one; a Task waiting on others reads `queued`. */
function statusState(task: Task, input: StatusInput): string {
  const words = STATE_WORDS[task.state === 'waiting_on_dependencies' ? 'queued' : task.state];
  const lap = LAP_STATES.includes(task.state) ? ` (lap ${task.budget_used}/${task.budget_limit})` : '';
  const waiting = waitingWords(task, input);
  return `${words}${lap}${waiting === undefined ? '' : ` · ${waiting}`}`;
}

function statusLine(task: Task, glyph: string, link: string | undefined, input: StatusInput): string {
  const title = titleOf(task);
  const label = `${glyph} #${task.task_no}${title === '' ? '' : ` ${escapeHtml(clip(title, TITLE_MAX))}`} · ${statusState(task, input)}`;
  return link === undefined ? label : `<a href="${escapeHtml(link)}">${label}</a>`;
}

/** `Elsewhere: Unity 1 running · OpenSCAD idle`; undefined when there is no other Project. */
export function elsewhereLine(elsewhere: StatusInput['elsewhere']): string | undefined {
  if (elsewhere.length === 0) return undefined;
  const parts = elsewhere.map((each) => (each.running > 0 ? `${each.name} ${each.running} running` : `${each.name} idle`));
  return escapeHtml(clip(`Elsewhere: ${parts.join(' · ')}`, ELSEWHERE_MAX));
}

/**
 * The Status list (DESIGN `Status list`): bold **Needs you**, **Running**, **Queued** and **Done** (the newest
 * five) blocks, empty ones omitted, then `Elsewhere: …`; clipped to 4096 on whole group lines, `…` kept before the `Elsewhere:` line.
 */
export function statusText(input: StatusInput): string {
  const numbered = input.tasks.filter((task) => task.task_no !== null);
  const blocks: string[][] = [];
  if (numbered.length === 0) {
    blocks.push([escapeHtml(READ_COPY.noTasks)]);
  } else {
    for (const [group, header] of GROUP_HEADERS) {
      let tasks = numbered.filter((task) => STATUS_PLACES[task.state]?.group === group);
      if (group === 'done') {
        tasks = [...tasks].sort((a, b) => b.updated_at.localeCompare(a.updated_at) || (b.task_no as number) - (a.task_no as number)).slice(0, DONE_SHOWN);
      } else {
        tasks = [...tasks].sort((a, b) => (a.task_no as number) - (b.task_no as number));
      }
      if (tasks.length === 0) continue;
      const lines = tasks.map((task) => statusLine(task, STATUS_PLACES[task.state]!.glyph, group === 'needs_you' ? input.links.get(task.id) : undefined, input));
      blocks.push([`<b>${header}</b>`, ...lines]);
    }
  }
  const elsewhere = elsewhereLine(input.elsewhere);
  // Whole lines, so a link or bold tag is never cut; a blank line separates blocks.
  const lines = blocks.flatMap((block, index) => (index === 0 ? block : ['', ...block]));
  // The text always ends with `Elsewhere: …`: the group lines are clipped to leave room for it.
  const tail = elsewhere === undefined ? [] : ['', elsewhere];
  const full = [...lines, ...tail].join('\n');
  if (visibleLength(full) <= TEXT_LIMIT) return full;
  const kept: string[] = [];
  for (const line of lines) {
    if (visibleLength([...kept, line, ELLIPSIS, ...tail].join('\n')) > TEXT_LIMIT) break;
    kept.push(line);
  }
  return [...kept, ELLIPSIS, ...tail].join('\n');
}

/** The Status list as a silent reply to the command message. */
export function statusReply(input: StatusInput, replyToMessage: number | undefined): OutboxDraft[] {
  return [textMessage(STATUS_REPLY, statusText(input), { reply_to: replyToMessage })];
}

// ------------------------------------------------------------------------------------------ /evidence

/**
 * The Evidence archive (EXPERIENCE `Evidence archive`): the current Evidence rows of `review_round` as media
 * with their Review captions, then the round's Review card text with no buttons and no state line. One group,
 * every message a silent reply to the command message. No Demo.
 */
export function evidenceArchive(task: Task, replyToMessage: number | undefined, env: CardEnv): OutboxDraft[] {
  const taskNo = task.task_no as number;
  const round = task.review_round;
  const media = evidenceMedia(task, taskNo, round, env).map((draft): OutboxDraft => {
    const params = { ...draft.payload.params };
    if (replyToMessage !== undefined) params['reply_parameters'] = replyTo(replyToMessage);
    return { ...draft, kind: EVIDENCE_ARCHIVE, payload: { ...draft.payload, params } };
  });
  return [...media, textMessage(REVIEW_ARCHIVE, reviewCardText(task, taskNo, round, env), { task_id: task.id, round, reply_to: replyToMessage })];
}

// ----------------------------------------------------------------------------------------------- /log

/** One Stage attempt as the log shows it. */
export interface LogEntry {
  role: string;
  status: 'starting' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  reason: string | null;
  /** Ended minus started; for a running Stage, the time so far. */
  durationMs: number;
}

/** A file to attach after the text: a Stage transcript or a step log that exists. */
export interface LogAttachment {
  file_path: string;
  caption: string;
}

/** `~n min`, or `<1 min` under one minute. */
export function logDuration(ms: number): string {
  return ms < MINUTE_MS ? '<1 min' : `~${Math.round(ms / MINUTE_MS)} min`;
}

function logOutcome(entry: LogEntry): string {
  if (entry.status === 'succeeded') return 'done';
  if (entry.status === 'cancelled') return 'cancelled';
  if (entry.status === 'failed') return entry.reason === null || entry.reason.trim() === '' ? 'failed' : `failed: ${oneLine(entry.reason)}`;
  return 'running';
}

/** `${Role} · ${outcome} · ${duration}`. */
export function logLine(entry: LogEntry): string {
  return escapeHtml(clip(`${roleName(entry.role)} · ${logOutcome(entry)} · ${logDuration(entry.durationMs)}`, LINE_MAX));
}

/**
 * The Log reply's text: `<b>#n · title</b> · Stage log`, then one line per Stage attempt, oldest first; when
 * they overflow 4096, the oldest are dropped behind `… n earlier`.
 */
export function logText(task: Task, entries: readonly LogEntry[]): string {
  const name = titleOf(task);
  const title = `<b>#${task.task_no}${name === '' ? '' : ` · ${escapeHtml(clip(name, TITLE_MAX))}`}</b> · Stage log`;
  const lines = entries.map(logLine);
  const full = [title, ...lines].join('\n');
  if (visibleLength(full) <= TEXT_LIMIT) return full;
  for (let dropped = 1; dropped <= lines.length; dropped++) {
    const text = [title, `${ELLIPSIS} ${dropped} earlier`, ...lines.slice(dropped)].join('\n');
    if (visibleLength(text) <= TEXT_LIMIT) return text;
  }
  return title;
}

/** The Log reply: the text, then one silent document per attached file, each a reply to the command message. */
export function logReply(task: Task, entries: readonly LogEntry[], files: readonly LogAttachment[], replyToMessage: number | undefined): OutboxDraft[] {
  const drafts: OutboxDraft[] = [textMessage(LOG_REPLY, logText(task, entries), { task_id: task.id, reply_to: replyToMessage })];
  for (const file of files) {
    const params: Record<string, unknown> = { document: { file_path: file.file_path }, caption: fit((field) => field, oneLine(file.caption), CAPTION_LIMIT) };
    if (replyToMessage !== undefined) params['reply_parameters'] = replyTo(replyToMessage);
    drafts.push({ kind: LOG_FILE, task_id: task.id, payload: { method: 'sendDocument', params } });
  }
  return drafts;
}
