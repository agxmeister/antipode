import { activeCriteria, type ContractRow, type CriterionRow, type DraftQuestionRow, type IntakeMessageRow } from '../core/domain/contract.ts';
import type { EvidenceRefusal, IntegrationFailureNote, Lap, LastLap, ParkedFinding } from '../core/domain/loop.ts';
import type { RoleLimits } from '../core/domain/role.ts';
import type { Stage } from '../core/domain/stage.ts';
import type { ValidatorOutput } from '../core/domain/stage-output/index.ts';
import type { Task, TaskState } from '../core/domain/task.ts';
import type { Store } from '../core/ports/store.ts';
import type { EvidenceRow } from '../core/domain/evidence.ts';
import { STATE_WORDS } from '../core/domain/state-words.ts';
import { oneLine } from '../core/domain/text.ts';

/** The rows an Intake brief is rendered from (AD-4). */
export interface IntakeBrief {
  draftId: string;
  title: string | null;
  evidenceKinds: readonly string[];
  /** The message or inbox file the draft came from. */
  source: IntakeMessageRow | undefined;
  contract: ContractRow | undefined;
  criteria: readonly CriterionRow[];
  questions: readonly DraftQuestionRow[];
  /** The latest Owner and bot messages after the source, oldest first. */
  messages: readonly IntakeMessageRow[];
  /** The Task the source is about (spec 1-14c): its state, how it was chosen (`TARGET_ORIGIN`), its active criteria. */
  target?: { taskNo: number; title: string | null; state: TaskState; resumeState?: TaskState | null; origin: string | null; criteria: readonly CriterionRow[] };
  /** With no target: the open numbered Tasks of the Project, newest first, at most 8 (spec 1-14c). */
  openTasks?: ReadonlyArray<{ taskNo: number; title: string | null; state: TaskState }>;
  /** On a rerun: the clarifying question Intake asked and the Owner's answer. */
  answer?: { question: string; answer: string };
  /** A draft promoted from a Parking Lot finding (spec 1-17): its source Task, the criterion it names when live, its note. */
  promoted?: { taskNo: number | null; title: string | null; pNo: number; criterion?: { acNo: number; text: string }; note: string };
}

/** The `promoted` part of an Intake brief, for a draft with `source_finding_id`; none otherwise. */
export function promotedOf(store: Pick<Store, 'parkedFinding' | 'getTask' | 'criteriaOf'>, task: Task): { promoted?: NonNullable<IntakeBrief['promoted']> } {
  if (task.source_finding_id == null) return {};
  const finding = store.parkedFinding(task.source_finding_id);
  const source = finding === undefined ? undefined : store.getTask(finding.task_id);
  if (finding === undefined || source === undefined) return {};
  const match = /^AC(\d+)$/.exec(finding.criterion_id);
  const criterion = match === null ? undefined : activeCriteria(store.criteriaOf(source.id)).find((row) => row.ac_no === Number(match[1]));
  return {
    promoted: {
      taskNo: source.task_no,
      title: source.title ?? null,
      pNo: finding.p_no,
      ...(criterion === undefined ? {} : { criterion: { acNo: criterion.ac_no, text: criterion.text } }),
      note: finding.note,
    },
  };
}

/** How the brief says the target was chosen, by `TARGET_ORIGIN`. */
function targetOrigin(origin: string | null, taskNo: number, inReview: boolean): string {
  if (origin === 'reply:correction_prompt') return `The Owner sent the source as a reply to "What should change on #${taskNo}?"${inReview ? ' after reviewing it' : ''}.`;
  if (origin === 'reply:review_card' || origin === 'reply:review') return `The Owner sent the source as a reply to #${taskNo}'s Review.`;
  if (origin === 'reply:stuck_card') return `The Owner sent the source as a reply to #${taskNo}'s Stuck card ("Or reply to amend or drop a criterion.").`;
  if (origin === 'number') return `The source names #${taskNo}.`;
  if (origin === 'answer') return `The Owner picked #${taskNo} in answer to your question.`;
  return `The Owner sent the source as a reply to a message about #${taskNo}.`;
}

