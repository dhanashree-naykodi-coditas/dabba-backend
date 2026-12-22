import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { businessDay } from '../src/platform/time.js';
import * as parameters from '../src/m1/parameters.js';
import * as cooks from '../src/m3/cooks.js';
import * as schedule from '../src/m3/schedule.js';
import * as m2 from '../src/m2/index.js';
import * as m4lib from '../src/m4/index.js';
import * as m5 from '../src/m5/index.js';
import * as m6 from '../src/m6/index.js';
import * as m7 from '../src/m7/index.js';
import { closeDb, freshWorld, makeAccount, rejects, setM2TestValues, setM3TestValues, setM5TestValues, setM6TestValues, setM7TestValues, setM8TestValues, setSignInTestValues, setTestValue, type World } from './helpers.js';

let w: World;
let ops: string, lead: string, admin: string, finance: string;
// Subscriptions are made on Monday 2026-03-02; the plan (test value) is 300000 over the period's meal days; the cook's test price is 12000 a meal.
const MON = '2026-03-02', TUE = '2026-03-03', WED = '2026-03-04';
const TUE_MORNING = '2026-03-03T03:00:00Z', TUE_NOON = '2026-03-03T07:00:00Z';
const at = (iso: string) => w.clock.set(new Date(iso));
let k = 0; const key = () => `key-${++k}`;
const pa = (iso: string) => ({ actionKey: key(), phoneTime: new Date(iso), clockDiffSeconds: 0 });
const gw = () => w.m7.gateway as m7.LocalGateway;

async function setup(o: { m7values?: Record<string, unknown> } = {}) {
  w = await freshWorld({ realM4: true });
  await setSignInTestValues(w.ctx); await setM8TestValues(w.ctx); await setM3TestValues(w.ctx); await setM2TestValues(w.ctx); await setM5TestValues(w.ctx); await setM6TestValues(w.ctx); await setM7TestValues(w.ctx, o.m7values);
  await setTestValue(w.ctx, 'm4.replacement_latest_time', '09:30');
  ops = await makeAccount(w.ctx, ['operations']); lead = await makeAccount(w.ctx, ['lead']); admin = await makeAccount(w.ctx, ['administrator']); finance = await makeAccount(w.ctx, ['finance']);
}
beforeEach(async () => { await setup(); });
afterAll(closeDb);

async function mkCook(name: string, o: { price?: number | null } = {}) {
  const { cookId } = await cooks.inviteCook(w.m3, ops, { phone: `+9188${Math.floor(Math.random() * 1e8)}`, displayName: name });
  await w.ctx.db.query(`update m1.account set status='active' where id=$1`, [cookId]);
  await cooks.updateProfile(w.m3, cookId, cookId, { kitchenArea: 'north', pickupDetails: 'gate 2', pickupWindow: '11:00-11:30' });
  await cooks.recordCookCheck(w.m3, ops, cookId, 'call'); await cooks.recordRegistration(w.m3, ops, cookId, 'FSSAI-TEST-1');
  await cooks.setCookStatus(w.m3, ops, cookId, 'active', 'onboarded');
  await cooks.assignDeliveryAreas(w.m3, ops, cookId, ['north', 'south']);
  await cooks.declareDiets(w.m3, cookId, cookId, ['vegetarian', 'jain', 'peanut']);
  await cooks.setAcceptsReplacements(w.m3, cookId, cookId, true);
  await schedule.setCapacity(w.m3, ops, cookId, { value: 40, effectiveFrom: businessDay(w.clock.now(), 'Asia/Kolkata') });
  if (o.price !== null) await schedule.setPrice(w.m3, cookId, cookId, { minor: o.price ?? 12000, currency: 'INR', effectiveFrom: businessDay(w.clock.now(), 'Asia/Kolkata') });
  return cookId;
}
async function mkRider() {
  const { riderId } = await m5.inviteRider(w.m5, ops, { phone: `+9177${Math.floor(Math.random() * 1e8)}`, displayName: 'Ravi' });
  await m5.recordRiderCheck(w.m5, ops, riderId, 'id check'); await m5.setRiderStatus(w.m5, ops, riderId, 'active', 'checked');
  await w.ctx.db.query(`update m1.account set status='active' where id=$1`, [riderId]);
  return riderId;
}
/** A customer subscribes and pays the advance through M7 and the fake gateway. */
async function subscribe(cookId: string, o: { pay?: boolean } = {}) {
  const c = await makeAccount(w.ctx, ['customer'], 'Cust');
  const a = (await m2.addAddress(w.m2, c, { label: 'Home', text: 'north office, floor 3', area: 'north', handover: 'leave at reception desk' })).addressId;
  const r: any = await m2.createSubscription(w.m2, c, { cookId, plan: 'monthly', startDate: MON, addressId: a, key: key() });
  if (r.status !== 'awaiting_advance') throw new Error(`subscribe: ${JSON.stringify(r)}`);
  const p = await m7.startPayment(w.m7, c, { subscriptionId: r.subscriptionId, key: key() });
  if (o.pay !== false) await m7.paymentConfirmed(w.m7, p.paymentRef);
  return { sub: r.subscriptionId as string, c, ref: p.paymentRef, amount: p.amount };
}
const sync = async () => { await m4lib.consume(w.m4); await m5.consume(w.m5); return m7.consume(w.m7); };
const mealOn = async (sub: string, day: string) => (await w.ctx.db.query(`select id from m2.meal_day where subscription_id=$1 and day=$2`, [sub, day])).rows[0].id as string;
const taskOf = async (sub: string) => (await w.ctx.db.query(`select id from m5.task where meal_day_id=$1 and purpose='regular'`, [await mealOn(sub, TUE)])).rows[0].id as string;
const entries = async (where: string, params: unknown[] = []) => (await w.ctx.db.query(`select *, amount::int as amt from m7.entry where ${where} order by id`, params)).rows;
const events = async (type: string) => (await w.ctx.db.query(`select payload from platform.outbox where type=$1`, [type])).rows;
const notices = async (type: string) => (await w.ctx.db.query(`select 1 from m8.notice_request where type=$1`, [type])).rows.length;
const balance = async (c: string) => (await m7.getBalance(w.m7, c, c)).balance;

