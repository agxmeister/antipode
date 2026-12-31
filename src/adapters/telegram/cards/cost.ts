import type { Task } from '../../../core/domain/task.ts';
import type { OutboxDraft } from '../../../core/domain/telegram.ts';
import { countedTokens, type CostSample, type UsageSample } from '../../../core/domain/usage.ts';
import { clip, ELLIPSIS, oneLine } from '../../../core/domain/text.ts';
import { escapeHtml, localTime, textMessage, TEXT_LIMIT, visibleLength, type CardEnv } from './card.ts';
import { roleName } from './read-replies.ts';

/** The outbox kind of the `/cost` reply: silent, a reply to the command message (spec 1-16). */
export const COST_REPLY = 'cost_reply';
/** Callback command of a `Which Task?` button for `/cost`; bound to no state. */
export const PICK_COST = 'pick_cost';

/** Owner-facing copy of the cost reply (EXPERIENCE State Patterns, DESIGN Cost reply). */
export const COST_COPY = {
  none: 'No usage recorded yet.',
  thisWindow: 'This window',
  byTask: 'By Task',
  thisProject: 'This Project',
  noWindow: '—',
} as const;

/** How many Tasks **By Task** lists (DESIGN Cost reply). */
export const BY_TASK_SHOWN = 5;
const TITLE_MAX = 80;
const MINUTE_MS = 60_000;

/** `850`, `38k`, `1.2M`. */
export function formatTokens(tokens: number): string {
  if (tokens < 1_000) return String(Math.round(tokens));
  const thousands = Math.round(tokens / 1_000);
  if (thousands < 1_000) return `${thousands}k`;
  return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

/** `~14 min`, or `<1 min` under one minute. */
export function formatMinutes(ms: number): string {
  return ms < MINUTE_MS ? '<1 min' : `~${Math.round(ms / MINUTE_MS)} min`;
}

/** A percentage: one decimal under 1, else whole. */
export function formatPercent(value: number): string {
  // Rounded to one decimal first, so 0.96 reads `1`, not `1.0`.
  const tenths = Math.round(value * 10) / 10;
  return Math.abs(tenths) < 1 ? tenths.toFixed(1) : String(Math.round(value));
}

/** `4% window`, or `— window` when no share is known. */
export function formatShare(shares: readonly (number | null)[]): string {
  const known = shares.filter((share): share is number => share !== null);
  if (known.length === 0) return '— window';
  return `${formatPercent(known.reduce((sum, share) => sum + share, 0))}% window`;
}

/**
 * The cost line (DESIGN `cost-line`, spec 1-16): `~${tokens} tok · ~${minutes} min · ${share}% window`, summed
 * over `samples`: tokens as counted (input + output + cache creation), wall time, the sum of the known
 * five-hour shares. Undefined when there are no samples.
 */
export function costLine(samples: readonly CostSample[]): string | undefined {
  if (samples.length === 0) return undefined;
  const tokens = samples.reduce((sum, sample) => sum + countedTokens(sample), 0);
  const ms = samples.reduce((sum, sample) => sum + (sample.duration_ms ?? 0), 0);
  return `~${formatTokens(tokens)} tok · ${formatMinutes(ms)} · ${formatShare(samples.map((sample) => sample.share))}`;
}

function titleOf(task: Task): string {
  return oneLine(task.title ?? (task.kind === 'bootstrap' ? 'Bootstrap' : ''));
}

/** `#12 title`, escaped and clipped. */
function taskLabel(task: Task): string {
  const title = titleOf(task);
  return `#${task.task_no}${title === '' ? '' : ` ${escapeHtml(clip(title, TITLE_MAX))}`}`;
}

/** Whole lines up to 4096 visible characters, `…` in place of the rest. */
function clipLines(lines: readonly string[]): string {
  const full = lines.join('\n');
  if (visibleLength(full) <= TEXT_LIMIT) return full;
  const kept: string[] = [];
  for (const line of lines) {
    if (visibleLength([...kept, line, ELLIPSIS].join('\n')) > TEXT_LIMIT) break;
    kept.push(line);
  }
  return [...kept, ELLIPSIS].join('\n');
}

export interface ProjectCostInput {
  /** Every cost sample of the Project, oldest first. */
  samples: readonly CostSample[];
  /** The Project's Tasks, by id: the numbered ones are ranked under **By Task**. */
  tasks: ReadonlyMap<string, Task>;
  /** The newest `usage_samples` row, of any source. */
  latest: UsageSample | undefined;
  /** When the command is answered: a window that has reset since the sample is not shown. */
  now: Date;
}

/**
 * The Cost reply (DESIGN Cost reply): **This window** `${share}% used · resets ~HH:MM` (five-hour, the newest
 * sample; `—` without one or once it has reset), **By Task** the five numbered Tasks of the Project with the most tokens, each
 * `#n title · cost line`, and **This Project** the Project total. `No usage recorded yet.` without samples.
 */
export function projectCostText(input: ProjectCostInput, env: Pick<CardEnv, 'timeZone'>): string {
  if (input.samples.length === 0) return escapeHtml(COST_COPY.none);
  const window =
    input.latest === undefined || Date.parse(input.latest.five_hour_resets_at) <= input.now.getTime()
      ? COST_COPY.noWindow
      : `${formatPercent(input.latest.five_hour_utilization)}% used · resets ~${localTime(input.latest.five_hour_resets_at, env.timeZone)}`;
  const byTask = new Map<string, CostSample[]>();
  for (const sample of input.samples) {
    const task = input.tasks.get(sample.task_id);
    if (task === undefined || task.task_no === null) continue;
    byTask.set(task.id, [...(byTask.get(task.id) ?? []), sample]);
  }
  const ranked = [...byTask.entries()]
    .map(([taskId, samples]) => ({ task: input.tasks.get(taskId)!, samples, tokens: samples.reduce((sum, sample) => sum + countedTokens(sample), 0) }))
    .sort((a, b) => b.tokens - a.tokens || (a.task.task_no as number) - (b.task.task_no as number))
    .slice(0, BY_TASK_SHOWN);
  const lines = [`<b>${COST_COPY.thisWindow}</b>`, window];
  if (ranked.length > 0) {
    lines.push('', `<b>${COST_COPY.byTask}</b>`, ...ranked.map((each) => `${taskLabel(each.task)} · ${costLine(each.samples)}`));
  }
  lines.push('', `<b>${COST_COPY.thisProject}</b>`, costLine(input.samples) as string);
  return clipLines(lines);
}

/**
 * The Cost reply narrowed to one Task (EXPERIENCE Cost reply): `<b>#n · title</b> · cost line`, then one
 * `${Role} · cost line` per Stage sample, oldest first. `No usage recorded yet.` without samples.
 */
export function taskCostText(task: Task, samples: readonly CostSample[]): string {
  if (samples.length === 0) return escapeHtml(COST_COPY.none);
  const title = titleOf(task);
  const head = `<b>#${task.task_no}${title === '' ? '' : ` · ${escapeHtml(clip(title, TITLE_MAX))}`}</b> · ${costLine(samples)}`;
  return clipLines([head, ...samples.map((sample) => `${escapeHtml(roleName(sample.role))} · ${costLine([sample])}`)]);
}

/** A cost text as a silent reply to the command message. */
export function costReply(html: string, replyToMessage: number | undefined, taskId: string | null = null): OutboxDraft[] {
  return [textMessage(COST_REPLY, html, { task_id: taskId, reply_to: replyToMessage })];
}
