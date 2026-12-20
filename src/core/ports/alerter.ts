/**
 * A desktop alert on the Owner's machine (AD-19), for failures Telegram cannot carry because Telegram
 * is the broken channel (AD-10, Channel health). Implemented by `adapters/host`. Resolves once the
 * alert is raised or its failure logged; never rejects.
 */
export interface Alerter {
  alert(title: string, body: string): Promise<void>;
}
