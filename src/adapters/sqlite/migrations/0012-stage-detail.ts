import type { Migration } from './index.ts';

/**
 * The one-line detail of a failed Stage attempt (AD-4): the launch error, `exit <code>: …`, or the
 * first failing output path. Null for every other attempt and for rows written before it.
 */
export const migration0012: Migration = {
  id: 12,
  name: 'stage-detail',
  sql: `
    ALTER TABLE stages ADD COLUMN detail TEXT;
  `,
};
