import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ONBOARDING_BLOCKED_NOTICE } from '../../../core/coordinator/transitions.ts';
import type { StepRun } from '../../../core/domain/step.ts';
import { projectDisplayName, type Task } from '../../../core/domain/task.ts';
import type { OutboxDraft } from '../../../core/domain/telegram.ts';
import { clip, oneLine } from '../../../core/domain/text.ts';
import { CAPTION_LIMIT, escapeHtml, fit, textMessage, TEXT_LIMIT, type CardEnv } from './card.ts';
import type { NoticeInput } from './index.ts';

/** The loud notice's outbox kind (AD-10 lists it among the kinds that make a sound). */
export const ONBOARDING_BLOCKED = ONBOARDING_BLOCKED_NOTICE;
/** The step log that follows the notice as a document: silent. */
export const ONBOARDING_LOG = 'onboarding_log';

const REASON_MAX = 300;

/** The newest run of `step` the notice names: for `evidence`, of the Stage that reported it; else of the Task. */
function failedRun(task: Task, step: string, stageId: unknown, env: CardEnv): StepRun | undefined {
  if (step === 'evidence') {
    return typeof stageId === 'string' ? env.store.stepRunsOfStage(stageId).find((run) => run.step === step) : undefined;
  }
  return env.store.stepRunsOfTask(task.id, step)[0];
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? oneLine(value) : undefined;
}

/**
 * The loud Onboarding-blocked notice (EXPERIENCE State Patterns, AD-13): `Training can't start: Recipe
 * produces no visual Evidence (test failed).`, followed by that step's log as a document. When no step run
 * failed (a Stage kept failing, or the Evidence Producer reported a miss without running `evidence`), the
 * headline names the Stage, `(implementer Stage failed)`, with a second line `last failure: <reason> (<detail>)`
 * and no document (Owner decision 2026-12-04).
 */
export function renderOnboardingBlocked(input: NoticeInput, env: CardEnv): OutboxDraft[] {
  const { task } = input;
  if (task === undefined) throw new Error(`notice ${ONBOARDING_BLOCKED} needs a Task`);
  const project = env.store.getProject(task.project_id);
  const name = escapeHtml(projectDisplayName(project?.name ?? 'Project'));
  const payload = input.effect.payload ?? {};
  const step = text(payload['step']);
  const run = step === undefined ? undefined : failedRun(task, step, payload['stage_id'], env);
  const options = { task_id: task.id, reply_to: input.replyTo };
  if (step !== undefined && run !== undefined) {
    const drafts = [textMessage(ONBOARDING_BLOCKED, `${name} can't start: Recipe produces no visual Evidence (${escapeHtml(step)} failed).`, options)];
    const log = env.dataDir === undefined ? undefined : join(env.dataDir, 'steps', run.id, 'log');
    if (log !== undefined && existsSync(log)) {
      drafts.push({
        kind: ONBOARDING_LOG,
        task_id: task.id,
        round: null,
        payload: { method: 'sendDocument', params: { document: { file_path: log }, caption: fit((field) => `${field} log`, step, CAPTION_LIMIT) } },
      });
    }
    return drafts;
  }
  const role = text(payload['role']) ?? 'implementer';
  const reason = text(payload['reason']) ?? 'unknown';
  const detail = text(payload['detail']);
  const failure = clip(detail === undefined ? reason : `${reason} (${detail})`, REASON_MAX);
  const headline = `${name} can't start: Recipe produces no visual Evidence (${escapeHtml(role)} Stage failed).`;
  return [textMessage(ONBOARDING_BLOCKED, fit((field) => `${headline}\nlast failure: ${field}`, failure, TEXT_LIMIT), options)];
}
