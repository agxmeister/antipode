import type { Migration } from './index.ts';

/**
 * Demos (AD-2, AD-8; Owner decision 2026-11-30): one immutable row per Demo file the Evidence Producer
 * made for a Review round, its file under `data/evidence/` named by `path`. Like an Evidence row, only
 * `superseded` changes, and only from 0 to 1; the triggers refuse any other update and every delete.
 */
export const migration0011: Migration = {
  id: 11,
  name: 'demos',
  sql: `
    CREATE TABLE demos (
      id          TEXT PRIMARY KEY,
      task_id     TEXT NOT NULL REFERENCES tasks(id),
      round       INTEGER NOT NULL CHECK (round > 0),
      path        TEXT NOT NULL UNIQUE,
      bytes       INTEGER NOT NULL CHECK (bytes >= 0),
      what_to_try TEXT NOT NULL,
      stage_id    TEXT REFERENCES stages(id),
      superseded  INTEGER NOT NULL DEFAULT 0 CHECK (superseded IN (0, 1)),
      created_at  TEXT NOT NULL
    ) STRICT;
    CREATE INDEX demos_task_round ON demos(task_id, round);

    CREATE TRIGGER demos_never_deleted BEFORE DELETE ON demos
    BEGIN
      SELECT RAISE(ABORT, 'demo rows are never deleted');
    END;

    CREATE TRIGGER demos_immutable BEFORE UPDATE ON demos
    WHEN NEW.id IS NOT OLD.id OR NEW.task_id IS NOT OLD.task_id OR NEW.round IS NOT OLD.round
      OR NEW.path IS NOT OLD.path OR NEW.bytes IS NOT OLD.bytes OR NEW.what_to_try IS NOT OLD.what_to_try
      OR NEW.stage_id IS NOT OLD.stage_id OR NEW.created_at IS NOT OLD.created_at
      OR NEW.superseded < OLD.superseded
    BEGIN
      SELECT RAISE(ABORT, 'demo rows are immutable but for superseded');
    END;
  `,
};