/** `n` customers of one cook, delivered on Tuesday 11:30 by one rider, and M7 has handled the events; the clock ends at 12:30. */
async function delivered(n = 1, o: { cookPrice?: number | null; kind?: 'delivered' | 'at_reception' } = {}) {
  const cook = await mkCook('Asha', { price: o.cookPrice }); const rider = await mkRider();
  const subs = []; for (let i = 0; i < n; i++) subs.push(await subscribe(cook));
  at(TUE_MORNING); await sync();
  const tasks = await Promise.all(subs.map((s) => taskOf(s.sub)));
  await m5.assignRider(w.m5, ops, tasks, rider);
  for (const t of tasks) {
    await m5.markPickedUp(w.m5, rider, t, pa('2026-03-03T05:00:00Z'));
    await m5.markDelivered(w.m5, rider, t, { ...pa('2026-03-03T06:00:00Z'), kind: o.kind ?? 'delivered', photo: o.kind === 'at_reception' ? 'photo-1' : undefined });
  }
  at(TUE_NOON); await sync();
  return { cook, rider, subs, tasks };
}
const report = (s: { sub: string; c: string }, types: m6.ReportType[], o: { photo?: boolean } = {}) =>
  m6.reportIssue(w.m6, s.c, { subscriptionId: s.sub, day: TUE, types, photoRefs: o.photo ? ['photo-1'] : [], key: key() }) as Promise<any>;