const SENDER_LABEL = { owner: 'Owner', bot: 'Antipode', inbox: 'Inbox file' } as const;

/** The Intake part of the brief: everything Intake reads, from rows only (AD-4, AD-21). */
export function renderIntakeBrief(brief: IntakeBrief): string {
  const lines = [
    '## Intake',
    '',
    `This draft's id is \`${brief.draftId}\`. The Project can produce these Evidence kinds: ${brief.evidenceKinds.join(', ')}.`,
    'Propose `required_evidence` only from that list. When the Owner asks for something no kind can show, give the closest kind',
    'and set `infeasible` to what was asked for and what you propose instead.',
    '',
  ];
  if (brief.source !== undefined) {
    lines.push(`### Source (${SENDER_LABEL[brief.source.sender]})`, '', brief.source.text, '');
  }
  const promoted = brief.promoted;
  if (promoted !== undefined) {
    const source = `#${promoted.taskNo ?? '?'}${promoted.title === null ? '' : ` ${promoted.title}`}`;
    lines.push('### Promoted finding', '', `The Owner promoted P${promoted.pNo} from the Parking Lot of ${source} to a Task of its own.`);
    if (promoted.criterion !== undefined) lines.push(`It was found against #${promoted.taskNo ?? '?'}'s AC${promoted.criterion.acNo}: ${promoted.criterion.text}`);
    lines.push(`Finding: ${promoted.note}`, '');
    if (brief.contract === undefined) lines.push('Draft it as a new Task: return exactly one `new_draft` and nothing else. Any other output drops the draft.', '');
  }
  const target = brief.target;
  if (target !== undefined) {
    lines.push(`### Target Task #${target.taskNo}`, '', targetOrigin(target.origin, target.taskNo, target.state === 'in_review' || (target.state === 'paused' && target.resumeState === 'in_review')));
    if (target.title !== null) lines.push(`Title: ${target.title}`);
    const paused = target.state === 'paused' && target.resumeState != null ? ` (paused while ${target.resumeState})` : '';
    const words = STATE_WORDS[target.state] === target.state ? '' : `, ${STATE_WORDS[target.state]}`;
    lines.push(`State: ${target.state}${paused}${words}`);
    lines.push('', ...criteriaLines(target.criteria), '');
  }
  if (brief.openTasks !== undefined && brief.openTasks.length > 0) {
    lines.push('### Open Tasks', '', ...brief.openTasks.map((t) => `- #${t.taskNo}${t.title === null ? '' : ` ${t.title}`} · ${t.state}`), '');
  }
  if (brief.answer !== undefined) {
    lines.push('### Your question', '', `You asked: ${brief.answer.question}`, `The Owner answered: ${brief.answer.answer}`, 'Act on the answer; do not ask again.', '');
  }
  if (brief.contract !== undefined) {
    lines.push(`### Current draft (version ${brief.contract.version})`, '');
    if (brief.title !== null) lines.push(`Title: ${brief.title}`);
    lines.push(`Goal: ${brief.contract.goal}`, '');
    for (const criterion of brief.criteria) {
      const flags = criterion.status === 'dropped' ? ' (dropped)' : criterion.infeasible_wanted === null ? '' : ` (can't evidence ${criterion.infeasible_wanted})`;
      lines.push(`- AC${criterion.ac_no} [${criterion.required_evidence}]${flags}: ${criterion.text}`);
    }
    lines.push('');
  }
  const answered = brief.questions.filter((question) => question.answer !== null);
  const open = brief.questions.filter((question) => question.answer === null);
  if (answered.length > 0) {
    lines.push('### Answered questions', '', ...answered.map((question) => `- Q${question.q_no} ${question.text} → ${question.answer}`), '');
  }
  if (open.length > 0) {
    lines.push('### Unanswered questions', '', ...open.map((question) => `- Q${question.q_no} ${question.text}`), '');
  }
  if (brief.messages.length > 0) {
    lines.push('### Recent messages', '', ...brief.messages.map((message) => `- ${SENDER_LABEL[message.sender]}: ${message.text}`), '');
  }
  lines.push('### What to return', '');
  const amend = (task: string) =>
    `- A change to the criteria (add, drop or rewrite one): one \`amendment\` with \`task\` ${task}, \`criteria\` the whole revised set (give \`ac\` for every criterion you keep; \`required_evidence\` only from the kinds above) and \`changes\`, one short line for the Owner such as "Drop AC2".`;
  const stop = (task: string) => `- Stopping the Task: one \`cancel\` with \`task\` ${task}.`;
  const split = '- With an `amendment` or a `cancel`, work the Owner wants as a separate Task: one `new_draft` alongside it.';
  if (target !== undefined) {
    if (target.state === 'in_review') {
      lines.push(`- A change that keeps these criteria: one \`correction\` with \`task\` ${target.taskNo} and \`note\`, the change in one or two sentences for the Implementer.`);
    }
    lines.push(amend(String(target.taskNo)), stop(String(target.taskNo)), split);
    if (brief.answer === undefined) {
      lines.push('- When you cannot tell which criteria the Owner means: a `question` with one quick answer per candidate (`AC1`, `AC2`), and one `not_actionable` instruction.');
    }
  } else {
    lines.push(
      brief.contract === undefined
        ? '- A request for work: one `new_draft` with a short title, the goal, numbered criteria and at most two questions (quick answers when the answer is closed).'
        : `- A revision of this draft: one \`new_draft\` with the whole revised contract; give \`ac\` for every criterion you keep. Answers to the questions go in a \`draft_reply\` with \`draft_id\` \`${brief.draftId}\`.`,
    );
    if (brief.openTasks !== undefined && brief.openTasks.length > 0) {
      lines.push(amend('the number of the Open Task it is about'), stop('that number'), split);
      if (brief.answer === undefined) {
        lines.push('- When the source is about one of the Open Tasks but you cannot tell which: a `question` with one quick answer per candidate, written `#n title`, and one `not_actionable` instruction.');
      }
    }
  }
  lines.push('- Nothing to do: one `not_actionable` with the reason.', '');
  return lines.join('\n');
}

