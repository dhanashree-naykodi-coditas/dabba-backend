import { checkAccess } from '../m1/access.js';
import { accessRecord } from '../m1/audit.js';
import { Refused } from '../m1/context.js';
import { checkSeparation } from '../m1/roles.js';
import { advanceConfirmed, paymentProblem } from '../m2/subscriptions.js';
import { paymentBasis } from '../m2/views.js';
import { registrationFor } from '../m3/views.js';
import { balanceOf, currency, db, emit, financeAlert, M7, now, planPrice, post, record, reverse, tell, type M7Ctx } from './core.js';

/**
 * The customer starts paying the advance for a plan period. The provider (here the fake gateway) collects the money; the platform keeps only its reference (M7-FR-02, M7-NFR-05).
 * The amount is the plan price from M1. Asking again with the same key gives the same payment.
 */
export async function startPayment(m7: M7Ctx, actor: string, a: { subscriptionId: string; periodId?: string; key: string }) {
  const basis = await paymentBasis(m7.m2, M7, a.subscriptionId, a.periodId);
  if (!basis) throw new Refused('no_such_subscription');
  if (basis.customerId !== actor) { await accessRecord(db(m7), now(m7), 'refused_access', actor, a.subscriptionId, 'm7:pay'); throw new Refused('not_authorised'); }
  if (basis.state !== 'awaiting_advance') throw new Refused('period_not_awaiting');
  const amount = await planPrice(m7, basis.planName), cur = await currency(m7);
  const { paymentRef } = await m7.gateway.createCharge({ key: `${basis.periodId}:${a.key}`, subscriptionId: a.subscriptionId, amount, currency: cur });
  await db(m7).query(`insert into m7.payment(payment_ref,subscription_id,period_id,customer_id,amount,currency,state,created_at,updated_at) values ($1,$2,$3,$4,$5,$6,'initiated',$7,$7) on conflict do nothing`,
    [paymentRef, a.subscriptionId, basis.periodId, actor, amount, cur, now(m7)]);
  return { paymentRef, amount };
}

async function loadPayment(m7: M7Ctx, ref: string) {
  const p = (await db(m7).query(`select * from m7.payment where payment_ref=$1`, [ref])).rows[0];
  if (!p) throw new Refused('no_such_payment');
  return p;
}

/**
 * The provider confirms the payment. The advance goes into the ledger once, M2 is told so the subscription starts, a plain receipt is issued and the customer is told
 * (AC-M7-02, M7-FR-21). A repeat of the same confirmation changes nothing. If M2 cannot take it, the money stays booked and the call can be repeated.
 */
export async function paymentConfirmed(m7: M7Ctx, ref: string) {
  const p = await loadPayment(m7, ref);
  if (p.state === 'confirmed') return { repeat: true, receiptId: p.receipt_id as number };
  if (p.state !== 'initiated') throw new Refused('wrong_state');
  const at = now(m7), amount = Number(p.amount);
  await post(m7, { postKey: `advance:${ref}`, kind: 'advance', accountType: 'customer', accountId: p.customer_id, amount, creditKind: 'advance', paymentRef: ref, source: 'payment_confirmed', createdBy: 'M7:gateway' });
  const basis = await paymentBasis(m7.m2, M7, p.subscription_id, p.period_id);
  await advanceConfirmed(m7.m2, M7, { subscriptionId: p.subscription_id, periodId: p.period_id ?? undefined, paymentRef: ref });
  const reg = basis ? await registrationFor(m7.m3, M7, basis.cookId).catch(() => null) : null;
  const receipt = await db(m7).tx(async (q) => {
    const r = (await q.query(`insert into m7.receipt(payment_ref,customer_id,amount,currency,cook_registration,issued_at) values ($1,$2,$3,$4,$5,$6) on conflict (payment_ref) do nothing returning id`, [ref, p.customer_id, amount, p.currency, reg, at])).rows[0];
    const id = r ? Number(r.id) : Number((await q.query(`select id from m7.receipt where payment_ref=$1`, [ref])).rows[0].id);
    await q.query(`update m7.receipt set number=$2 where id=$1 and number is null`, [id, `R-${String(id).padStart(6, '0')}`]);
    await q.query(`update m7.payment set state='confirmed', receipt_id=$2, updated_at=$3 where payment_ref=$1`, [ref, id, at]);
    await record(q, at, 'payment', ref, 'M7:gateway', 'state', 'initiated', 'confirmed');
    await emit(q, `advance-confirmed:${ref}`, 'AdvanceConfirmed', { subscriptionId: p.subscription_id, paymentRef: ref }, at); // to M2 (M7-FR-31)
    return id;
  });
  await tell(m7, 'advance_confirmed', p.customer_id, { amount: amount / 100, receipt: `R-${String(receipt).padStart(6, '0')}` }, `advance-notice:${ref}`);
  return { repeat: false, receiptId: receipt };
}

/** A payment that fails before the start leaves the subscription awaiting its advance; the customer is told (M7-FR-02). */
export async function paymentFailed(m7: M7Ctx, ref: string, reason = 'declined') {
  const p = await loadPayment(m7, ref);
  if (p.state === 'failed') return { repeat: true };
  if (p.state !== 'initiated') throw new Refused('wrong_state');
  const at = now(m7);
  await db(m7).tx(async (q) => {
    await q.query(`update m7.payment set state='failed', updated_at=$2 where payment_ref=$1`, [ref, at]);
    await record(q, at, 'payment', ref, 'M7:gateway', 'state', 'initiated', `failed:${reason}`);
  });
  await tell(m7, 'payment_failed', p.customer_id, {}, `payment-failed:${ref}`);
  return { repeat: false };
}

