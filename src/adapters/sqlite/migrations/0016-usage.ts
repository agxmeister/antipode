import type { Migration } from './index.ts';

/**
 * Usage and cost (AD-12, spec 1-16), written only by `core/coordinator/usage.ts`. `cost_samples`: at most
 * one per Stage attempt, its tokens, estimated cost, wall time and the five-hour and weekly window share
 * it took (null when unknown). `usage_samples`: every window reading the meter took, or the estimate it
 * made when there was none (`source`).
 */
export const migration0016: Migration = {
  id: 16,
  name: 'usage',
  sql: `
    CREATE TABLE cost_samples (
      stage_id                    TEXT PRIMARY KEY REFERENCES stages(id),
      task_id                     TEXT NOT NULL REFERENCES tasks(id),
      project_id                  TEXT NOT NULL REFERENCES projects(id),
      role                        TEXT NOT NULL,
      input_tokens                INTEGER,
      output_tokens               INTEGER,
      cache_read_input_tokens     INTEGER,
      cache_creation_input_tokens INTEGER,
      cost_usd                    REAL,
      duration_ms                 INTEGER,
      share                       REAL,
      weekly_share                REAL,
      created_at                  TEXT NOT NULL
    ) STRICT;
    CREATE INDEX cost_samples_task ON cost_samples (task_id, created_at);
    CREATE INDEX cost_samples_project ON cost_samples (project_id, created_at);
    CREATE INDEX cost_samples_created ON cost_samples (created_at);

    CREATE TABLE usage_samples (
      id                    TEXT PRIMARY KEY,
      five_hour_utilization REAL NOT NULL,
      five_hour_resets_at   TEXT NOT NULL,
      weekly_utilization    REAL NOT NULL,
      weekly_resets_at      TEXT NOT NULL,
      source                TEXT NOT NULL CHECK (source IN ('reading', 'estimate')),
      taken_at              TEXT NOT NULL
    ) STRICT;
    CREATE INDEX usage_samples_taken ON usage_samples (taken_at, id);
  `,
};
