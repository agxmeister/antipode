import type { Migration } from './index.ts';

/**
 * Parking Lot promotion (CAP-33, spec 1-17): the draft a promoted finding started names it, so the draft's
 * numbering or retirement can update the finding's messages, and a retirement before numbering can reopen it.
 */
export const migration0017: Migration = {
  id: 17,
  name: 'promotion',
  sql: `
    ALTER TABLE tasks ADD COLUMN source_finding_id TEXT REFERENCES parking_lot(id);
    CREATE INDEX tasks_source_finding ON tasks (source_finding_id);
  `,
};
