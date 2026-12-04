import { fit, textMessage, type Card } from './card.ts';

export const REGISTRATION_REPLY = 'registration_reply';
export const REGISTRATION_FAILED = 'registration_failed';

export interface RegistrationReplyInput {
  /** The Project's display name (`Training`). */
  name: string;
  /** This registration created the bootstrap Task: the reply adds ` · bootstrap running` (EXPERIENCE Flow 0). */
  bootstrap?: boolean;
  /** The `/register` message this answers. */
  reply_to?: number | undefined;
}

export interface RegistrationFailedInput {
  reason: string;
  reply_to?: number | undefined;
}

/** The suffix of a reply whose registration started the bootstrap Task (EXPERIENCE Flow 0, AD-13). */
export const BOOTSTRAP_RUNNING = ' · bootstrap running';

/**
 * The Registration reply on success, silent (Owner decision 2026-11-12): `Training registered · bootstrap
 * running` when the registration created the bootstrap Task, `Training registered` otherwise.
 */
export const registrationReplyCard: Card<RegistrationReplyInput> = {
  kind: REGISTRATION_REPLY,
  render(input) {
    const suffix = input.bootstrap === true ? BOOTSTRAP_RUNNING : '';
    return [textMessage(REGISTRATION_REPLY, fit((name) => `${name} registered${suffix}`, input.name), { reply_to: input.reply_to })];
  },
};

/** The loud Registration failure (EXPERIENCE.md State Patterns): `❌ Can't register: ${reason}`. The group stays unbound. */
export const registrationFailedCard: Card<RegistrationFailedInput> = {
  kind: REGISTRATION_FAILED,
  render(input) {
    return [textMessage(REGISTRATION_FAILED, fit((reason) => `❌ Can't register: ${reason}`, input.reason), { reply_to: input.reply_to })];
  },
};
