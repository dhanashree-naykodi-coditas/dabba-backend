import { checkAccess } from '../m1/access.js';
import { accessRecord } from '../m1/audit.js';
import { Refused } from '../m1/context.js';
import { checkSeparation } from '../m1/roles.js';
import { businessDay } from '../platform/time.js';
import { getSub, isParty } from '../m2/support.js';
import { applyApprovedException } from '../m2/requests.js';
import { mealDayInfo } from '../m2/views.js';
import { db, M6, need, now, record, settle, soft, tell, type M6Ctx } from './core.js';

/**
 * A late-cancellation exception is asked for by the customer, or entered by operations for a customer who called (W8, M2-FR-24).
 * Asking again for the same day gives the same request.
 */
export async function requestException(m6: M6Ctx, actor: string, a: { subscriptionId: string; day: string; reason?: string }) {
  const sub = await getSub(m6.m2, a.subscriptionId);
  const party = await isParty(m6.m2, actor, sub);
  const ops = !party && (await checkAccess(m6.m3.ctx, actor, 'enter', 'customer.request')).allow;
  if (!party && !ops) { await accessRecord(db(m6), now(m6), 'refused_access', actor, a.subscriptionId, 'm6:exception_request'); throw new Refused('not_authorised'); }
  const meal = await mealDayInfo(m6.m2, M6, { subscriptionId: a.subscriptionId, day: a.day });
  if (!meal) throw new Refused('no_meal_day');
  if (!['scheduled', 'redirected'].includes(meal.state)) throw new Refused('meal_not_active');
  const tz = await soft<string>(m6, 'platform.time_zone');
  if (tz && a.day < businessDay(now(m6), tz)) throw new Refused('day_already_delivered');
  const at = now(m6);
  const ins = (await db(m6).query(
    `insert into m6.exception(subscription_id,customer_id,day,requested_by,entered_by_ops,request_reason,created_at) values ($1,$2,$3,$4,$5,$6,$7) on conflict do nothing returning id`,
    [a.subscriptionId, sub.payer_id, a.day, actor, ops, a.reason ?? null, at])).rows[0];
  if (ins) { await record(db(m6), at, 'exception', ins.id, actor, 'state', null, 'requested'); return { repeat: false, exceptionId: ins.id as string }; }
  const same = (await db(m6).query(`select id from m6.exception where subscription_id=$1 and day=$2 and state<>'refused'`, [a.subscriptionId, a.day])).rows[0];
  return { repeat: true, exceptionId: same.id as string };
}

async function loadFor(m6: M6Ctx, actor: string, id: string) {
  if (!(await checkAccess(m6.m3.ctx, actor, 'approve', 'exception')).allow) {
    await accessRecord(db(m6), now(m6), 'refused_access', actor, id, 'm6:approve:exception');
    throw new Refused('not_authorised');
  }
  const e = (await db(m6).query(`select *, day::text as day from m6.exception where id=$1`, [id])).rows[0];
  if (!e) throw new Refused('no_such_exception');
  return e;
}

/**
 * Approve with a recorded reason (M6-FR-20): another user approves a request entered by operations; at the per-customer limit the approval is refused.
 * Then M2 skips the day by exception (M4 and M5 follow M2's MealDayChanged), M7 is told once (not charged; the platform pays the cook) and the customer is told by M2.
 */
export async function approveException(m6: M6Ctx, approver: string, id: string, reason: string) {
  const e = await loadFor(m6, approver, id);
  if (!reason?.trim()) throw new Refused('reason_required');
  if (e.state === 'approved') return { repeat: true };
  if (e.state !== 'requested') throw new Refused('wrong_state');
  if (e.entered_by_ops) {
    const sep = await checkSeparation(m6.m3.ctx, { requester: e.requested_by, decider: approver, kind: 'm6_exception' });
    if (!sep.allowed) throw new Refused('approver_not_independent');
  }
  const limit = await need<number>(m6, 'm6.exception_limit');
  const used = (await db(m6).query(`select count(*)::int n from m6.exception where customer_id=$1 and state='approved'`, [e.customer_id])).rows[0].n as number;
  if (used >= limit) throw new Refused('exception_limit_reached'); // the over-limit outcome is "refused" until the client chooses (M6-F-015)
  const listed = await soft<string[]>(m6, 'm6.exception_reasons');
  await applyApprovedException(m6.m2, M6, e.subscription_id, e.day, id); // refuses a day already delivered; nothing is recorded then
  const at = now(m6);
  await db(m6).tx(async (q) => {
    await q.query(`update m6.exception set state='approved', decided_by=$2, reason=$3, reason_listed=$4, decided_at=$5 where id=$1`, [id, approver, reason, listed ? listed.includes(reason) : null, at]);
    await record(q, at, 'exception', id, approver, 'state', 'requested', 'approved');
    await record(q, at, 'exception', id, approver, 'reason', null, reason);
  });
  await settle(m6, { key: `exception:${id}`, kind: 'exception', payload: { subscriptionId: e.subscription_id, customerId: e.customer_id, day: e.day, charge: false, platformPaysCook: true } });
  return { repeat: false };
}

export async function refuseException(m6: M6Ctx, approver: string, id: string, reason: string) {
  const e = await loadFor(m6, approver, id);
  if (!reason?.trim()) throw new Refused('reason_required');
  if (e.state === 'refused') return { repeat: true };
  if (e.state !== 'requested') throw new Refused('wrong_state');
  const at = now(m6);
  await db(m6).tx(async (q) => {
    await q.query(`update m6.exception set state='refused', decided_by=$2, reason=$3, decided_at=$4 where id=$1`, [id, approver, reason, at]);
    await record(q, at, 'exception', id, approver, 'state', 'requested', 'refused');
    await record(q, at, 'exception', id, approver, 'reason', null, reason);
  });
  await tell(m6, 'exception_refused', e.customer_id, { day: e.day }, `exception-refused:${id}`);
  return { repeat: false };
}