/** The rows a loop Role's brief is rendered from (AD-4, AD-21). */
export interface LoopBrief {
  role: string;
  title: string | null;
  goal: string | null;
  /** `antipod/<task_no>-<slug>`; null before the Task has a number. */
  branch: string | null;
  /** Active criteria, `AC<n>` order. */
  criteria: readonly CriterionRow[];
  /** What ended the previous lap; absent before the first one. */
  lastLap?: LastLap;
  laps: readonly Lap[];
  /** Open Parking Lot findings. */
  parked: readonly ParkedFinding[];
  budget: { used: number; limit: number };
  /** A Triage deciding on a spent Iteration Budget (AD-3). */
  budgetSpent: boolean;
  /** A Triage deciding on a blocked Implementer: its `park` stops the Task like `stuck` (AD-3). */
  blocked: boolean;
  /** A Validator in Evidence mode (state `verifying`). */
  verifying?: boolean;
  /** The round's current Evidence rows, for the Validator in Evidence mode. */
  evidence?: readonly EvidenceLine[];
  /** `prior/index.json`: the previous Review round's Evidence (AD-7); empty in round 1. */
  prior?: readonly PriorEntry[];
  /** The real path of `ANTIPOD_PRIOR`. */
  priorDir?: string;
  /** The Owner's Correction this round answers, until the next Review: for the Evidence Producer and the Evidence-mode Validator (AD-8). */
  correction?: string;
  /** For the Evidence Producer: why the Task's latest Evidence was refused, if it was. */
  refusal?: EvidenceRefusal;
  /** Each Evidence artifact the last Evidence-mode Validator did not accept, with its note. */
  rejected?: readonly RejectedEvidence[];
  /** For the Evidence Producer: the Recipe's `demo` step, or null when the Recipe declares no Demo. */
  demoStep?: string | null;
  /** A bootstrap Task (AD-13): the Implementer makes one small visible change and nothing else. */
  bootstrap?: boolean;
}

/** One current Evidence row as the Evidence-mode brief lists it. */
export interface EvidenceLine {
  id: string;
  /** `AC<n>`. */
  criterion_id: string;
  kind: string;
  caption: string;
  degraded: string | null;
  /** The `evidence_id` of the before image this artifact is the after of. */
  before_of: string | null;
  /** Absolute real path of the file. */
  file: string;
}