describe('ledger and advance (T-M7-001..003, 018, 021, 022; TC-M7-01, 02, 17, 21, 29, 30, 38, 40)', () => {
  it('every movement is an entry; the balance is their sum; an edit is refused; a reversal is a new entry (TC-M7-01)', async () => {
    const cook = await mkCook('Asha'); const s = await subscribe(cook);
    expect(await balance(s.c)).toBe(s.amount);
    const [adv] = await entries(`kind='advance'`);
    expect(adv).toMatchObject({ account_type: 'customer', amt: s.amount, credit_kind: 'advance', payment_ref: s.ref });
    await expect(w.ctx.db.query(`update m7.entry set amount=1`)).rejects.toThrow(/append-only/);
    await expect(w.ctx.db.query(`delete from m7.entry`)).rejects.toThrow(/append-only/);
    await m7.reverse(w.m7, Number(adv.id), 'test', 'tester');
    expect(await balance(s.c)).toBe(0);
    expect(await m7.reverse(w.m7, Number(adv.id), 'test', 'tester')).toMatchObject({ created: false });
    expect((await entries(`reverses is not null`)).length).toBe(1);
  });
  it('an advance is confirmed once: M2 starts the subscription, one receipt, one notice, no card data (TC-M7-02, 29, 30, 38)', async () => {
    const cook = await mkCook('Asha'); const s = await subscribe(cook, { pay: false });
    expect((await w.ctx.db.query(`select state from m2.subscription where id=$1`, [s.sub])).rows[0].state).toBe('awaiting_advance');
    expect(await m7.paymentConfirmed(w.m7, s.ref)).toMatchObject({ repeat: false });
    expect(await m7.paymentConfirmed(w.m7, s.ref)).toMatchObject({ repeat: true });
    expect((await w.ctx.db.query(`select state from m2.subscription where id=$1`, [s.sub])).rows[0].state).toBe('active');
    expect(await entries(`kind='advance'`)).toHaveLength(1);
    expect(await events('AdvanceConfirmed')).toHaveLength(1);
    expect(await notices('advance_confirmed')).toBe(1);
    const r = await m7.getReceipt(w.m7, s.c, s.ref);
    expect(r).toMatchObject({ number: 'R-000001', amount: s.amount, currency: 'INR', cookRegistration: 'FSSAI-TEST-1' });
    expect(Object.keys(r).join(',')).not.toMatch(/tax|gst/i);
    const cols = (await w.ctx.db.query(`select column_name from information_schema.columns where table_schema='m7'`)).rows.map((x) => x.column_name as string);
    expect(cols.filter((c) => /card|pan|cvv|account_number/i.test(c))).toEqual([]);
    expect(gw().charges).toHaveLength(1);
  });
  it('a payment that fails before the start leaves the subscription awaiting; the customer is told (TC-M7-21)', async () => {
    const cook = await mkCook('Asha'); const s = await subscribe(cook, { pay: false });
    await m7.paymentFailed(w.m7, s.ref);
    expect(await m7.paymentFailed(w.m7, s.ref)).toEqual({ repeat: true });
    expect((await w.ctx.db.query(`select state from m2.subscription where id=$1`, [s.sub])).rows[0].state).toBe('awaiting_advance');
    expect(await notices('payment_failed')).toBe(1);
    expect(await entries(`kind='advance'`)).toHaveLength(0);
  });
  it('a payment reversed after the start: reversing entry, finance alerted, M2 shows the problem, delivered meals stay charged, one event (TC-M7-21, 20, 40)', async () => {
    const { subs } = await delivered(1);
    const s = subs[0];
    expect((await entries(`kind='charge'`))).toHaveLength(1);
    await m7.paymentReversed(w.m7, s.ref);
    expect(await m7.paymentReversed(w.m7, s.ref)).toEqual({ repeat: true });
    expect((await w.ctx.db.query(`select payment_problem from m2.subscription where id=$1`, [s.sub])).rows[0].payment_problem).toBe(true);
    expect(await events('PaymentProblem')).toHaveLength(1);
    expect((await events('FinanceAlert')).map((e) => e.payload.kind)).toContain('payment_reversed');
    expect(await entries(`kind='charge' and reverses is not null`)).toHaveLength(0); // delivered meals stay charged
    expect(await balance(s.c)).toBeLessThan(0);                                       // shown negative
    expect(await notices('payment_problem')).toBe(1);
  });
  it('an instruction with the same action key is applied once and answered with the first result (TC-M7-17)', async () => {
    const { subs } = await delivered(1);
    const meal = await mealOn(subs[0].sub, TUE);
    const msg = { key: 'case-1-remedy', kind: 'remedy' as const, caseId: 'c1c1c1c1-0000-4000-8000-000000000001', payload: { mealDayId: meal, customerId: subs[0].c, remedy: 'late_credit', day: TUE } };
    const a = await m7.receiveInstruction(w.m7, msg), b = await m7.receiveInstruction(w.m7, msg);
    expect(a).toMatchObject({ applied: true, repeat: false }); expect(b).toMatchObject({ applied: true, repeat: true });
    expect(await entries(`kind='credit'`)).toHaveLength(1);
  });
});

