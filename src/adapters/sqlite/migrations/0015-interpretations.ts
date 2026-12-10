import type { Migration } from './index.ts';

/**
 * Pending Interpretations (AD-9, spec 1-14c): one row per Intake Stage that read an Owner Message about an
 * existing Task as an instruction needing confirmation (`confirm`: `amendment` or `cancel`, with any `new_draft`)
 * or as a clarifying question (`question`). `draft_id` is the scratch draft the Stage ran in; `target_task_id`
 * the Task the instruction acts on (null for a question naming none); `contract_version` the target's version
 * when the card was made, checked again at `Confirm`. `payload` holds the instructions or the question as JSON.
 */
export const migration0015: Migration = {
  id: 15,
  name: 'interpretations',
  sql: `
    CREATE TABLE interpretations (
      id               TEXT PRIMARY KEY,
      stage_id         TEXT NOT NULL UNIQUE REFERENCES stages(id),
      draft_id         TEXT NOT NULL REFERENCES tasks(id),
      project_id       TEXT NOT NULL REFERENCES projects(id),
      kind             TEXT NOT NULL CHECK (kind IN ('confirm', 'question')),
      target_task_id   TEXT REFERENCES tasks(id),
      payload          TEXT NOT NULL,
      contract_version INTEGER,
      status           TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'edited', 'answered', 'stale')),
      created_at       TEXT NOT NULL,
      updated_at       TEXT NOT NULL
    ) STRICT;
  `,
};
