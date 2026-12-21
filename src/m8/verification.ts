import { randomUUID } from 'node:crypto';
import type { MessageSink } from '../platform/ports.js';
import { CATALOGUE, fill } from './catalog.js';
import type { M8Ctx } from './context.js';

/**
 * M8-FR-09 / M8-BR-05. Delivers a sign-in code for M1. M1 creates, hashes, limits and expires the code.
 * The code goes only to the channel: the request, delivery and attempt records never hold it.
 * A send failure is not reported to M1's caller, so a failure cannot reveal whether an account exists (a new code may be requested, M8-EC-12).
 */
export class VerificationSink implements MessageSink {
  constructor(private m8: M8Ctx) {}
  async sendVerificationCode(a: { accountId: string; channel: 'sms' | 'email'; to: string; purpose: string; code: string; at: Date }) {
    const { ctx, channels } = this.m8;
    const reqId = (await ctx.db.query(
      `insert into m8.notice_request(action_key,sender,type,priority,audience,data,created_at,result)
       values ($1,'M1','verification_code','normal',$2,$3,$4,$5) returning id`,
      [`code:${randomUUID()}`, JSON.stringify({ account: a.accountId }), JSON.stringify({ purpose: a.purpose }), a.at, JSON.stringify({ status: 'accepted' })])).rows[0].id as string;
    const delivery = (await ctx.db.query(
      `insert into m8.delivery(request_id,account_id,channel,next_attempt_at,created_at) values ($1,$2,$3,$4,$4) returning id`,
      [reqId, a.accountId, a.channel, a.at])).rows[0].id as string;
    const body = fill(CATALOGUE.verification_code.templates.en, { code: a.code });
    const res = await channels.send(a.channel, { accountId: a.accountId, to: a.to, body, purpose: 'verification_code', at: a.at });
    await ctx.db.query(`insert into m8.attempt(delivery_id,channel,at,result) values ($1,$2,$3,$4)`,
      [delivery, a.channel, a.at, res.ok ? (res.delivered ? 'delivered' : 'sent') : `failed:${res.reason}`]);
    await ctx.db.query(`update m8.delivery set state=$2, attempts=1, last_attempt_at=$3 where id=$1`,
      [delivery, res.ok ? (res.delivered ? 'delivered' : 'sent') : 'failed', a.at]);
  }
}
