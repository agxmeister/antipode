import { describe, expect, it } from 'vitest';
import { releaseLabel } from '../../src/app/integration.ts';

describe('releaseLabel (Owner decision 2026-12-03)', () => {
  it('is the first non-empty line, trimmed, clipped to 100 UTF-16 units', () => {
    expect(releaseLabel('x'.repeat(150))).toBe('x'.repeat(100));
    expect(releaseLabel('x'.repeat(150))).toHaveLength(100);
    // A surrogate pair split at the cut is dropped whole.
    const label = releaseLabel(`${'x'.repeat(99)}😀tail`);
    expect(label).toBe('x'.repeat(99));
    expect(releaseLabel('\r\n  \r\n  build 0.4.2  \r\nnext\r\n')).toBe('build 0.4.2');
    expect(releaseLabel('\n\nv1\n')).toBe('v1');
  });

  it('is undefined for no text, an empty file or whitespace only', () => {
    expect(releaseLabel(undefined)).toBeUndefined();
    expect(releaseLabel('')).toBeUndefined();
    expect(releaseLabel(' \n\t\r\n ')).toBeUndefined();
  });
});
