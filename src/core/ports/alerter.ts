/**
 * A desktop alert on the Owner's machine (AD-19), for failures no chat notice can carry: Telegram itself is
 * the broken channel (AD-10, Channel health), or the failure belongs to no Task or Project (a scheduler
 * step, retro A7). Implemented by `adapters/host`. Resolves once the
 * alert is raised or its failure logged; never rejects.
 */
export interface Alerter {
  alert(title: string, body: string): Promise<void>;
}