/**
 * A payment reversed after the subscription started: a reversing entry, finance alerted, M2 shows a payment problem and schedules no new meal days past the period,
 * and delivered meals stay charged (M7-EC-02, AC-M7-17).
 */
export async function paymentReversed(m7: M7Ctx, ref: string) {
  const p = await loadPayment(m7, ref);
  if (p.state === 'reversed') return { repeat: true };
  if (p.state !== 'confirmed') throw new Refused('wrong_state');
  const at = now(m7);
  const adv = (await db(m7).query(`select id from m7.entry where post_key=$1`, [`advance:${ref}`])).rows[0];
  await reverse(m7, Number(adv.id), 'payment_reversed', 'M7:gateway');
  await db(m7).tx(async (q) => {
    await q.query(`update m7.payment set state='reversed', updated_at=$2 where payment_ref=$1`, [ref, at]);
    await record(q, at, 'payment', ref, 'M7:gateway', 'state', 'confirmed', 'reversed');
    await emit(q, `payment-problem:${ref}`, 'PaymentProblem', { subscriptionId: p.subscription_id, reason: 'reversed' }, at); // to M2 (M7-FR-31)
  });
  await paymentProblem(m7.m2, M7, { subscriptionId: p.subscription_id, eventKey: `payment-problem:${ref}` });
  await financeAlert(m7, 'payment_reversed', ref, `reversed:${ref}`);
  await tell(m7, 'payment_problem', p.customer_id, {}, `payment-problem-notice:${ref}`);
  return { repeat: false };
}

async function allow(m7: M7Ctx, actor: string, action: string, info: string, ref: string) {
  if (!(await checkAccess(m7.m3.ctx, actor, action, info)).allow) {
    await accessRecord(db(m7), now(m7), 'refused_access', actor, ref, `m7:${action}:${info}`);
    throw new Refused('not_authorised');
  }
}

const compensationCredit = async (m7: M7Ctx, customerId: string) =>
  Number((await db(m7).query(`select coalesce(sum(amount),0)::bigint as c from m7.entry where account_type='customer' and account_id=$1 and kind='credit' and credit_kind='compensation'`, [customerId])).rows[0].c);

/** What a refund may cover: the unused advance only. Compensation credits stay in the balance (M7-BR-02, M7-FR-19). */
export async function refundable(m7: M7Ctx, customerId: string) {
  const bal = await balanceOf(m7, 'customer', customerId);
  return Math.max(0, bal - (await compensationCredit(m7, customerId)));
}

/** A finance user asks for a refund of an unused advance; it takes effect only after a second person approves (M7-FR-19, AC-M7-19). */
export async function requestRefund(m7: M7Ctx, actor: string, a: { customerId: string; amount: number; reason: string }) {
  await allow(m7, actor, 'request', 'refund', a.customerId);
  if (!a.reason?.trim() || !Number.isInteger(a.amount) || a.amount <= 0) throw new Refused('invalid_value');
  if (a.amount > (await refundable(m7, a.customerId))) throw new Refused('exceeds_refundable');
  const at = now(m7);
  const id = await db(m7).tx(async (q) => {
    const r = (await q.query(`insert into m7.refund(customer_id,amount,requested_by,reason,created_at) values ($1,$2,$3,$4,$5) returning id`, [a.customerId, a.amount, actor, a.reason, at])).rows[0].id as string;
    await record(q, at, 'refund', r, actor, 'state', null, 'requested');
    return r;
  });
  return { refundId: id };
}

export async function approveRefund(m7: M7Ctx, approver: string, refundId: string) {
  await allow(m7, approver, 'approve', 'refund', refundId);
  const r = (await db(m7).query(`select * from m7.refund where id=$1`, [refundId])).rows[0];
  if (!r) throw new Refused('no_such_refund');
  if (r.state === 'approved') return { repeat: true };
  if (r.state !== 'requested') throw new Refused('wrong_state');
  const sep = await checkSeparation(m7.m3.ctx, { requester: r.requested_by, decider: approver, kind: 'm7_refund' });
  if (!sep.allowed) throw new Refused('approver_not_independent');
  const amount = Number(r.amount);
  if (amount > (await refundable(m7, r.customer_id))) throw new Refused('exceeds_refundable'); // things changed since the request
  const g = await m7.gateway.refund({ key: `refund:${refundId}`, customerId: r.customer_id, amount });
  if (!g.ok) { await financeAlert(m7, 'refund_failed', refundId, `refund-failed:${refundId}`); throw new Refused('provider_failed'); }
  const at = now(m7);
  await post(m7, { postKey: `refund:${refundId}`, kind: 'refund', accountType: 'customer', accountId: r.customer_id, amount: -amount, source: 'refund_approved', createdBy: approver });
  await db(m7).tx(async (q) => {
    await q.query(`update m7.refund set state='approved', decided_by=$2, decided_at=$3 where id=$1`, [refundId, approver, at]);
    await record(q, at, 'refund', refundId, approver, 'state', 'requested', 'approved');
  });
  await tell(m7, 'refund_done', r.customer_id, { amount: amount / 100 }, `refund-notice:${refundId}`);
  return { repeat: false };
}
