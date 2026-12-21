import { checkAccess } from '../m1/access.js';
import { getVerifiedIdentity } from '../m1/accounts.js';
import { Refused, type Caller } from '../m1/context.js';
import { getParameter } from '../m1/parameters.js';
import { emit, handleOnce } from '../platform/events.js';
import { addDays, addMonths } from '../platform/time.js';
import { getCookDayView } from '../m3/views.js';
import { dietOn } from './profile.js';
import { daysIn, db, firstOpenDay, getSub, mealDaysOf, now, param, refuse, requireCustomer, today, type M2Ctx } from './support.js';

type Plan = { name: string; price: { minor: number; currency: string } };

async function needed(m2: M2Ctx, customerId: string, day: string) {
  const d = await dietOn(m2, customerId, day);
  return [...d.allergies, ...d.preferences];
}
async function suggestionsFor(m2: M2Ctx, customerId: string, address: { area: string | null }, day: string) {
  return m2.m4.suggest({ customerId, needed: await needed(m2, customerId, day), area: address.area, day });
}

/** M4 suggests, the customer chooses (M2-FR-01). */
export async function suggestCooks(m2: M2Ctx, actor: string, addressId: string) {
  await requireCustomer(m2, actor);
  const a = (await db(m2).query(`select * from m2.address where id=$1 and customer_id=$2`, [addressId, actor])).rows[0];
  if (!a) return refuse(m2, actor, addressId, 'suggest');
  return suggestionsFor(m2, actor, a, await today(m2.m3));
}

async function ownAddress(m2: M2Ctx, actor: string, addressId: string) {
  const a = (await db(m2).query(`select * from m2.address where id=$1 and customer_id=$2`, [addressId, actor])).rows[0];
  if (!a) return refuse(m2, actor, addressId, 'address');
  return a as { id: string; area: string | null };
}

async function existing(m2: M2Ctx, payer: string, key: string) {
  const s = (await db(m2).query(`select id from m2.subscription where payer_id=$1 and request_key=$2`, [payer, key])).rows[0];
  if (!s) return null;
  const p = (await db(m2).query(`select id, period_start::text, period_end::text, state from m2.plan_period where subscription_id=$1 order by period_start limit 1`, [s.id])).rows[0];
  return { subscriptionId: s.id as string, periodId: p.id as string, periodStart: p.period_start as string, periodEnd: p.period_end as string, periodState: p.state as string };
}

/**
 * CreateSubscription (M2-FR-01, 16, 26, 28). The cook must be one M4 suggests. M2 holds room for every working day of the plan;
 * if one day has no room nothing is created. The subscription starts only when M7 confirms the advance (AdvanceConfirmed).
 */
export async function createSubscription(m2: M2Ctx, actor: string, a: { cookId: string; plan: string; startDate: string; addressId: string; key: string }) {
  await requireCustomer(m2, actor);
  const dup = await existing(m2, actor, a.key);
  if (dup) return { status: 'repeat' as const, ...dup };
  const plans = await param<Plan[]>(m2.m3, 'm2.customer_plans');
  if (!plans.some((p) => p.name === a.plan)) throw new Refused('unknown_plan');
  const address = await ownAddress(m2, actor, a.addressId);
  const start = await firstOpenDay(m2, a.startDate);
  if (!(await suggestionsFor(m2, actor, address, start)).includes(a.cookId)) throw new Refused('cook_not_suggested');
  const end = addDays(addMonths(start, 1), -1);
  const days = await daysIn(m2, start, end);
  const holdKey = `hold:${actor}:${a.key}`;
  const room = await m2.m4.reserveRoom({ cookId: a.cookId, days, key: holdKey });
  if (!room.ok) return { status: 'no_room' as const, day: room.day };
  const t = now(m2);
  try {
    const out = await db(m2).tx(async (q) => {
      const s = (await q.query(`insert into m2.subscription(payer_id,kind,default_address_id,state,request_key,created_at) values ($1,'paid',$2,'awaiting_advance',$3,$4)
        on conflict (payer_id, request_key) do nothing returning id`, [actor, a.addressId, a.key, t])).rows[0];
      if (!s) return null;
      const p = (await q.query(`insert into m2.plan_period(subscription_id,plan_name,cook_id,period_start,period_end,state,hold_key,created_at) values ($1,$2,$3,$4,$5,'awaiting_advance',$6,$7) returning id`,
        [s.id, a.plan, a.cookId, start, end, holdKey, t])).rows[0];
      return { subscriptionId: s.id as string, periodId: p.id as string };
    });
    if (!out) return { status: 'repeat' as const, ...(await existing(m2, actor, a.key))! };
    return { status: 'awaiting_advance' as const, ...out, periodStart: start, periodEnd: end, startMoved: start !== a.startDate, mealDays: days.length };
  } catch (e) { await m2.m4.releaseRoom(holdKey); throw e; }
}

