import { AntipodError } from './errors.ts';

export const ELLIPSIS = '…';

/** The message of anything thrown, as the Owner reads it; an error's code goes only to the log (`errorFields`). */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The log fields of anything thrown: `error`, and `error_code` when it, or the error it wraps, is an `AntipodError`. */
export function errorFields(error: unknown): { error: string; error_code?: string } {
  const typed = error instanceof Error && !(error instanceof AntipodError) ? error.cause : error;
  return { ...(typed instanceof AntipodError ? { error_code: typed.code } : {}), error: errorText(error) };
}

/** `text` on one line: trimmed, with newlines and runs of whitespace collapsed to one space. */
export function oneLine(text: string): string {
  return text.trim().replace(/\s+/g, ' ');
}

/** The first `max` UTF-16 units of `text`, as Telegram and the event schemas count; a surrogate pair split at the end is dropped. */
export function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, Math.max(0, max));
  return /[\uD800-\uDBFF]$/.test(head) ? head.slice(0, -1) : head;
}

/** Clips `text` to at most `max` UTF-16 units, ending with `…` when it was cut. A budget below one unit leaves just `…`. */
export function clip(text: string, max: number): string {
  return text.length <= max ? text : cut(text, max - ELLIPSIS.length) + ELLIPSIS;
}
