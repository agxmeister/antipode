import { describe, expect, it } from 'vitest';
import { oneLineDetail, STAGE_DETAIL_MAX } from '../../../src/core/domain/stage.ts';
import { eventSchema } from '../../../src/core/domain/events.ts';

describe('oneLineDetail (AD-4)', () => {
  it('collapses newlines and runs of whitespace to one space and trims', () => {
    expect(oneLineDetail('  exit 1:\n\tboom   now \r\n')).toBe('exit 1: boom now');
  });

  it('clips past 200 characters to 199 plus an ellipsis', () => {
    const clipped = oneLineDetail('x'.repeat(500));
    expect(clipped).toBe(`${'x'.repeat(199)}…`);
    expect(clipped).toHaveLength(STAGE_DETAIL_MAX);
    // Astral characters never push it past the event schema's limit, nor split a pair.
    const emoji = oneLineDetail('😀'.repeat(150))!;
    expect(emoji.length).toBeLessThanOrEqual(STAGE_DETAIL_MAX);
    expect(emoji).toBe(`${'😀'.repeat(99)}…`);
    expect(oneLineDetail('y'.repeat(200))).toBe('y'.repeat(200));
  });

  it('empty or blank text is absent', () => {
    expect(oneLineDetail('')).toBeUndefined();
    expect(oneLineDetail(' \n\t ')).toBeUndefined();
    expect(oneLineDetail(undefined)).toBeUndefined();
    expect(oneLineDetail(null)).toBeUndefined();
  });

  it('stage_failed accepts a detail of at most 200 characters, and none', () => {
    const base = { type: 'stage_failed', stage_id: 's', reason: 'launch' };
    expect(eventSchema.safeParse(base).success).toBe(true);
    expect(eventSchema.safeParse({ ...base, detail: oneLineDetail('z'.repeat(500)) }).success).toBe(true);
    expect(eventSchema.safeParse({ ...base, detail: 'z'.repeat(201) }).success).toBe(false);
    expect(eventSchema.safeParse({ ...base, detail: '' }).success).toBe(false);
  });
});