async function createMealDays(q: { query: (t: string, p?: unknown[]) => Promise<any> }, m2: M2Ctx, sub: { id: string }, period: { id: string; cook_id: string; period_start: string; period_end: string }, limit?: number) {
  const t = now(m2);
  const from = period.period_start > (await today(m2.m3)) ? period.period_start : await today(m2.m3);
  let days = await daysIn(m2, from, period.period_end);
  if (limit !== undefined) days = days.slice(0, limit);
  for (const d of days) {
    await q.query(`insert into m2.meal_day(subscription_id,period_id,day,cook_id,state,updated_at) values ($1,$2,$3,$4,'scheduled',$5) on conflict (subscription_id, day) do nothing`, [sub.id, period.id, d, period.cook_id, t]);
  }
  return days.length;
}

/** M7 confirms the advance: the subscription starts and the hold becomes the allocation (AC-M2-01, AC-M2-26). Only M7; repeats change nothing. */
export async function advanceConfirmed(m2: M2Ctx, caller: Caller, a: { subscriptionId: string; periodId?: string; paymentRef: string }) {
  if (caller.module !== 'M7') throw new Refused('caller_not_allowed');
  const dup = (await db(m2).query(`select 1 from m2.plan_period where advance_ref=$1`, [a.paymentRef])).rows.length > 0;
  if (dup) return { repeat: true };
  const sub = await getSub(m2, a.subscriptionId);
  const p = (await db(m2).query(
    `select id, cook_id, period_start::text, period_end::text, hold_key, state from m2.plan_period where subscription_id=$1 and ($2::uuid is null or id=$2) and state='awaiting_advance' order by period_start limit 1`,
    [sub.id, a.periodId ?? null])).rows[0];
  if (!p) throw new Refused('period_not_awaiting');
  const t = now(m2);
  const days = await db(m2).tx(async (q) => {
    await q.query(`update m2.plan_period set state='paid', advance_ref=$2 where id=$1`, [p.id, a.paymentRef]);
    await q.query(`update m2.subscription set state='active', payment_problem=false where id=$1`, [sub.id]);
    const n = await createMealDays(q, m2, sub, p);
    await emit(q, `advance:${a.paymentRef}`, 'SubscriptionActive', { subscriptionId: sub.id, periodId: p.id }, t);
    return n;
  });
  if (p.hold_key) await m2.m4.confirmRoom({ key: p.hold_key, mealDays: await mealDaysOf(m2, 'period_id=$1', [p.id]) });
  return { repeat: false, mealDays: days };
}

/** PaymentProblem from M7: shown to the customer; no meal days after the paid period (M2-FR-27). De-duplicated by event key. */
export async function paymentProblem(m2: M2Ctx, caller: Caller, a: { subscriptionId: string; eventKey: string }) {
  if (caller.module !== 'M7') throw new Refused('caller_not_allowed');
  await getSub(m2, a.subscriptionId);
  return db(m2).tx(async (q) => handleOnce(q, 'M2', a.eventKey, now(m2), async () => {
    await q.query(`update m2.subscription set payment_problem=true where id=$1`, [a.subscriptionId]);
  }));
}

async function cancelPeriod(m2: M2Ctx, periodId: string) {
  const t = now(m2);
  const p = (await db(m2).query(`update m2.plan_period set state='cancelled' where id=$1 and state='awaiting_advance' returning subscription_id, hold_key`, [periodId])).rows[0];
  if (!p) return false;
  const live = (await db(m2).query(`select 1 from m2.plan_period where subscription_id=$1 and state in ('paid','awaiting_advance')`, [p.subscription_id])).rows.length;
  if (!live) await db(m2).query(`update m2.subscription set state=case when state='awaiting_advance' then 'cancelled' else 'ended' end where id=$1`, [p.subscription_id]);
  if (p.hold_key) await m2.m4.releaseRoom(p.hold_key);
  void t;
  return true;
}