export interface PriorEntry {
  evidence_id: string;
  criterion_id: string;
  kind: string;
  caption: string;
  degraded: string | null;
  /** Absolute path of its copy in `ANTIPOD_PRIOR`. */
  file: string;
}

export interface RejectedEvidence {
  evidence_id: string;
  /** `AC<n>` when the row is known. */
  criterion_id: string | null;
  note: string;
}

/** The note of an artifact the Validator gave no verdict for. */
export const NO_VERDICT_NOTE = 'the Validator gave no verdict for it';

/**
 * What the Implementer reads of a rejection (AD-8): every verdict that did not show its criterion, and
 * every current row of the round that got no verdict.
 */
export function rejectedEvidence(output: ValidatorOutput, rows: readonly EvidenceRow[]): RejectedEvidence[] {
  const criterion = new Map(rows.map((row) => [row.id, row.criterion_id]));
  const verdicts = output.evidence_verdicts ?? [];
  const lines: RejectedEvidence[] = verdicts
    .filter((verdict) => !verdict.shows_criterion)
    .map((verdict) => ({ evidence_id: verdict.evidence_id, criterion_id: criterion.get(verdict.evidence_id) ?? null, note: verdict.note }));
  for (const row of rows) {
    if (!verdicts.some((verdict) => verdict.evidence_id === row.id)) lines.push({ evidence_id: row.id, criterion_id: row.criterion_id, note: NO_VERDICT_NOTE });
  }
  return lines;
}

function criteriaLines(criteria: readonly CriterionRow[]): string[] {
  if (criteria.length === 0) return ['(no active criteria)'];
  return criteria.map((criterion) => `- AC${criterion.ac_no} [${criterion.required_evidence}]: ${criterion.text}`);
}

function findingLines(findings: ReadonlyArray<{ criterion_id: string; note: string }>): string[] {
  return findings.map((finding) => `- ${finding.criterion_id}: ${finding.note}`);
}

/** A code fence longer than any backtick run in `text`, so the text cannot close it early. */
export function fenceFor(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  return '`'.repeat(Math.max(3, longest + 1));
}

/** The last lap's blocking findings and failed test, as the Implementer and Triage briefs show them. */
function failureLines(lap: LastLap): string[] {
  const lines: string[] = [];
  if (lap.blocking.length > 0) lines.push('Blocking findings of the Validator:', ...findingLines(lap.blocking), '');
  if (lap.testFailure !== undefined) {
    const how = lap.testFailure.outcome === 'timeout' ? 'timed out' : `exited ${lap.testFailure.exit_code}`;
    const tail = lap.testFailure.log_tail ?? '';
    const fence = fenceFor(tail);
    lines.push(`The Recipe \`test\` step ${how}. The tail of its log:`, '', fence, tail, fence, '');
  }
  return lines;
}

/**
 * Integration after Accept failed (AD-13): the reason and its detail; for a conflict, how to rebase the
 * Branch with the narrow rebase permissions the Implementer has (Owner decision 2026-12-03).
 */
function integrationLines(note: IntegrationFailureNote): string[] {
  const head = `Integration after Accept failed (${note.reason})`;
  const lines = note.detail.includes('\n')
    ? [`${head}:`, '', fenceFor(note.detail), note.detail, fenceFor(note.detail), '']
    : [`${head}: ${note.detail}`, ''];
  if (note.reason === 'conflict') {
    lines.push(
      'Your Branch conflicts with `main`. Run `git rebase origin/main`, resolve each stop (edit the files, `git add` them),',
      'and finish with `git rebase --continue`. `git rebase --skip` and `git rebase --abort` are allowed too; nothing else rebases.',
      '',
    );
  }
  return lines;
}

