import { GrammyError } from 'grammy';
import { errorFields, errorText } from '../../core/domain/text.ts';

/** `errorText`, with a Bot API refusal as `<code>: <description>`. */
export function telegramErrorText(error: unknown): string {
  return error instanceof GrammyError ? `${error.error_code}: ${error.description}` : errorText(error);
}

/** `errorFields`, with a Bot API refusal as `telegramErrorText` gives it. */
export function telegramErrorFields(error: unknown): ReturnType<typeof errorFields> {
  return { ...errorFields(error), error: telegramErrorText(error) };
}