/** The payer cancels a plan still awaiting its advance: the hold is released. */
export async function cancelAwaiting(m2: M2Ctx, actor: string, subscriptionId: string) {
  const sub = await getSub(m2, subscriptionId);
  if (sub.payer_id !== actor) return refuse(m2, actor, subscriptionId, 'cancel');
  const p = (await db(m2).query(`select id from m2.plan_period where subscription_id=$1 and state='awaiting_advance' order by period_start desc limit 1`, [sub.id])).rows[0];
  if (!p) throw new Refused('nothing_to_cancel'); // cancelling a paid plan is not defined (OQ-051)
  await cancelPeriod(m2, p.id);
}

/** Holds that ran out are released (length is M4's parameter, OQ-067). Returns how many. */
export async function releaseExpiredHolds(m2: M2Ctx) {
  const mins = await getParameter(m2.m3.ctx, 'm4.room_hold_minutes');
  if (!mins.set) return 0; // no hold length: nothing expires
  const due = (await db(m2).query(`select id from m2.plan_period where state='awaiting_advance' and created_at + ($1 || ' minutes')::interval <= $2`, [String(mins.value), now(m2)])).rows;
  let n = 0;
  for (const r of due) if (await cancelPeriod(m2, r.id)) n++;
  return n;
}

async function dayPrice(m2: M2Ctx, cookId: string, day: string) {
  const v = await getCookDayView(m2.m3, { module: 'M2' }, cookId, day);
  return JSON.stringify([v.price, v.menuEntry]);
}

/**
 * Next plan period (M2-FR-17, 18). Same cook, or another cook chosen by the customer (a change of cook is made here, at the period start).
 * Nothing is charged here: the next period's meal days exist only after M7 confirms its advance.
 */
export async function renewSubscription(m2: M2Ctx, actor: string, subscriptionId: string, a: { cookId?: string; plan: string; key: string }) {
  const sub = await getSub(m2, subscriptionId);
  if (sub.payer_id !== actor) return refuse(m2, actor, subscriptionId, 'renew');
  const hold = `hold:${subscriptionId}:${a.key}`;
  const dup = (await db(m2).query(`select id, period_start::text, period_end::text from m2.plan_period where hold_key=$1`, [hold])).rows[0];
  if (dup) return { status: 'repeat' as const, periodId: dup.id as string, periodStart: dup.period_start as string, periodEnd: dup.period_end as string };
  if (sub.kind === 'trial') throw new Refused('trial_cannot_renew');
  if (sub.state !== 'active') throw new Refused('not_active');
  if ((await db(m2).query(`select 1 from m2.plan_period where subscription_id=$1 and state='awaiting_advance'`, [sub.id])).rows.length) throw new Refused('renewal_pending');
  const last = (await db(m2).query(`select cook_id, period_end::text from m2.plan_period where subscription_id=$1 and state in ('paid','ended') order by period_end desc limit 1`, [sub.id])).rows[0];
  const plans = await param<Plan[]>(m2.m3, 'm2.customer_plans');
  if (!plans.some((p) => p.name === a.plan)) throw new Refused('unknown_plan');
  const cookId = a.cookId ?? (last.cook_id as string);
  const start = await firstOpenDay(m2, addDays(last.period_end, 1));
  if (cookId !== last.cook_id) {
    const addr = (await db(m2).query(`select * from m2.address where id=$1`, [sub.default_address_id])).rows[0];
    if (!(await suggestionsFor(m2, actor, addr, start)).includes(cookId)) throw new Refused('cook_not_suggested');
  }
  const end = addDays(addMonths(start, 1), -1);
  const days = await daysIn(m2, start, end);
  const room = await m2.m4.reserveRoom({ cookId, days, key: hold });
  if (!room.ok) return { status: 'no_room' as const, day: room.day };
  const p = (await db(m2).query(`insert into m2.plan_period(subscription_id,plan_name,cook_id,period_start,period_end,state,hold_key,created_at) values ($1,$2,$3,$4,$5,'awaiting_advance',$6,$7) returning id`,
    [sub.id, a.plan, cookId, start, end, hold, now(m2)])).rows[0];
  return { status: 'awaiting_advance' as const, periodId: p.id as string, periodStart: start, periodEnd: end, cookChanged: cookId !== last.cook_id };
}