/** What the Evidence Producer and Validator lap left for the Implementer (AD-8): a failed ingest or rejected Evidence. */
function evidenceLines(lap: EvidenceRefusal, rejected: readonly RejectedEvidence[] | undefined): string[] {
  const lines: string[] = [];
  if (lap.evidenceMissing !== undefined) lines.push(`The Evidence Producer's output was refused: ${lap.evidenceMissing}`, '');
  const output = lap.evidenceRejected;
  if (output !== undefined) {
    const items = rejected ?? rejectedEvidence(output, []);
    lines.push('The Validator rejected the Evidence:');
    if (output.verdict !== 'pass') lines.push(`- verdict: ${output.verdict}`);
    lines.push(...items.map((item) => `- ${item.evidence_id}${item.criterion_id === null ? '' : ` (${item.criterion_id})`}: ${item.note}`));
    lines.push(...findingLines(output.findings), '');
  }
  return lines;
}

/** One Evidence row of a brief; a caption or reason never breaks out of its line. */
function evidenceLine(id: string, row: Pick<EvidenceLine, 'criterion_id' | 'kind' | 'caption' | 'degraded' | 'file'>, beforeOf: string | null = null): string {
  const degraded = row.degraded === null ? '' : ` · degraded: ${oneLine(row.degraded)}`;
  const before = beforeOf === null ? '' : ` · before_of: ${beforeOf}`;
  return `- ${id} · ${row.criterion_id} · ${row.kind} · ${oneLine(row.caption)}${degraded}${before} · ${row.file}`;
}

function priorEntryLines(prior: readonly PriorEntry[]): string[] {
  return prior.map((entry) => evidenceLine(entry.evidence_id, entry));
}

/** The Evidence the Owner saw when they asked for the Correction (CAP-28), for the Implementer. */
function reviewedLines(prior: readonly PriorEntry[]): string[] {
  if (prior.length === 0) return [];
  return ['### Previous Evidence', '', 'What the Owner saw in the last Review, before the Correction; open the files it is about.', ...priorEntryLines(prior), ''];
}

/** What counts as before/after Evidence (AD-8, DESIGN `before-after-composite`), as the Producer and the Validator read it. */
const BEFORE_AFTER_FORMS = [
  '- a `composite`;',
  '- or a labelled pair in the same list, the after image with `before_of` naming the before one;',
  '- or, for a video, the new one with `before_of` naming the previous one.',
];

/** What the Evidence Producer must show after a Correction (CAP-22). */
function producerCorrectionLines(correction: string | undefined): string[] {
  if (correction === undefined) return [];
  return [
    '### Correction',
    '',
    `This round answers a Correction from the Owner: ${correction}`,
    '',
    'If it changed something visible, show that before and after against the previous Evidence:',
    ...BEFORE_AFTER_FORMS,
    'Without it the Validator rejects the Evidence.',
    '',
  ];
}

/** What the Evidence-mode Validator must check after a Correction (AD-8, CAP-22). */
function verifierCorrectionLines(correction: string | undefined, prior: readonly PriorEntry[]): string[] {
  if (correction === undefined) return [];
  return [
    '### Correction',
    '',
    `This round answers a Correction from the Owner: ${correction}`,
    '',
    'If it changed something visible, at least one artifact above must show that before and after against the previous Evidence:',
    ...BEFORE_AFTER_FORMS,
    'If none does, report a blocking finding that says what is missing, with verdict `blocking`.',
    'If it changed nothing visible, no before/after is needed.',
    '',
    ...(prior.length === 0 ? [] : ["The previous Review's Evidence, to compare with; give no verdict for it:", ...priorEntryLines(prior), '']),
  ];
}

function priorLines(brief: LoopBrief): string[] {
  const prior = brief.prior ?? [];
  if (prior.length === 0) return ['`ANTIPOD_PRIOR` is empty: this is the first Review round.', ''];
  return [
    `\`ANTIPOD_PRIOR\`${brief.priorDir === undefined ? '' : ` (${brief.priorDir})`} holds the previous Review's Evidence as \`<evidence_id>.<ext>\`, listed in \`prior/index.json\`:`,
    ...priorEntryLines(prior),
    '',
  ];
}

/**
 * The bootstrap's ask (AD-13): it checks the Recipe, not a feature, so the Implementer makes one small change
 * that every declared Evidence kind will show, and nothing else.
 */
