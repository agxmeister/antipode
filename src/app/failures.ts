import { effectFailed, FAILURE, recipeUnreadable, RESULT_NOT_RECORDED } from '../adapters/telegram/cards/failure.ts';
import type { Coordinator } from '../core/coordinator/coordinator.ts';
import type { EffectRow } from '../core/domain/effects.ts';
import { oneLineDetail } from '../core/domain/stage.ts';
import type { Log } from '../core/ports/log.ts';

export type FailureCoordinator = Pick<Coordinator, 'notifyOnce' | 'notifyProjectOnce'>;

/** Where a failure notice goes: under a Task, or in the Project's chat. */
export type FailureTarget = { task_id: string } | { project_id: string };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Queues the silent `failure` notice of one cause, at most once per `key` (retro A7). Never rejects: the
 * notice may fail for the same reason as the operation it reports, and then only the log has both.
 */
export async function reportFailure(coordinator: FailureCoordinator, log: Log, target: FailureTarget, key: string, what: string, error: unknown): Promise<void> {
  try {
    const payload = { what, reason: oneLineDetail(errorText(error)) ?? 'unknown error' };
    if ('task_id' in target) await coordinator.notifyOnce(target.task_id, FAILURE, key, payload);
    else await coordinator.notifyProjectOnce(target.project_id, FAILURE, key, payload);
  } catch (inner) {
    log.error({ event: 'failure_notice_failed', ...target, key, error: errorText(inner) }, 'failure_notice_failed');
  }
}

/**
 * The executor's `onFailed` (AD-3: a `failed` effect is terminal): one notice per failed effect, to its Task
 * or else its Project. `scan_inbox` runs again as a new effect at every scan, so its notice is keyed by the error,
 * once per Project and error. A failed `failure` notice queues nothing more, so a broken template cannot loop.
 */
export async function reportFailedEffect(coordinator: FailureCoordinator, log: Log, row: EffectRow, error: string): Promise<void> {
  const { effect } = row;
  if (effect.kind === 'notify' && effect.notice_kind === FAILURE) return;
  const projectId = 'project_id' in effect ? effect.project_id : undefined;
  const target = row.task_id !== null ? { task_id: row.task_id } : projectId === undefined ? undefined : { project_id: projectId };
  if (target === undefined) return;
  const cause = effect.kind === 'scan_inbox' ? `scan_inbox:${oneLineDetail(error) ?? ''}` : row.effect_id;
  await reportFailure(coordinator, log, target, `effect:${cause}`, effectFailed(effect), error);
}

/**
 * A Recipe replaced by defaults, once per commit. Always a Project notice, so a scan and the Stages that read
 * the same commit share it.
 */
export function reportRecipe(coordinator: FailureCoordinator, log: Log, projectId: string, sha: string, reason: string): Promise<void> {
  return reportFailure(coordinator, log, { project_id: projectId }, `recipe:${sha}`, recipeUnreadable(sha), reason);
}

/** A Stage, or a release, whose outcome could not be written: the Task waits for a restart. `stallId` is the Stage id, or for a release the Task's newest event id. */
export function reportStalled(coordinator: FailureCoordinator, log: Log, taskId: string, stallId: string, error: unknown): Promise<void> {
  return reportFailure(coordinator, log, { task_id: taskId }, `stalled:${stallId}`, RESULT_NOT_RECORDED, error);
}
