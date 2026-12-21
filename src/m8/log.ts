import { checkAccess } from '../m1/access.js';
import { Refused } from '../m1/context.js';
import type { M8Ctx } from './context.js';

/**
 * ListDeliveryLog (M8-FR-10, M8-FR-12). Role-checked through M1. Holds type, account, channel, times and results,
 * never message text or codes.
 */
export async function listDeliveryLog(m8: M8Ctx, actor: string, f: { requestId?: string; accountId?: string }) {
  const d = await checkAccess(m8.ctx, actor, 'view', 'delivery_log');
  if (!d.allow) throw new Refused('not_authorised');
  const r = await m8.ctx.db.query(
    `select d.id, r.type, r.priority, d.account_id, d.state, d.channel, d.attempts, d.created_at,
       coalesce((select json_agg(json_build_object('channel',a.channel,'at',a.at,'result',a.result) order by a.id)
                 from m8.attempt a where a.delivery_id=d.id), '[]') as attempt_log
     from m8.delivery d join m8.notice_request r on r.id=d.request_id
     where ($1::uuid is null or d.request_id=$1) and ($2::uuid is null or d.account_id=$2) order by d.created_at, d.id`,
    [f.requestId ?? null, f.accountId ?? null]);
  return r.rows;
}