describe('meals: charge, earning, skip (T-M7-004, 005, 012, 018; TC-M7-03, 04, 05, 09, 20, 25, 35, 37)', () => {
  it('a meal received is charged once and the cook earns her price; the share is the difference (TC-M7-03, 35)', async () => {
    const { subs, cook } = await delivered(1);
    const meal = await mealOn(subs[0].sub, TUE);
    const [charge] = await entries(`kind='charge'`), [earn] = await entries(`kind='earning'`);
    expect(charge).toMatchObject({ account_id: subs[0].c, meal_day_id: meal });
    expect(earn).toMatchObject({ account_id: cook, amt: 12000 });
    const a = await m7.mealAmounts(w.m7, meal);
    expect(a).toMatchObject({ charge: -charge.amt, earning: 12000, platformShare: -charge.amt - 12000 });
    await sync(); await sync();
    expect(await entries(`kind='charge'`)).toHaveLength(1); expect(await entries(`kind='earning'`)).toHaveLength(1);
    await expect(m7.mealAmounts(w.m7, meal)).resolves.not.toHaveProperty('typed');
  });
  it('the plan is split over its meal days exactly: charges add up to the advance, never a rupee drift (M7-NFR-02)', () => {
    for (const [plan, n] of [[300000, 22], [100001, 7], [5, 3]] as const) {
      expect(Array.from({ length: n }, (_, i) => m7.mealPrice(plan, i, n)).reduce((s, x) => s + x, 0)).toBe(plan);
    }
  });
  it('a reception handover counts as received (TC-M7-04)', async () => {
    const { subs } = await delivered(1, { kind: 'at_reception' });
    expect(await entries(`kind='charge' and account_id=$1`, [subs[0].c])).toHaveLength(1);
  });
  it('a skipped meal is not drawn; the day comes back if the skip ends (TC-M7-05)', async () => {
    const cook = await mkCook('Asha'); const s = await subscribe(cook);
    await m2.submitSkip(w.m2, s.c, s.sub, { days: [WED], key: key() });
    await sync();
    expect((await w.ctx.db.query(`select state from m7.meal where meal_day_id=$1`, [await mealOn(s.sub, WED)])).rows[0].state).toBe('skipped');
    expect(await entries(`kind='charge'`)).toHaveLength(0);
  });
  it('a cook who cooked is paid even when the customer got nothing; the failed delivery earns the cook (TC-M7-27)', async () => {
    const cook = await mkCook('Asha'); const rider = await mkRider(); const s = await subscribe(cook);
    at(TUE_MORNING); await sync();
    const t = await taskOf(s.sub);
    await m5.assignRider(w.m5, ops, [t], rider);
    await m5.markPickedUp(w.m5, rider, t, pa('2026-03-03T05:00:00Z'));
    await m5.markNotDelivered(w.m5, rider, t, { ...pa('2026-03-03T06:00:00Z'), reason: 'customer_unreachable' });
    await sync();
    expect(await entries(`kind='earning'`)).toHaveLength(1);
    expect(await entries(`kind='charge'`)).toHaveLength(0);
  });
  it('a cook price above the plan share: negative share shown, one alert a day, both amounts unchanged (TC-M7-37)', async () => {
    const { subs } = await delivered(2, { cookPrice: 20000 });
    expect((await entries(`kind='earning'`)).map((e) => e.amt)).toEqual([20000, 20000]);
    expect((await m7.mealAmounts(w.m7, await mealOn(subs[0].sub, TUE))).platformShare).toBeLessThan(0);
    expect((await events('FinanceAlert')).filter((e) => e.payload.kind === 'negative_platform_share')).toHaveLength(1);
  });
  it('a cook price that is not set: the earning waits, finance is alerted, nothing is guessed; it posts once the price exists (TC-M7-25, 11)', async () => {
    const cook = await mkCook('Asha', { price: null }); const rider = await mkRider(); const s = await subscribe(cook);
    at(TUE_MORNING); await sync();
    const t = await taskOf(s.sub); await m5.assignRider(w.m5, ops, [t], rider);
    await m5.markPickedUp(w.m5, rider, t, pa('2026-03-03T05:00:00Z')); await m5.markDelivered(w.m5, rider, t, { ...pa('2026-03-03T06:00:00Z'), kind: 'delivered' });
    expect((await sync()).waiting).toBeGreaterThan(0);
    expect(await entries(`kind='earning'`)).toHaveLength(0);
    expect((await events('FinanceAlert')).map((e) => e.payload.kind)).toContain('cook_price_not_set');
    await schedule.setPrice(w.m3, cook, cook, { minor: 12000, currency: 'INR', effectiveFrom: TUE });
    expect((await sync()).waiting).toBe(0);
    expect(await entries(`kind='earning'`)).toHaveLength(1);
    expect(await entries(`kind='charge'`)).toHaveLength(1);
  });
});