/** Periods that ended without the next advance finish; the subscription ends when nothing is paid or awaited (M2-FR-18). */
export async function closeFinishedPeriods(m2: M2Ctx) {
  const t = await today(m2.m3);
  const r = await db(m2).query(`update m2.plan_period set state='ended' where state='paid' and period_end < $1 returning subscription_id`, [t]);
  for (const s of new Set(r.rows.map((x) => x.subscription_id as string))) {
    const live = (await db(m2).query(`select 1 from m2.plan_period where subscription_id=$1 and (state='awaiting_advance' or (state='paid' and period_end >= $2))`, [s, t])).rows.length;
    if (!live) await db(m2).query(`update m2.subscription set state='ended' where id=$1`, [s]);
  }
  return r.rows.length;
}

/**
 * Operations moves a customer to another cook from a day (M2-FR-17). A cook with a different price or menu needs the customer's
 * confirmation first. Room is held first; with no room nothing changes.
 */
export async function moveCook(m2: M2Ctx, actor: string, subscriptionId: string, a: { cookId: string; effectiveFrom: string; customerConfirmed?: boolean; key: string }) {
  const ctx = m2.m3.ctx;
  if (!(await checkAccess(ctx, actor, 'enter', 'customer.request')).allow) return refuse(m2, actor, subscriptionId, 'move_cook');
  const sub = await getSub(m2, subscriptionId);
  if (sub.state !== 'active') throw new Refused('not_active');
  if (a.effectiveFrom < (await today(m2.m3))) throw new Refused('start_in_past');
  const rows = (await db(m2).query(`select day::text, cook_id from m2.meal_day where subscription_id=$1 and day>=$2 and state<>'skipped_by_exception' order by day`, [sub.id, a.effectiveFrom])).rows;
  if (!rows.length) throw new Refused('no_meal_days');
  const old = rows[0].cook_id as string;
  if (old !== a.cookId && !a.customerConfirmed) {
    if ((await dayPrice(m2, old, a.effectiveFrom)) !== (await dayPrice(m2, a.cookId, a.effectiveFrom))) throw new Refused('confirmation_needed');
  }
  const done = (await db(m2).query(`select 1 from m2.request where subscription_id=$1 and request_key=$2`, [sub.id, a.key])).rows.length;
  if (done) return { repeat: true };
  const hold = `move:${sub.id}:${a.key}`;
  const days = rows.map((r) => r.day as string);
  const room = await m2.m4.reserveRoom({ cookId: a.cookId, days, key: hold });
  if (!room.ok) return { repeat: false, status: 'no_room' as const, day: room.day };
  const t = now(m2);
  await db(m2).tx(async (q) => {
    await q.query(`update m2.meal_day set cook_id=$3, updated_at=$4 where subscription_id=$1 and day>=$2`, [sub.id, a.effectiveFrom, a.cookId, t]);
    await q.query(`update m2.plan_period set cook_id=$3 where subscription_id=$1 and period_end>=$2 and state in ('paid','awaiting_advance')`, [sub.id, a.effectiveFrom, a.cookId]);
    const req = (await q.query(`insert into m2.request(subscription_id,kind,request_key,received_at,days,outcome,entered_by,on_behalf) values ($1,'move_cook',$2,$3,$4,'accepted',$5,true) returning id`,
      [sub.id, a.key, t, JSON.stringify(days.map((d) => ({ day: d, outcome: 'accepted' }))), actor])).rows[0].id;
    await emit(q, `move:${req}`, 'CookMoved', { subscriptionId: sub.id, from: old, to: a.cookId, effectiveFrom: a.effectiveFrom }, t); // to M4 and M8
  });
  await m2.m4.confirmRoom({ key: hold, mealDays: await mealDaysOf(m2, 'subscription_id=$1 and day>=$2', [sub.id, a.effectiveFrom]) });
  return { repeat: false, status: 'moved' as const, days: days.length };
}

