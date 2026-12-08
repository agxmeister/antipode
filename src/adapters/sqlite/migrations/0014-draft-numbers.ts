import type { Migration } from './index.ts';

/**
 * Task numbers from the first draft (AD-16, correct-course 2026-12-06): a draft written before this change has
 * no number until approval. Every unnumbered Task in `draft`, `awaiting_approval` or `discard_pending` that has
 * a contract row, i.e. whose first draft was written, takes the next numbers of its Project in `created_at, id`
 * order, after the Project's highest number. A first-run `draft` with no contract stays unnumbered.
 */
export const migration0014: Migration = {
  id: 14,
  name: 'draft-numbers',
  sql: `
    UPDATE tasks SET task_no = numbered.task_no
    FROM (
      SELECT t.id,
        COALESCE((SELECT MAX(n.task_no) FROM tasks n WHERE n.project_id = t.project_id), 0)
          + ROW_NUMBER() OVER (PARTITION BY t.project_id ORDER BY t.created_at, t.id) AS task_no
      FROM tasks t
      WHERE t.task_no IS NULL
        AND t.state IN ('draft', 'awaiting_approval', 'discard_pending')
        AND EXISTS (SELECT 1 FROM contracts c WHERE c.task_id = t.id)
    ) AS numbered
    WHERE tasks.id = numbered.id;
  `,
};
