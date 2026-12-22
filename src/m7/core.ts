import type { Q } from '../platform/db.js';
import { emit } from '../platform/events.js';
import { businessDay, addDays } from '../platform/time.js';
import { Refused } from '../m1/context.js';
import { getParameter } from '../m1/parameters.js';
import type { M2Ctx } from '../m2/support.js';
import type { M3Ctx } from '../m3/support.js';
import type { M4Ctx } from '../m4/core.js';
import type { M5Ctx } from '../m5/core.js';
import type { M8Ctx } from '../m8/context.js';
import { requestNotice } from '../m8/notices.js';

/** The external payment provider, behind one interface (TD-06 deferred): locally it only records. The platform keeps the provider's reference, never card details. */
export interface PaymentGateway {
  createCharge(a: { key: string; subscriptionId: string; amount: number; currency: string }): Promise<{ paymentRef: string }>;
  payout(a: { key: string; cookId: string; amount: number }): Promise<{ ok: boolean }>;
  refund(a: { key: string; customerId: string; amount: number }): Promise<{ ok: boolean }>;
}
export class LocalGateway implements PaymentGateway {
  charges: { paymentRef: string; subscriptionId: string; amount: number }[] = [];
  payouts: { key: string; cookId: string; amount: number }[] = [];
  refunds: { key: string; customerId: string; amount: number }[] = [];
  failPayouts = false; private n = 0;
  async createCharge(a: { key: string; subscriptionId: string; amount: number }) {
    const have = this.charges.find((c) => (c as any).key === a.key);
    if (have) return { paymentRef: have.paymentRef };
    const paymentRef = `local-pay-${++this.n}`;
    this.charges.push({ paymentRef, subscriptionId: a.subscriptionId, amount: a.amount, key: a.key } as any);
    return { paymentRef };
  }
  async payout(a: { key: string; cookId: string; amount: number }) {
    if (this.failPayouts) return { ok: false };
    if (!this.payouts.some((p) => p.key === a.key)) this.payouts.push(a);
    return { ok: true };
  }
  async refund(a: { key: string; customerId: string; amount: number }) {
    if (!this.refunds.some((p) => p.key === a.key)) this.refunds.push(a);
    return { ok: true };
  }
}

export interface M7Ctx { m2: M2Ctx; m3: M3Ctx; m4: M4Ctx; m5: M5Ctx; m8: M8Ctx; gateway: PaymentGateway }
export const M7 = { module: 'M7' };
export const db = (m7: M7Ctx) => m7.m3.ctx.db;
export const now = (m7: M7Ctx) => m7.m3.ctx.clock.now();

/** An unset value gets no default: finance is alerted and the entry waits (M7-FR-13, M7-EC-11). */
export async function need<T>(m7: M7Ctx, name: string): Promise<T> {
  const p = await getParameter(m7.m3.ctx, name);
  if (!p.set) { await financeAlert(m7, 'parameter_not_set', name, `param:${name}:${now(m7).toISOString().slice(0, 13)}`); throw new Refused('parameter_not_set'); }
  return p.value as T;
}
export async function soft<T>(m7: M7Ctx, name: string): Promise<T | null> {
  try { return await need<T>(m7, name); } catch { return null; }
}

/** Finance is told once per key (an event, and a notice to the finance role through M8). `alsoOperations` adds the operations role. */
export async function financeAlert(m7: M7Ctx, kind: string, reference: string, key: string, o: { alsoOperations?: boolean } = {}) {
  const at = now(m7);
  const fresh = (await db(m7).query(`insert into m7.alerted(key,at) values ($1,$2) on conflict do nothing returning 1`, [key, at])).rows.length > 0;
  if (!fresh) return false;
  await emit(db(m7), `m7alert:${key}`, 'FinanceAlert', { kind, reference, module: 'M7' }, at);
  for (const role of o.alsoOperations ? (['finance', 'operations'] as const) : (['finance'] as const)) {
    try { await requestNotice(m7.m8, { module: 'M7' }, { type: 'ops_alert', audience: { role }, data: { kind, reference }, actionKey: `m7alert:${key}:${role}` }); } catch { /* M8 alerts operations when it cannot deliver */ }
  }
  return true;
}

/** A notice that fails never undoes the money: the entry stands and the notice can be asked for again by its key. */
export async function tell(m7: M7Ctx, type: string, account: string | null, data: Record<string, unknown>, key: string) {
  if (!account) return false;
  try { await requestNotice(m7.m8, { module: 'M7' }, { type, audience: { account }, data, actionKey: key }); return true; } catch { return false; }
}

