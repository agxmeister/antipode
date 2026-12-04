import type { Migration } from './index.ts';

/**
 * The bootstrap gate (AD-11, AD-13): `projects.bootstrap_accepted_at` is set when the Project's bootstrap
 * Task is released, and the scheduler's gate reads it; Projects whose bootstrap was released before this
 * column existed are backfilled from that Task. `tasks.cancel_reason` names why a Task was cancelled when a
 * transition did it on its own, today only `onboarding_blocked` (a bootstrap whose Recipe produced no Evidence).
 */
export const migration0013: Migration = {
  id: 13,
  name: 'bootstrap',
  sql: `
    ALTER TABLE projects ADD COLUMN bootstrap_accepted_at TEXT;
    ALTER TABLE tasks ADD COLUMN cancel_reason TEXT;
    UPDATE projects SET bootstrap_accepted_at = (
      SELECT MIN(t.updated_at) FROM tasks t WHERE t.project_id = projects.id AND t.kind = 'bootstrap' AND t.state = 'released'
    )
    WHERE EXISTS (SELECT 1 FROM tasks t WHERE t.project_id = projects.id AND t.kind = 'bootstrap' AND t.state = 'released');
  `,
};