function bootstrapLines(criteria: readonly CriterionRow[]): string[] {
  const kinds = [...new Set(criteria.map((criterion) => criterion.required_evidence))].join(', ');
  return [
    '### Bootstrap',
    '',
    `This Task checks that the Project's Recipe produces Evidence (${kinds}); it is never merged.`,
    'Make one small, visible change that every one of those Evidence kinds will show, and nothing else:',
    'no refactoring, no new features, no other files touched.',
    '',
  ];
}

/** What the Evidence Producer is told about the Demo (Owner decision 2026-11-30). */
function demoLines(step: string | null | undefined): string[] {
  if (step === undefined) return [];
  if (step === null) return ['The Recipe declares no Demo: return `demo: null`.', ''];
  return [
    `The Recipe declares a Demo: run \`antipod step ${step}\` and return \`demo\` with the file's \`name\` (relative to that step's`,
    "`ANTIPOD_OUT`) and `what_to_try`, one line on what the Owner should try. Return `demo: null` when this Task changes nothing the",
    'Owner can try. The Demo is not Evidence and needs no criterion.',
    '',
  ];
}

/** The loop part of the brief for the Implementer, Validator, Evidence Producer and Triage Roles (AD-4, AD-21, CAP-19). */
export function renderLoopBrief(brief: LoopBrief): string {
  const lines: string[] = ['## Task', ''];
  if (brief.title !== null) lines.push(`Title: ${brief.title}`);
  if (brief.goal !== null) lines.push(`Goal: ${brief.goal}`);
  if (brief.branch !== null) lines.push(`Branch: \`${brief.branch}\``);
  lines.push('', '### Acceptance criteria', '', ...criteriaLines(brief.criteria), '');
  const lap = brief.lastLap;
  switch (brief.role) {
    case 'implementer': {
      if (brief.bootstrap === true) lines.push(...bootstrapLines(brief.criteria));
      const blocked = lap?.implementer.status === 'blocked';
      const evidence = lap === undefined ? [] : evidenceLines(lap, brief.rejected);
      const corrected = lap?.correction !== undefined || lap?.integration !== undefined;
      if (lap !== undefined && (corrected || blocked || lap.blocking.length > 0 || lap.testFailure !== undefined || lap.triageReason !== undefined || evidence.length > 0)) {
        lines.push('### What the last lap left', '');
        // The Owner reviewed the last Review and asked for this change (CAP-28).
        if (lap.correction !== undefined) lines.push(`Correction from the Owner: ${lap.correction}`, '');
        if (lap.integration !== undefined) lines.push(...integrationLines(lap.integration));
        if (blocked) lines.push(`The previous Implementer reported itself blocked: ${lap.implementer.summary}`, '');
        lines.push(...failureLines(lap));
        if (lap.triageReason !== undefined) lines.push(`Triage's reason: ${lap.triageReason}`, '');
        lines.push(...evidence);
      }
      if (lap?.correction !== undefined) lines.push(...reviewedLines(brief.prior ?? []));
      if (brief.parked.length > 0) {
        lines.push('### Parked findings', '', 'These wait in the Parking Lot for the Owner; do not work on them.', ...brief.parked.map((p) => `- P${p.p_no} ${p.criterion_id}: ${p.note}`), '');
      }
      break;
    }
    case 'validator':
      if (brief.verifying === true) {
        const evidence = brief.evidence ?? [];
        lines.push(
          '### Evidence to judge',
          '',
          'This is Evidence mode. Open each file below and judge whether it shows its criterion; captions are claims, not proof.',
          'Return one `evidence_verdicts` entry per artifact, with its id. Verdict `pass` only when every artifact shows its criterion.',
          '',
        );
        if (evidence.length === 0) lines.push('(no Evidence)');
        for (const row of evidence) lines.push(evidenceLine(row.id, row, row.before_of));
        lines.push('', ...verifierCorrectionLines(brief.correction, brief.prior ?? []));
        break;
      }
      lines.push(
        '### What to judge',
        '',
        'Judge the Branch as it is in this worktree against every criterion above. Read the code and run Recipe steps;',
        'nothing anyone has said about the work counts as a verdict.',
        '',
      );
      if (brief.parked.length > 0) {
        lines.push('### Already parked', '', 'These findings already wait in the Parking Lot for the Owner: do not report them again.', ...brief.parked.map((p) => `- P${p.p_no} ${p.criterion_id}: ${p.note}`), '');
      }
      break;
    case 'evidence-producer':
      lines.push(
        '### What to produce',
        '',
        'At least one artifact for every criterion above, of the kind it requires (a `composite` also counts as a `screenshot` or `render`).',
        brief.bootstrap === true
          ? 'This is a bootstrap: every kind must really be produced, and an artifact marked `degraded` does not stand in for one.'
          : 'If you cannot produce that kind, give the closest one and mark it `degraded` with the reason; unmarked, it is refused.',
        'Each `name` is relative to the `ANTIPOD_OUT`',
        'of a step you ran (`antipod step evidence`); `antipod-evidence ... --out <ANTIPOD_OUT>/<file>` writes there too.',
        'Files are at most 50 MB; videos are .mp4 (or .mov, .m4v) of at most 60 s.',
        '',
        ...priorLines(brief),
        ...producerCorrectionLines(brief.correction),
        ...(brief.refusal === undefined ? [] : ['### Why the last Evidence was refused', '', ...evidenceLines(brief.refusal, brief.rejected)]),
        ...demoLines(brief.demoStep),
      );
      break;
    case 'triage': {
      if (lap?.implementer.status === 'blocked') lines.push('### The Implementer is blocked', '', lap.implementer.summary, '');
      if (lap !== undefined && (lap.blocking.length > 0 || lap.testFailure !== undefined)) lines.push('### What the last lap left', '', ...failureLines(lap));
      if (lap !== undefined && lap.nonblocking.length > 0) lines.push("### The Validator's non-blocking findings", '', ...findingLines(lap.nonblocking), '');
      lines.push('### Laps so far', '');
      if (brief.laps.length === 0) lines.push('(none)');
      for (const each of brief.laps) lines.push(`- Lap ${each.n} (${each.status}): ${each.summary}`);
      lines.push('', `Iteration Budget: ${brief.budget.used}/${brief.budget.limit} used.`, '');
      if (brief.budgetSpent) {
        lines.push(
          'The Iteration Budget is spent: whatever you decide, the Task stops here for the Owner, who can raise the budget,',
          'amend the criteria or cancel. Make `reason` the one line the Owner should read.',
          '',
        );
      } else if (brief.blocked) {
        lines.push(
          'The blocked work was never pushed or tested, so it cannot be parked: choose `rerun` or `stuck`.',
          'A `park` stops the Task for the Owner like `stuck`, with your reason.',
          '',
        );
      }
      break;
    }
    default:
      break;
  }
  return lines.join('\n');
}

