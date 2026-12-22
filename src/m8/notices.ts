import { accounts_listByRole } from './recipients.js';
import { rolesOf, type Role } from '../m1/roles.js';
import { Refused } from '../m1/context.js';
import { CATALOGUE } from './catalog.js';
import { processDue } from './delivery.js';
import { getParameter } from '../m1/parameters.js';
import type { M8Ctx } from './context.js';

const MODULE_SENDERS = ['M8', 'M1', 'M2', 'M3', 'M4', 'M5', 'M6', 'M7'];

export type Audience = { account: string } | { accounts: string[] } | { role: Role };
export interface NoticeRequest {
  type: string; audience: Audience; data: Record<string, unknown>; priority?: 'normal' | 'urgent'; actionKey: string; eventTime?: Date; /** When the meal is, for a notice the customer must confirm (M8-FR-07). */ mealAt?: Date;
}

async function recipients(m8: M8Ctx, a: Audience): Promise<string[]> {
  if ('account' in a) return [a.account];
  if ('accounts' in a) return [...new Set(a.accounts)];
  return accounts_listByRole(m8, a.role);
}

/**
 * RequestNotice (M8-FR-01). Only modules may call it. A repeated action key returns the first result and sends nothing.
 * The sender never gets contact details back; M8 reads them from M1 when it sends.
 */
export async function requestNotice(m8: M8Ctx, sender: { module: string }, r: NoticeRequest) {
  const { ctx } = m8;
  if (!MODULE_SENDERS.includes(sender.module)) throw new Refused('sender_not_allowed');
  const type = CATALOGUE[r.type];
  if (!type) throw new Refused('unknown_type');
  if (Object.keys(r.data).some((k) => !type.fields.includes(k)) || 'code' in r.data) throw new Refused('field_not_allowed'); // M8-EC-11
  const priority = r.priority ?? 'normal';

  const dup = await ctx.db.query(`select result from m8.notice_request where action_key=$1`, [r.actionKey]);
  if (dup.rows[0]) return { status: 'duplicate' as const, first: dup.rows[0].result };

  const to = await recipients(m8, r.audience);
  const now = ctx.clock.now();
  if (type.audiences !== 'any') {
    for (const id of to) {
      const roles = await rolesOf(ctx.db, id, now);
      if (!roles.some((x) => (type.audiences as Role[]).includes(x))) throw new Refused('audience_not_allowed'); // M8-EC-11
    }
  }

  // An unconfirmed urgent notice must reach operations a set time before the meal; no default if the time is not set (M8-FR-13).
  let confirmBy: Date | null = null;
  if (type.needsConfirmation && r.mealAt) {
    const p = await getParameter(ctx, 'm8.escalation_before_meal_minutes');
    if (p.set) confirmBy = new Date(r.mealAt.getTime() - (p.value as number) * 60000);
  }

  const out = await ctx.db.tx(async (q) => {
    const ins = await q.query(
      `insert into m8.notice_request(action_key,sender,type,priority,audience,data,event_time,meal_at,created_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict (action_key) do nothing returning id`,
      [r.actionKey, sender.module, r.type, priority, JSON.stringify(r.audience), JSON.stringify(r.data), r.eventTime ?? null, r.mealAt ?? null, now]);
    if (!ins.rows[0]) return null; // lost a race with the same key
    const id = ins.rows[0].id as string;
    for (const acct of to) {
      await q.query(`insert into m8.delivery(request_id,account_id,next_attempt_at,created_at,confirm_by) values ($1,$2,$3,$3,$4) on conflict do nothing`, [id, acct, now, confirmBy]);
    }
    const result = { status: 'accepted', requestId: id, recipients: to.length };
    await q.query(`update m8.notice_request set result=$2 where id=$1`, [id, JSON.stringify(result)]);
    return result;
  });
  if (!out) return { status: 'duplicate' as const, first: (await ctx.db.query(`select result from m8.notice_request where action_key=$1`, [r.actionKey])).rows[0].result };
  await processDue(m8, { requestId: out.requestId });
  return { status: 'accepted' as const, requestId: out.requestId, recipients: out.recipients };
}
