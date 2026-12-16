import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../../src/adapters/sqlite/db.ts';
import { migrate, schemaVersion } from '../../../src/adapters/sqlite/migrate.ts';
import { migrations, type Migration } from '../../../src/adapters/sqlite/migrations/index.ts';
import { DatabaseNewerThanCodeError } from '../../../src/core/domain/errors.ts';
import { createTempHome } from '../../helpers/home.ts';

function freshDb() {
  return openDatabase(join(createTempHome().root, 'antipod.db'));
}

describe('sqlite migrations', () => {
  it('opens with WAL and foreign keys on', () => {
    const db = freshDb();
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    db.close();
  });

  it('migrates a fresh database to the latest version and creates settings', () => {
    const db = freshDb();
    const result = migrate(db);
    expect(result).toEqual({ from: 0, to: migrations.length, applied: migrations.map((m) => m.id) });
    const columns = db.prepare("SELECT name FROM pragma_table_info('settings')").all() as Array<{ name: string }>;
    expect(columns.map((c) => c.name)).toEqual(['key', 'value', 'updated_at']);
    expect(migrate(db).applied).toEqual([]);
    db.close();
  });

  it('0012 adds a nullable stages.detail; rows written at 0011 read null (AD-4, AD-23)', () => {
    const db = freshDb();
    migrate(db, migrations.slice(0, 11));
    db.pragma('foreign_keys = OFF');
    db.prepare("INSERT INTO stages (id, task_id, role, attempt, status, created_at) VALUES ('s', 't', 'implementer', 1, 'failed', 'now')").run();
    expect(migrate(db, migrations.slice(0, 12)).applied).toEqual([12]);
    expect(db.prepare("SELECT detail FROM stages WHERE id = 's'").get()).toEqual({ detail: null });
    const columns = db.prepare("SELECT name, \"notnull\" AS required FROM pragma_table_info('stages')").all() as Array<{ name: string; required: number }>;
    expect(columns.find((c) => c.name === 'detail')).toEqual({ name: 'detail', required: 0 });
    db.close();
  });

  it('0013 adds bootstrap_accepted_at, backfilled from a released bootstrap, and a nullable tasks.cancel_reason (AD-13, AD-23)', () => {
    const db = freshDb();
    migrate(db, migrations.slice(0, 12));
    const project = db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, '2026-11-01T00:00:00.000Z')");
    for (const id of ['released', 'running', 'none']) project.run(id, id);
    const task = db.prepare(
      "INSERT INTO tasks (id, project_id, kind, state, budget_used, budget_limit, review_round, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 5, 0, '2026-11-01T00:00:00.000Z', ?)",
    );
    task.run('t1', 'released', 'bootstrap', 'released', '2026-11-02T10:00:00.000Z');
    task.run('t2', 'running', 'bootstrap', 'in_review', '2026-11-02T11:00:00.000Z');
    task.run('t3', 'none', 'feature', 'released', '2026-11-02T12:00:00.000Z');
    expect(migrate(db, migrations.slice(0, 13)).applied).toEqual([13]);
    expect(db.prepare('SELECT id, bootstrap_accepted_at FROM projects ORDER BY id').all()).toEqual([
      { id: 'none', bootstrap_accepted_at: null },
      { id: 'released', bootstrap_accepted_at: '2026-11-02T10:00:00.000Z' },
      { id: 'running', bootstrap_accepted_at: null },
    ]);
    expect(db.prepare("SELECT cancel_reason FROM tasks WHERE id = 't1'").get()).toEqual({ cancel_reason: null });
    db.close();
  });

  it('0014 numbers drafts that have a contract, per Project after its highest number, in created_at order (AD-16, AD-23)', () => {
    const db = freshDb();
    migrate(db, migrations.slice(0, 13));
    const project = db.prepare("INSERT INTO projects (id, name, created_at) VALUES (?, ?, '2026-11-01T00:00:00.000Z')");
    for (const id of ['training', 'shelf']) project.run(id, id);
    const task = db.prepare(
      "INSERT INTO tasks (id, project_id, kind, task_no, state, budget_used, budget_limit, review_round, created_at, updated_at) VALUES (?, ?, 'feature', ?, ?, 0, 5, 0, ?, '2026-11-01T00:00:00.000Z')",
    );
    const contract = db.prepare("INSERT INTO contracts (task_id, version, goal, created_at) VALUES (?, 1, 'g', '2026-11-01T00:00:00.000Z')");
    const rows: Array<[string, string, number | null, string, string, boolean]> = [
      // training: highest number 5 with a gap below it.
      ['t-a', 'training', 1, 'released', '2026-11-01T01:00:00.000Z', true],
      ['t-b', 'training', 5, 'implementing', '2026-11-01T02:00:00.000Z', true],
      ['t-c', 'training', null, 'discard_pending', '2026-11-03T00:00:00.000Z', true],
      ['t-d', 'training', null, 'awaiting_approval', '2026-11-02T00:00:00.000Z', true],
      ['t-e', 'training', null, 'draft', '2026-11-02T00:00:00.000Z', true],
      ['t-f', 'training', null, 'draft', '2026-11-01T00:00:00.000Z', false],
      ['t-g', 'training', null, 'awaiting_approval', '2026-11-01T00:00:00.000Z', false],
      ['t-h', 'training', null, 'cancelled', '2026-11-01T00:00:00.000Z', true],
      ['t-i', 'training', 3, 'awaiting_approval', '2026-11-04T00:00:00.000Z', true],
      // shelf: no numbered Task yet.
      ['s-a', 'shelf', null, 'awaiting_approval', '2026-11-05T00:00:00.000Z', true],
      ['s-b', 'shelf', null, 'awaiting_approval', '2026-11-05T00:00:00.000Z', true],
    ];
    for (const [id, projectId, no, state, at, hasContract] of rows) {
      task.run(id, projectId, no, state, at);
      if (hasContract) contract.run(id);
    }
    expect(migrate(db, migrations.slice(0, 14)).applied).toEqual([14]);
    const numbers = Object.fromEntries((db.prepare('SELECT id, task_no FROM tasks').all() as Array<{ id: string; task_no: number | null }>).map((r) => [r.id, r.task_no]));
    expect(numbers).toEqual({
      't-a': 1,
      't-b': 5,
      // Same created_at: ordered by id.
      't-d': 6,
      't-e': 7,
      't-c': 8,
      't-f': null,
      't-g': null,
      't-h': null,
      't-i': 3,
      's-a': 1,
      's-b': 2,
    });
    db.close();
  });

  it('0015 adds interpretations: one row per Stage, kind and status checked (spec 1-14c, AD-23)', () => {
    const db = freshDb();
    migrate(db, migrations.slice(0, 14));
    expect(migrate(db, migrations.slice(0, 15)).applied).toEqual([15]);
    db.prepare("INSERT INTO projects (id, name, created_at) VALUES ('p', 'p', '2026-12-01T00:00:00.000Z')").run();
    db.prepare(
      "INSERT INTO tasks (id, project_id, kind, state, budget_used, budget_limit, review_round, created_at, updated_at) VALUES ('t', 'p', 'feature', 'cancelled', 0, 5, 0, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')",
    ).run();
    db.prepare("INSERT INTO stages (id, task_id, role, attempt, status, created_at) VALUES ('s', 't', 'intake', 1, 'succeeded', 'now')").run();
    const insert = db.prepare(
      "INSERT INTO interpretations (id, stage_id, draft_id, project_id, kind, target_task_id, payload, contract_version, status, created_at, updated_at) VALUES (?, 's', 't', 'p', ?, NULL, '{}', NULL, ?, 'now', 'now')",
    );
    insert.run('i1', 'confirm', 'pending');
    expect(() => insert.run('i2', 'question', 'pending')).toThrow(/UNIQUE/);
    expect(() => insert.run('i3', 'other', 'pending')).toThrow(/CHECK/);
    expect(() => insert.run('i4', 'confirm', 'done')).toThrow(/CHECK/);
    db.close();
  });

  it('refuses a database newer than the code', () => {
    const db = freshDb();
    db.pragma(`user_version = ${migrations.length + 1}`);
    expect(() => migrate(db)).toThrow(DatabaseNewerThanCodeError);
    db.close();
  });

  it('runs each migration in its own transaction', () => {
    const db = freshDb();
    const broken: Migration[] = [
      { id: 1, name: 'one', sql: 'CREATE TABLE one (id INTEGER PRIMARY KEY);' },
      { id: 2, name: 'two', sql: 'CREATE TABLE two (id INTEGER PRIMARY KEY); INSERT INTO missing VALUES (1);' },
    ];
    expect(() => migrate(db, broken)).toThrow(/missing/);
    expect(schemaVersion(db)).toBe(1);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name)).toEqual(['one']);
    db.close();
  });

  it('rejects migrations that are not numbered 1..n in order', () => {
    const db = freshDb();
    expect(() => migrate(db, [{ id: 2, name: 'gap', sql: '' }])).toThrow(/expected 1/);
    db.close();
  });
});
