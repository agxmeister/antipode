import type { ChannelCause, OutboxDraft } from '../../../core/domain/telegram.ts';
import { escapeHtml, localTime, textMessage } from './card.ts';

export const TELEGRAM_DOWN = 'telegram_down';
export const TELEGRAM_BACK = 'telegram_back';

/** The desktop alert of a down channel (EXPERIENCE.md → Telegram down). */
export function channelDownAlert(cause: ChannelCause, since: string, timeZone?: string): { title: string; body: string } {
  if (cause === 'token_rejected') {
    return { title: "Antipode can't reach Telegram", body: 'Bot token rejected. Replace TELEGRAM_BOT_TOKEN and restart; antipod status has details.' };
  }
  return { title: "Antipode can't hear Telegram", body: `Another program is polling this bot since ${localTime(since, timeZone)}.` };
}

/** `⚠️ Antipode can't hear this group since 14:02: …`, loud, in each bound group; only for another poller. */
export function telegramDownNotice(since: string, timeZone?: string): OutboxDraft[] {
  const text = `⚠️ Antipode can't hear this group since ${localTime(since, timeZone)}: another program is polling this bot. Messages sent now may be missed.`;
  return [textMessage(TELEGRAM_DOWN, escapeHtml(text))];
}

/**
 * `✅ Antipode hears this group again (down 14:02–16:30: …)`, one per bound group. Loud after a rejected
 * token (the Owner was told only on the Mac), silent after another poller (AD-10).
 */
export function telegramBackNotice(cause: ChannelCause, since: string, until: string, timeZone?: string): OutboxDraft[] {
  const span = `${localTime(since, timeZone)}–${localTime(until, timeZone)}`;
  const text =
    cause === 'token_rejected'
      ? `✅ Antipode hears this group again (down ${span}: bot token rejected). Messages sent meanwhile are handled now.`
      : `✅ Antipode hears this group again (down ${span}: another program was polling this bot). Resend anything that got no 👀.`;
  const draft = textMessage(TELEGRAM_BACK, escapeHtml(text));
  if (cause === 'token_rejected') draft.payload.params['disable_notification'] = false;
  return [draft];
}
