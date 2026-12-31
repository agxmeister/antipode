import { describe, expect, it } from 'vitest';
import { RepoUnreachableError } from '../../../src/core/domain/errors.ts';
import { clip, cut, errorFields, errorText, oneLine } from '../../../src/core/domain/text.ts';

describe('errorText and errorFields', () => {
  it('the text is the message, never the code', () => {
    expect(errorText(new RepoUnreachableError('no route'))).toBe('repo not reachable: no route');
    expect(errorText('boom')).toBe('boom');
  });

  it('the log fields carry error_code only for an AntipodError', () => {
    expect(errorFields(new RepoUnreachableError('no route'))).toEqual({ error: 'repo not reachable: no route', error_code: 'repo_unreachable' });
    expect(errorFields(new Error('boom'))).toEqual({ error: 'boom' });
    expect(errorFields('boom')).toEqual({ error: 'boom' });
  });

  it('an AntipodError wrapped as a cause still gives its error_code, with the wrapper\'s message', () => {
    const wrapped = new Error('Branch setup failed: no route', { cause: new RepoUnreachableError('no route') });
    expect(errorFields(wrapped)).toEqual({ error: 'Branch setup failed: no route', error_code: 'repo_unreachable' });
    expect(errorFields(new Error('boom', { cause: new Error('inner') }))).toEqual({ error: 'boom' });
  });
});

describe('oneLine, cut and clip', () => {
  it('oneLine trims and collapses whitespace', () => {
    expect(oneLine('  a\n\tb  c \r\n')).toBe('a b c');
  });

  it('cut and clip count UTF-16 units and never split a surrogate pair', () => {
    expect(cut('abc', 3)).toBe('abc');
    expect(cut('abcd', 3)).toBe('abc');
    expect(cut('a😀b', 2)).toBe('a');
    expect(cut('a😀b', 3)).toBe('a😀');
    expect(cut('abc', -1)).toBe('');
    expect(clip('abcd', 3)).toBe('ab…');
    expect(clip('a😀bc', 3)).toBe('a…');
    expect(clip('abcd', 0)).toBe('…');
  });
});