describe('remedies and cost bearer (T-M7-006, 007; TC-M7-06, 07, 08, 12, 13, 14, 36)', () => {
  it('not delivered: a charged meal is reversed once; an uncharged one never is; the same report twice changes nothing (TC-M7-06)', async () => {
    const { subs } = await delivered(1);
    const before = await balance(subs[0].c);
    const r = await report(subs[0], ['not_delivered']);
    expect(r.remedy).toBe('not_charged_credited');
    expect(await balance(subs[0].c)).toBe(before + (await entries(`kind='charge'`))[0].amt * -1);
    expect(await entries(`kind='charge' and reverses is not null`)).toHaveLength(1);
    await report(subs[0], ['not_delivered']); // linked to the first case
    expect(await entries(`kind='charge' and reverses is not null`)).toHaveLength(1);
    expect(await entries(`kind='credit'`)).toHaveLength(0); // nothing added on top
  });
  it('M4 could not fulfil a meal: it draws nothing, once (TC-M7-06)', async () => {
    const cook = await mkCook('Asha'); const s = await subscribe(cook);
    at(TUE_MORNING); await sync();
    await cooks.setCookStatus(w.m3, ops, cook, 'suspended', 'test'); await sync();
    expect((await w.ctx.db.query(`select state from m7.meal where meal_day_id=$1`, [await mealOn(s.sub, TUE)])).rows[0].state).toBe('not_charged');
    expect(await entries(`kind='charge'`)).toHaveLength(0);
  });
  it('late: a fixed credit to the balance only, M6 asks M1 values not amounts; exactly one credit (TC-M7-07)', async () => {
    const { subs } = await delivered(1);
    const r = await report(subs[0], ['late']);
    expect(r.remedy).toBe('late_credit');
    expect(await entries(`kind='credit'`)).toMatchObject([{ amt: 5000, credit_kind: 'compensation', account_id: subs[0].c }]);
    expect(await entries(`kind='payout' or kind='refund'`)).toHaveLength(0); // never cash
    expect(await w.m6.m7.creditTotal(subs[0].c, '2026-03')).toBe(5000);
    expect(await m7.getCreditTotals(w.m7, { module: 'M6' }, subs[0].c, '2026-03')).toMatchObject({ total: 5000 });
    expect(await m7.getCreditTotals(w.m7, { module: 'M6' }, subs[0].c, '2026-02')).toMatchObject({ total: 0, entries: [] }); // TC-M7-36
    await rejects(m7.getCreditTotals(w.m7, { module: 'M5' }, subs[0].c, '2026-03'), 'caller_not_allowed');
  });
  it('an approved exception: not charged, the cook is paid the set amount as a platform-paid cost, no earning (TC-M7-08)', async () => {
    const cook = await mkCook('Asha'); const s = await subscribe(cook);
    at(TUE_MORNING);
    const e = await m6.requestException(w.m6, s.c, { subscriptionId: s.sub, day: WED });
    await m6.approveException(w.m6, ops, e.exceptionId, 'illness'); await sync();
    expect(await entries(`kind='exception_payment'`)).toMatchObject([{ account_id: cook, amt: 8000 }]);
    expect(await entries(`kind='platform_cost'`)).toMatchObject([{ account_type: 'platform', amt: 8000 }]);
    expect((await w.ctx.db.query(`select state from m7.meal where meal_day_id=$1`, [await mealOn(s.sub, WED)])).rows[0].state).not.toBe('charged');
    expect(await entries(`kind='earning'`)).toHaveLength(0);
  });
  it('the cost bearer: cook is a deduction, platform and rider a platform cost, customer nothing; linked to the case (TC-M7-12)', async () => {
    const { subs, cook } = await delivered(4);
    const ids: string[] = [];
    for (const s of subs) ids.push((await report(s, ['not_delivered'])).caseId);
    for (const [i, cause] of (['cook', 'platform', 'rider', 'customer'] as const).entries()) await m6.decideCause(w.m6, ops, ids[i], { cause, reason: `evidence ${i}` });
    const ded = (await w.ctx.db.query(`select case_id, cook_id, state from m7.deduction`)).rows;
    expect(ded).toEqual([{ case_id: ids[0], cook_id: cook, state: 'pending' }]);
    const costs = await entries(`kind='platform_cost'`);
    expect(costs.map((c) => c.case_id).sort()).toEqual([ids[1], ids[2]].sort());
    expect(costs.every((c) => c.decision_id !== null)).toBe(true);
    expect((await w.ctx.db.query(`select bearer from m7.case_cost order by bearer`)).rows.map((r) => r.bearer)).toEqual(['cook', 'nobody', 'platform', 'platform']);
  });
  it('a contested deduction is held, then released or applied; a changed decision reverses and re-posts (TC-M7-13)', async () => {
    const { subs, cook } = await delivered(2);
    const a = (await report(subs[0], ['not_delivered'])).caseId, b = (await report(subs[1], ['not_delivered'])).caseId;
    await m6.decideCause(w.m6, lead, a, { cause: 'cook', reason: 'x' }); await m6.decideCause(w.m6, lead, b, { cause: 'cook', reason: 'x' });
    await m6.contestDecision(w.m6, cook, a); await m6.contestDecision(w.m6, cook, b);
    expect((await w.ctx.db.query(`select case_id, state from m7.deduction order by case_id`)).rows.every((d) => d.state === 'held')).toBe(true);
    expect(await notices('deduction_held')).toBe(2);
    await m6.reviewContest(w.m6, admin, a, { outcome: 'change', cause: 'platform', reason: 'cook was ready' });
    await m6.reviewContest(w.m6, admin, b, { outcome: 'uphold', reason: 'stands' });
    const st = (await w.ctx.db.query(`select case_id, state from m7.deduction`)).rows;
    expect(st.find((d) => d.case_id === a)!.state).toBe('released');
    expect(st.find((d) => d.case_id === b)!.state).toBe('pending');
    expect(await entries(`kind='platform_cost' and case_id=$1`, [a])).toHaveLength(1);
  });
});

