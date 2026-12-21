import type { Q } from '../platform/db.js';

export type ChannelName = 'push' | 'sms' | 'email' | 'inbox';
export interface Outgoing { accountId: string; to: string; body: string; purpose: string; at: Date }
export type SendResult = { ok: true; delivered: boolean } | { ok: false; reason: string };
/** What a real provider would implement (TD-07, deferred). */
export interface Channels { send(channel: ChannelName, msg: Outgoing): Promise<SendResult> }

/** Which contact detail each channel needs. */
export const NEEDS: Record<ChannelName, 'phone' | 'email' | null> = { push: null, sms: 'phone', email: 'email', inbox: null };

/**
 * Local stand-in: a received message is written to m8.sink (the "handset", shown on a screen).
 * Failures can be scripted so retry and fallback are testable.
 */
export class LocalChannels implements Channels {
  private down = new Set<ChannelName>();
  private failures = new Map<ChannelName, number>();
  private reportsDelivered = new Set<ChannelName>();
  constructor(private q: Q) {}
  setDown(c: ChannelName, down = true) { down ? this.down.add(c) : this.down.delete(c); }
  failNext(c: ChannelName, n: number) { this.failures.set(c, n); }
  reportDelivery(c: ChannelName, on = true) { on ? this.reportsDelivered.add(c) : this.reportsDelivered.delete(c); }

  async send(channel: ChannelName, m: Outgoing): Promise<SendResult> {
    const left = this.failures.get(channel) ?? 0;
    if (this.down.has(channel)) return { ok: false, reason: 'provider_down' };
    if (left > 0) { this.failures.set(channel, left - 1); return { ok: false, reason: 'send_failed' }; }
    await this.q.query(`insert into m8.sink(at,channel,account_id,recipient,purpose,body) values ($1,$2,$3,$4,$5,$6)`,
      [m.at, channel, m.accountId, m.to, m.purpose, m.body]);
    return { ok: true, delivered: this.reportsDelivered.has(channel) };
  }
}