export const record = (q: Q, at: Date, entity: string, id: string, actor: string, field: string, oldV: unknown, newV: unknown) =>
  q.query(`insert into m7.change_record(at,entity,entity_id,actor,field,old_value,new_value) values ($1,$2,$3,$4,$5,$6,$7)`,
    [at, entity, id, actor, field, oldV === undefined ? null : JSON.stringify(oldV), newV === undefined ? null : JSON.stringify(newV)]);

export async function timeZone(m7: M7Ctx) { return need<string>(m7, 'platform.time_zone'); }
export async function currency(m7: M7Ctx) { return need<string>(m7, 'platform.currency'); }
export async function monthOf(m7: M7Ctx, at: Date) { return businessDay(at, await timeZone(m7)).slice(0, 7); }

/** The month an entry is posted in. A month that was closed is never changed: the entry goes into the open month and keeps the month it belongs to (M7-FR-16, M7-FR-24). */
async function postingMonth(m7: M7Ctx, belongsTo: string) {
  const closed = new Set((await db(m7).query(`select month from m7.month_close`)).rows.map((r) => r.month as string));
  if (!closed.has(belongsTo)) return { month: belongsTo, orig: null as string | null };
  let open = await monthOf(m7, now(m7));
  while (closed.has(open)) { const [y, m] = open.split('-').map(Number); open = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`; }
  return { month: open, orig: belongsTo };
}

export interface Posting {
  postKey: string; kind: string; accountType: 'customer' | 'cook' | 'platform'; accountId: string | null; amount: number; creditKind?: 'compensation' | 'advance';
  mealDayId?: string; purpose?: string; caseId?: string; decisionId?: number | null; paymentRef?: string; actionKey?: string; source: string; createdBy: string;
  belongsTo?: string; reverses?: number; note?: string;
}
/** The one way money is recorded. A post key is applied once: a repeat returns the first entry (M7-FR-14, M7-NFR-03). */
export async function post(m7: M7Ctx, p: Posting) {
  const at = now(m7);
  const cur = await currency(m7);
  const { month, orig } = await postingMonth(m7, p.belongsTo ?? (await monthOf(m7, at)));
  const r = await db(m7).query(
    `insert into m7.entry(post_key,kind,account_type,account_id,amount,currency,credit_kind,meal_day_id,purpose,case_id,decision_id,payment_ref,action_key,source,created_by,month,orig_month,reverses,note,created_at)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) on conflict (post_key) do nothing returning id`,
    [p.postKey, p.kind, p.accountType, p.accountId, p.amount, cur, p.creditKind ?? null, p.mealDayId ?? null, p.purpose ?? null, p.caseId ?? null, p.decisionId ?? null, p.paymentRef ?? null,
      p.actionKey ?? null, p.source, p.createdBy, month, orig, p.reverses ?? null, p.note ?? null, at]);
  if (r.rows[0]) return { id: Number(r.rows[0].id), created: true };
  return { id: Number((await db(m7).query(`select id from m7.entry where post_key=$1`, [p.postKey])).rows[0].id), created: false };
}

/** Reverse an entry: a new entry of the opposite amount, pointing at the first (M7-BR-01). Reversing twice changes nothing. */
export async function reverse(m7: M7Ctx, entryId: number, why: string, by: string) {
  const e = (await db(m7).query(`select * from m7.entry where id=$1`, [entryId])).rows[0];
  if (!e) throw new Refused('no_such_entry');
  return post(m7, {
    postKey: `reverse:${entryId}`, kind: e.kind, accountType: e.account_type, accountId: e.account_id, amount: -Number(e.amount), creditKind: e.credit_kind ?? undefined,
    mealDayId: e.meal_day_id ?? undefined, purpose: e.purpose ?? undefined, caseId: e.case_id ?? undefined, paymentRef: e.payment_ref ?? undefined, source: why, createdBy: by, reverses: entryId, note: why,
    belongsTo: e.orig_month ?? e.month,
  });
}

export const balanceOf = async (m7: M7Ctx, type: 'customer' | 'cook' | 'platform', id: string | null) =>
  Number((await db(m7).query(`select coalesce(sum(amount),0)::bigint as b from m7.entry where account_type=$1 and account_id is not distinct from $2`, [type, id])).rows[0].b);

/** The meal's share of its plan: the plan price split over the period's meal days, with the remainder spread over the first ones, so the parts always add up exactly (M7-NFR-02). */
export function mealPrice(planMinor: number, ordinal: number, total: number) {
  if (total <= 0) throw new Refused('no_meal_days');
  const base = Math.floor(planMinor / total), rem = planMinor % total;
  return base + (ordinal < rem ? 1 : 0);
}
export async function planPrice(m7: M7Ctx, planName: string) {
  const plans = await need<{ name: string; price: { minor: number; currency: string } }[]>(m7, 'm2.customer_plans');
  const p = plans.find((x) => x.name === planName);
  if (!p) throw new Refused('unknown_plan');
  return p.price.minor;
}
export { addDays, emit };
