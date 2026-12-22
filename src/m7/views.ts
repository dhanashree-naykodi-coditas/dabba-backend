import { checkAccess } from '../m1/access.js';
import { accessRecord } from '../m1/audit.js';
import { Refused, type Caller } from '../m1/context.js';
import { balanceOf, db, now, type M7Ctx } from './core.js';

async function allowOwnOrLedger(m7: M7Ctx, reader: string, ownInfo: string, subject: string, ref: string) {
  const own = await checkAccess(m7.m3.ctx, reader, 'view', ownInfo, subject);
  if (own.allow) return;
  if ((await checkAccess(m7.m3.ctx, reader, 'view', 'ledger')).allow) return;
  await accessRecord(db(m7), now(m7), 'refused_access', reader, ref, `m7:view:${ownInfo}`);
  throw new Refused('not_authorised');
}

/** A customer's own balance and entries (M7-FR-12). Finance sees any; nobody else. */
export async function getBalance(m7: M7Ctx, reader: string, customerId: string) {
  await allowOwnOrLedger(m7, reader, 'balance', customerId, customerId);
  const entries = (await db(m7).query(`select id, kind, amount::bigint as amount, credit_kind, source, note, meal_day_id, created_at from m7.entry where account_type='customer' and account_id=$1 order by id`, [customerId])).rows
    .map((e) => ({ id: Number(e.id), kind: e.kind as string, amount: Number(e.amount), creditKind: e.credit_kind as string | null, reason: (e.note ?? e.source) as string, mealDayId: e.meal_day_id as string | null, at: e.created_at as Date }));
  return { balance: await balanceOf(m7, 'customer', customerId), entries };
}

/** A cook's own earnings, deductions, held amounts and payouts, each with its reason (M7-FR-12). Never another cook's. */
export async function getCookEarnings(m7: M7Ctx, reader: string, cookId: string) {
  await allowOwnOrLedger(m7, reader, 'earnings', cookId, cookId);
  const entries = (await db(m7).query(`select id, kind, amount::bigint as amount, source, note, meal_day_id, case_id, created_at from m7.entry where account_type='cook' and account_id=$1 order by id`, [cookId])).rows
    .map((e) => ({ id: Number(e.id), kind: e.kind as string, amount: Number(e.amount), reason: (e.note ?? e.source) as string, mealDayId: e.meal_day_id as string | null, caseId: e.case_id as string | null, at: e.created_at as Date }));
  const deductions = (await db(m7).query(`select case_id, amount::bigint as amount, remaining::bigint as remaining, state from m7.deduction where cook_id=$1 order by id`, [cookId])).rows
    .map((d) => ({ caseId: d.case_id as string, amount: Number(d.amount), remaining: Number(d.remaining), state: d.state as string }));
  const payouts = (await db(m7).query(`select week_end::text as week_end, amount::bigint as amount, state, earnings::bigint as earnings, deductions::bigint as deductions, held::bigint as held from m7.payout where cook_id=$1 order by created_at`, [cookId])).rows
    .map((p) => ({ weekEnd: p.week_end as string, amount: Number(p.amount), state: p.state as string, earnings: Number(p.earnings), deductions: Number(p.deductions), held: Number(p.held) }));
  return { balance: await balanceOf(m7, 'cook', cookId), entries, deductions, held: deductions.filter((d) => d.state === 'held').reduce((s, d) => s + d.amount, 0), payouts };
}

/** A plain receipt, with the cook's food-safety number and no tax line (M7-FR-21, M7-FR-29). Own receipts only, or finance. */
export async function getReceipt(m7: M7Ctx, reader: string, paymentRef: string) {
  const r = (await db(m7).query(`select number, payment_ref, customer_id, amount::bigint as amount, currency, cook_registration, issued_at from m7.receipt where payment_ref=$1`, [paymentRef])).rows[0];
  if (!r) throw new Refused('no_such_receipt');
  await allowOwnOrLedger(m7, reader, 'balance', r.customer_id, paymentRef);
  return { number: r.number as string, paymentRef: r.payment_ref as string, amount: Number(r.amount), currency: r.currency as string, cookRegistration: r.cook_registration as string | null, issuedAt: r.issued_at as Date };
}

/** The ledger for finance (read-only; nobody can change a posted entry). */
export async function getLedger(m7: M7Ctx, reader: string, f: { month?: string } = {}) {
  if (!(await checkAccess(m7.m3.ctx, reader, 'view', 'ledger')).allow) {
    await accessRecord(db(m7), now(m7), 'refused_access', reader, null, 'm7:view:ledger');
    throw new Refused('not_authorised');
  }
  return (await db(m7).query(`select * from m7.entry where ($1::text is null or month=$1) order by id`, [f.month ?? null])).rows.map((e) => ({ ...e, amount: Number(e.amount) }));
}

/** M6 reads a customer's compensation credits for one month: total and entries (M7-FR-27). */
export async function getCreditTotals(m7: M7Ctx, caller: Caller, customerId: string, month: string) {
  if (caller.module !== 'M6') throw new Refused('caller_not_allowed');
  const entries = (await db(m7).query(`select id, amount::bigint as amount, case_id, created_at from m7.entry where account_type='customer' and account_id=$1 and kind='credit' and credit_kind='compensation' and month=$2 order by id`, [customerId, month])).rows
    .map((e) => ({ id: Number(e.id), amount: Number(e.amount), caseId: e.case_id as string | null, at: e.created_at as Date }));
  return { total: entries.reduce((s, e) => s + e.amount, 0), entries };
}