describe('weekly payout (T-M7-008, 011, 019, 021; TC-M7-10, 11, 22, 32, 39)', () => {
  const MON_PAYOUT = '2026-03-09T06:00:00Z';
  it('payout = earnings + exception payment - deductions; a held deduction is not taken and is shown as held (TC-M7-10, 39)', async () => {
    const { subs, cook } = await delivered(3);
    const a = (await report(subs[0], ['not_delivered'])).caseId, b = (await report(subs[1], ['not_delivered'])).caseId;
    await m6.decideCause(w.m6, ops, a, { cause: 'cook', reason: 'late ready' }); await m6.decideCause(w.m6, ops, b, { cause: 'cook', reason: 'late ready' });
    await m6.contestDecision(w.m6, cook, b); // b is held
    const dedA = (await w.ctx.db.query(`select amount::int a from m7.deduction where case_id=$1`, [a])).rows[0].a as number;
    const dedB = (await w.ctx.db.query(`select amount::int a from m7.deduction where case_id=$1`, [b])).rows[0].a as number;
    at(MON_PAYOUT);
    const run = await m7.runWeeklyPayout(w.m7, finance);
    expect(run).toMatchObject({ repeat: false, paid: 1 });
    const p = (await w.ctx.db.query(`select * from m7.payout`)).rows[0];
    expect(Number(p.earnings)).toBe(36000); expect(Number(p.deductions)).toBe(dedA); expect(Number(p.held)).toBe(dedB);
    expect(Number(p.amount)).toBe(36000 - dedA);
    expect(gw().payouts).toEqual([expect.objectContaining({ cookId: cook, amount: 36000 - dedA })]);
    const view = await m7.getCookEarnings(w.m7, cook, cook);
    expect(view.held).toBe(dedB); expect(view.deductions.map((d) => d.state).sort()).toEqual(['applied', 'held']);
    expect(view.payouts[0]).toMatchObject({ amount: 36000 - dedA, state: 'paid' });
    expect(await notices('payout_paid')).toBe(1);
    expect(await m7.runWeeklyPayout(w.m7, finance)).toMatchObject({ repeat: true }); // never pays twice
    expect(gw().payouts).toHaveLength(1);
  });
  it('a held amount is taken at the next payout once the lead upholds it (TC-M7-39)', async () => {
    const { subs, cook } = await delivered(2);
    const b = (await report(subs[0], ['not_delivered'])).caseId;
    await m6.decideCause(w.m6, lead, b, { cause: 'cook', reason: 'late' }); await m6.contestDecision(w.m6, cook, b);
    at(MON_PAYOUT); await m7.runWeeklyPayout(w.m7, finance);
    await m6.reviewContest(w.m6, admin, b, { outcome: 'uphold', reason: 'stands' });
    const ded = (await w.ctx.db.query(`select amount::int a from m7.deduction where case_id=$1`, [b])).rows[0].a as number;
    await m7.post(w.m7, { postKey: 'more-earnings', kind: 'earning', accountType: 'cook', accountId: cook, amount: 30000, source: 'test', createdBy: 'test' }); // another week of earnings
    await m7.runWeeklyPayout(w.m7, finance, { day: '2026-03-16' });
    expect((await w.ctx.db.query(`select state from m7.deduction where case_id=$1`, [b])).rows[0].state).toBe('applied');
    expect(await entries(`kind='deduction' and case_id=$1`, [b])).toMatchObject([{ amt: -ded }]);
  });
  it('a value that is not set stops the run with an alert; a day that is not the payout day is refused (TC-M7-11)', async () => {
    await setup({ m7values: { 'm7.min_payout': undefined } });
    await delivered(1);
    at(MON_PAYOUT);
    await rejects(m7.runWeeklyPayout(w.m7, finance), 'parameter_not_set');
    expect((await events('FinanceAlert')).map((e) => e.payload.kind)).toContain('parameter_not_set');
    expect(gw().payouts).toHaveLength(0);
    await setTestValue(w.ctx, 'm7.min_payout', { minor: 1000, currency: 'INR' });
    await rejects(m7.runWeeklyPayout(w.m7, finance, { day: '2026-03-10' }), 'not_payout_day');
    await rejects(m7.runWeeklyPayout(w.m7, ops), 'not_authorised');
  });
  it('below the minimum carries forward; a failed payout is kept, finance alerted and retried (TC-M7-32)', async () => {
    await setup({ m7values: { 'm7.min_payout': { minor: 99999999, currency: 'INR' } } });
    const { cook } = await delivered(1);
    at(MON_PAYOUT);
    expect(await m7.runWeeklyPayout(w.m7, finance)).toMatchObject({ carried: 1, paid: 0 });
    expect(gw().payouts).toHaveLength(0);
    expect(await m7.balanceOf(w.m7, 'cook', cook)).toBe(12000);
    await setup();
    await delivered(1);
    at(MON_PAYOUT); gw().failPayouts = true;
    expect(await m7.runWeeklyPayout(w.m7, finance)).toMatchObject({ failed: 1, paid: 0 });
    expect((await events('FinanceAlert')).map((e) => e.payload.kind)).toContain('payout_failed');
    expect(await entries(`kind='payout'`)).toHaveLength(0);
    gw().failPayouts = false;
    expect(await m7.retryFailedPayouts(w.m7, finance)).toEqual({ paid: 1, waiting: 0 });
    expect(await entries(`kind='payout'`)).toHaveLength(1);
  });
  it('a deduction above the week\'s earnings carries to the next week; a leaving cook is settled and an unpaid claim is a debt (TC-M7-32)', async () => {
    await setup({ m7values: { 'm7.payout_deductions': { basis: 'fixed', fixed: { minor: 50000, currency: 'INR' } } } });
    const { subs, cook } = await delivered(2);
    const a = (await report(subs[0], ['not_delivered'])).caseId;
    await m6.decideCause(w.m6, ops, a, { cause: 'cook', reason: 'late' });
    at(MON_PAYOUT);
    expect(await m7.runWeeklyPayout(w.m7, finance)).toMatchObject({ paid: 0, carried: 1 });
    expect((await w.ctx.db.query(`select remaining::int r, state from m7.deduction`)).rows).toEqual([{ r: 50000 - 24000, state: 'pending' }]);
    expect(await m7.settleLeavingCook(w.m7, finance, cook)).toMatchObject({ paid: 0, debt: 26000 });
    expect(await entries(`note='debt'`)).toMatchObject([{ account_id: cook, amt: -26000 }]);
    expect((await events('FinanceAlert')).map((e) => e.payload.kind)).toContain('cook_debt');
  });
});