/** Shared subscription (M2-FR-22): the payer names members; each keeps her own diet; only the payer or a member she names may act. */
export async function addMember(m2: M2Ctx, actor: string, subscriptionId: string, memberId: string, o: { mayAct: boolean }) {
  const sub = await getSub(m2, subscriptionId);
  if (sub.payer_id !== actor) return refuse(m2, actor, subscriptionId, 'add_member');
  if (memberId === actor) throw new Refused('invalid_value');
  const rolesOk = (await checkAccess(m2.m3.ctx, memberId, 'open', 'interface:customer')).allow;
  if (!rolesOk) throw new Refused('member_not_customer');
  await db(m2).query(`insert into m2.member(subscription_id,account_id,may_act,named_by,added_at) values ($1,$2,$3,$4,$5)
    on conflict (subscription_id, account_id) do update set may_act=excluded.may_act`, [sub.id, memberId, o.mayAct, actor, now(m2)]);
}
export async function removeMember(m2: M2Ctx, actor: string, subscriptionId: string, memberId: string) {
  const sub = await getSub(m2, subscriptionId);
  if (sub.payer_id !== actor) return refuse(m2, actor, subscriptionId, 'remove_member');
  await db(m2).query(`delete from m2.member where subscription_id=$1 and account_id=$2`, [sub.id, memberId]);
}

/**
 * Free trial (M2-FR-23, BR-007; working assumption). Needs a verified phone and email, no payment, one per identity.
 * Length and number of meals come from M1; unset means refused.
 */
export async function startTrial(m2: M2Ctx, actor: string, a: { cookId: string; startDate: string; addressId: string; key: string }) {
  await requireCustomer(m2, actor);
  const dup = await existing(m2, actor, a.key);
  if (dup) return { status: 'repeat' as const, ...dup };
  const id = await getVerifiedIdentity(m2.m3.ctx, { module: 'M2' }, actor);
  if (!id.phoneVerified || !id.emailVerified || !id.phoneHash || !id.emailHash) throw new Refused('identity_not_verified');
  const used = (await db(m2).query(`select 1 from m2.trial where account_id=$1 or phone_hash=$2 or email_hash=$3`, [actor, id.phoneHash, id.emailHash])).rows.length;
  if (used) throw new Refused('trial_already_used');
  const [dayCount, meals] = await Promise.all([param<number>(m2.m3, 'm2.trial_days'), param<number>(m2.m3, 'm2.trial_meals')]);
  const address = await ownAddress(m2, actor, a.addressId);
  const start = await firstOpenDay(m2, a.startDate);
  if (!(await suggestionsFor(m2, actor, address, start)).includes(a.cookId)) throw new Refused('cook_not_suggested');
  const end = addDays(start, dayCount - 1);
  const days = (await daysIn(m2, start, end)).slice(0, meals);
  if (!days.length) throw new Refused('no_open_day');
  const hold = `hold:${actor}:${a.key}`;
  const room = await m2.m4.reserveRoom({ cookId: a.cookId, days, key: hold });
  if (!room.ok) return { status: 'no_room' as const, day: room.day };
  const t = now(m2);
  try {
    const out = await db(m2).tx(async (q) => {
      const s = (await q.query(`insert into m2.subscription(payer_id,kind,default_address_id,state,request_key,created_at) values ($1,'trial',$2,'active',$3,$4) returning id`, [actor, a.addressId, a.key, t])).rows[0];
      const p = (await q.query(`insert into m2.plan_period(subscription_id,plan_name,cook_id,period_start,period_end,state,hold_key,created_at) values ($1,'trial',$2,$3,$4,'paid',$5,$6) returning id`,
        [s.id, a.cookId, start, end, hold, t])).rows[0];
      await q.query(`insert into m2.trial(account_id,phone_hash,email_hash,subscription_id,started_at) values ($1,$2,$3,$4,$5)`, [actor, id.phoneHash, id.emailHash, s.id, t]); // unique: a second start fails here
      for (const d of days) await q.query(`insert into m2.meal_day(subscription_id,period_id,day,cook_id,state,updated_at) values ($1,$2,$3,$4,'scheduled',$5)`, [s.id, p.id, d, a.cookId, t]);
      return { subscriptionId: s.id as string, periodId: p.id as string };
    });
    await m2.m4.confirmRoom({ key: hold, mealDays: await mealDaysOf(m2, 'subscription_id=$1', [out.subscriptionId]) });
    return { status: 'active' as const, ...out, periodStart: start, periodEnd: end, startMoved: start !== a.startDate, mealDays: days.length };
  } catch (e: any) {
    await m2.m4.releaseRoom(hold);
    if (e?.code === '23505') throw new Refused('trial_already_used');
    throw e;
  }
}