/**
 * The Stage brief, rendered from rows only (AD-21): number, Role, attempt and how to run Recipe steps;
 * for Intake the draft (`renderIntakeBrief`), for the loop Roles the contract and what the loop left
 * (`renderLoopBrief`).
 */
export function renderBrief(task: Task, stage: Stage, limits: RoleLimits, context?: IntakeBrief | LoopBrief): string {
  const name = task.task_no === null ? 'a draft Task (no number yet)' : `Task #${task.task_no}`;
  if (context !== undefined && 'draftId' in context) {
    return [
      `# Antipode Stage brief`,
      '',
      `You are running the ${stage.role} Role for ${name}, attempt ${stage.attempt} of ${limits.retries + 1}.`,
      '',
      renderIntakeBrief(context),
      'Your final answer is the structured output the schema asks for.',
      '',
    ].join('\n');
  }
  return [
    `# Antipode Stage brief`,
    '',
    `You are running the ${stage.role} Role for ${name}, attempt ${stage.attempt} of ${limits.retries + 1}.`,
    '',
    ...(context === undefined ? [] : [renderLoopBrief(context)]),
    'Run Recipe steps only with `antipod step <name>`, for example `antipod step build`. It blocks until the step ends,',
    'exits with the step\'s exit code and prints the path of its log and of its output directory (`ANTIPOD_OUT`).',
    '',
    'Your final answer is the structured output the schema asks for.',
    '',
  ].join('\n');
}