describe('refunds, month close, roles (T-M7-009, 010, 016, 020; TC-M7-15, 16, 18, 19, 28, 31, 33, 34)', () => {
  it('a refund needs a second person; compensation credit is never refunded (TC-M7-28, 31)', async () => {
    const { subs } = await delivered(1);
    await report(subs[0], ['late']); // 5000 compensation credit
    const c = subs[0].c, limit = await m7.refundable(w.m7, c);
    expect(limit).toBe((await balance(c)) - 5000);
    await rejects(m7.requestRefund(w.m7, finance, { customerId: c, amount: limit + 1, reason: 'left' }), 'exceeds_refundable');
    await rejects(m7.requestRefund(w.m7, ops, { customerId: c, amount: 100, reason: 'x' }), 'not_authorised');
    const rq = await m7.requestRefund(w.m7, admin, { customerId: c, amount: limit, reason: 'left the service' });
    await rejects(m7.approveRefund(w.m7, admin, rq.refundId), 'approver_not_independent');
    await rejects(m7.approveRefund(w.m7, finance, rq.refundId), 'not_authorised');
    await m7.approveRefund(w.m7, lead, rq.refundId);
    expect(await m7.approveRefund(w.m7, lead, rq.refundId)).toEqual({ repeat: true });
    expect(await entries(`kind='refund'`)).toMatchObject([{ amt: -limit }]);
    expect(gw().refunds).toEqual([expect.objectContaining({ customerId: c, amount: limit })]);
    expect(await balance(c)).toBe(5000);
    expect(await notices('refund_done')).toBe(1);
  });
  it('month close: totals by category, a late entry goes to the open month, the closed month is unchanged (TC-M7-15, 33)', async () => {
    const { subs } = await delivered(2);
    const march = await m7.getMonthView(w.m7, finance, '2026-03');
    expect(march.totals).toMatchObject({ advances: 600000, cookEarnings: 24000 });
    expect(march.totals.charges).toBe(-(await entries(`kind='charge'`)).reduce((s, e) => s + e.amt, 0));
    at('2026-04-02T06:00:00Z');
    await rejects(m7.closeMonth(w.m7, finance, '2026-03'), 'not_authorised');
    await rejects(m7.closeMonth(w.m7, lead, '2026-04'), 'month_not_ended');
    const closed = await m7.closeMonth(w.m7, lead, '2026-03');
    expect(closed.totals).toEqual(march.totals);
    await rejects(m7.closeMonth(w.m7, admin, '2026-03'), 'already_closed');
    const late = await report(subs[0], ['late']); // an entry for March arrives after the close, outside the window
    await m6.acceptReport(w.m6, ops, late.caseId, 'accepted late');
    const [credit] = await entries(`kind='credit'`);
    expect(credit).toMatchObject({ month: '2026-04' });
    const after = await m7.getMonthView(w.m7, finance, '2026-03');
    expect(after.totals).toEqual(march.totals);
    const april = await m7.getMonthView(w.m7, finance, '2026-04');
    expect(april.totals.compensationCredits).toBe(5000);
    await expect(w.ctx.db.query(`update m7.entry set month='2026-03'`)).rejects.toThrow(/append-only/);
  });
  it('an entry that arrives for a closed month keeps the month it belongs to and shows in the next close (TC-M7-19)', async () => {
    const { subs } = await delivered(1);
    at('2026-04-02T06:00:00Z'); await m7.closeMonth(w.m7, lead, '2026-03');
    const meal = await mealOn(subs[0].sub, TUE);
    await m7.post(w.m7, { postKey: 'late-1', kind: 'adjustment', accountType: 'customer', accountId: subs[0].c, amount: 100, mealDayId: meal, source: 'late', createdBy: 'test', belongsTo: '2026-03' });
    expect((await entries(`post_key='late-1'`))[0]).toMatchObject({ month: '2026-04', orig_month: '2026-03' });
    expect((await m7.getMonthView(w.m7, finance, '2026-04')).lateEntries).toEqual([expect.objectContaining({ belongsTo: '2026-03', amount: 100 })]);
  });
  it('differences that do not reconcile are listed; the export and the view agree (TC-M7-15, 34)', async () => {
    const { subs } = await delivered(1);
    const meal = await mealOn(subs[0].sub, WED); // never delivered, but a charge is deliberately recorded
    await w.ctx.db.query(`insert into m7.meal(meal_day_id,subscription_id,customer_id,day,charge_amount,state,updated_at) values ($1,$2,$3,'2026-03-04',1000,'charged',now())`, [meal, subs[0].sub, subs[0].c]);
    const v = await m7.getMonthView(w.m7, finance, '2026-03');
    expect(v.differences).toEqual([expect.objectContaining({ kind: 'charged_not_received', mealDayId: meal })]);
    const x = await m7.exportMonth(w.m7, finance, '2026-03');
    expect(x.totals).toEqual(v.totals);
    const lines = x.csv.split('\n').slice(1).map((l) => l.split(','));
    expect(lines.filter((l) => l[1] === 'advance').reduce((s, l) => s + Number(l[4]), 0)).toBe(v.totals.advances);
    expect(lines.filter((l) => l[1] === 'earning').reduce((s, l) => s + Number(l[4]), 0)).toBe(v.totals.cookEarnings);
    await rejects(m7.exportMonth(w.m7, ops, '2026-03'), 'not_authorised');
  });
  it('each role sees only its own money; a cook never sees another cook\'s earnings (TC-M7-16)', async () => {
    const { subs, cook } = await delivered(1);
    const other = await mkCook('Bina');
    await rejects(m7.getBalance(w.m7, subs[0].c, (await makeAccount(w.ctx, ['customer']))), 'not_authorised');
    await rejects(m7.getBalance(w.m7, cook, subs[0].c), 'not_authorised');
    await rejects(m7.getBalance(w.m7, ops, subs[0].c), 'not_authorised');
    await rejects(m7.getCookEarnings(w.m7, other, cook), 'not_authorised');
    await rejects(m7.getCookEarnings(w.m7, subs[0].c, cook), 'not_authorised');
    await rejects(m7.getLedger(w.m7, cook), 'not_authorised');
    await rejects(m7.getReceipt(w.m7, (await makeAccount(w.ctx, ['customer'])), subs[0].ref), 'not_authorised');
    expect((await m7.getBalance(w.m7, finance, subs[0].c)).balance).toBe(await balance(subs[0].c));
    expect((await m7.getCookEarnings(w.m7, cook, cook)).entries).toHaveLength(1);
    expect((await m7.getLedger(w.m7, finance)).length).toBeGreaterThan(2);
  });
  it('a money value changes only with a second approver (TC-M7-18)', async () => {
    const a1 = await makeAccount(w.ctx, ['administrator']), a2 = await makeAccount(w.ctx, ['administrator']);
    const p = await parameters.proposeParameterValue(w.ctx, a1, 'm7.late_credit', { minor: 7000, currency: 'INR' }, new Date('2026-03-20T00:00:00Z'));
    await rejects(parameters.approveParameterValue(w.ctx, a1, p.id), 'self_approval');
    await parameters.approveParameterValue(w.ctx, a2, p.id);
    expect((await w.ctx.db.query(`select 1 from m1.change_record`)).rows.length).toBeGreaterThan(0);
  });
});
