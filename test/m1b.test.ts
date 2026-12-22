import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { businessDay } from '../src/platform/time.js';
import { checkAccess } from '../src/m1/access.js';
import { approveParameterValue, getParameter, proposeParameterValue } from '../src/m1/parameters.js';
import * as cooks from '../src/m3/cooks.js';
import * as schedule from '../src/m3/schedule.js';
import * as m2 from '../src/m2/index.js';
import * as m7 from '../src/m7/index.js';
import { closeDb, freshWorld, makeAccount, setM2TestValues, setM3TestValues, setM5TestValues, setM6TestValues, setM7TestValues, setM8TestValues, setSignInTestValues, type World } from './helpers.js';

let w: World;
afterAll(closeDb);
beforeEach(async () => { w = await freshWorld({ realM4: true }); });
let k = 0; const key = () => `k-${++k}`;

describe('TC-M1-13: a parameter change with a future start date reaches M2 without any change to M2', () => {
  it('the cutoff used for a skip is the old value before the start date and the new value after it', async () => {
    for (const f of [setSignInTestValues, setM8TestValues, setM3TestValues, setM2TestValues, setM5TestValues, setM6TestValues, setM7TestValues]) await f(w.ctx);
    const [ops, a1, a2] = [await makeAccount(w.ctx, ['operations']), await makeAccount(w.ctx, ['administrator']), await makeAccount(w.ctx, ['administrator'])];
    const { cookId } = await cooks.inviteCook(w.m3, ops, { phone: '+918800000001', displayName: 'Asha' });
    await w.ctx.db.query(`update m1.account set status='active' where id=$1`, [cookId]);
    await cooks.updateProfile(w.m3, cookId, cookId, { kitchenArea: 'north', pickupDetails: 'gate 2', pickupWindow: '11:00-11:30' });
    await cooks.recordCookCheck(w.m3, ops, cookId, 'call'); await cooks.recordRegistration(w.m3, ops, cookId, 'FSSAI-1'); await cooks.setCookStatus(w.m3, ops, cookId, 'active', 'ok');
    await cooks.assignDeliveryAreas(w.m3, ops, cookId, ['north']);
    await cooks.declareDiets(w.m3, cookId, cookId, ['vegetarian']);
    await schedule.setCapacity(w.m3, ops, cookId, { value: 40, effectiveFrom: businessDay(w.clock.now(), 'Asia/Kolkata') });
    await schedule.setPrice(w.m3, cookId, cookId, { minor: 12000, currency: 'INR', effectiveFrom: businessDay(w.clock.now(), 'Asia/Kolkata') });
    const c = await makeAccount(w.ctx, ['customer']);
    const addr = (await m2.addAddress(w.m2, c, { label: 'Home', text: 'north office', area: 'north', handover: 'reception' })).addressId;
    const sub: any = await m2.createSubscription(w.m2, c, { cookId, plan: 'monthly', startDate: '2026-03-02', addressId: addr, key: key() });
    const pay = await m7.startPayment(w.m7, c, { subscriptionId: sub.subscriptionId, key: key() }); await m7.paymentConfirmed(w.m7, pay.paymentRef); // paid through M7

    // new cutoff from Wednesday 4 March 00:00 UTC: 12:00 instead of 18:00 the day before
    const p = await proposeParameterValue(w.ctx, a1, 'm2.cutoff', { time: '12:00', days_before: 1 }, new Date('2026-03-04T00:00:00Z'));
    if (p.state !== 'approved') await approveParameterValue(w.ctx, a2, p.id); // only money values need a second person
    w.clock.set(new Date('2026-03-03T06:00:00Z')); // before the start date
    expect(((await getParameter(w.ctx, 'm2.cutoff')) as any).value).toEqual({ time: '18:00', days_before: 1 });
    const before = await m2.submitSkip(w.m2, c, sub.subscriptionId, { days: ['2026-03-06'], key: key() });
    expect(before.days[0]).toMatchObject({ outcome: 'accepted', cutoff: '2026-03-05T12:30:00.000Z' }); // 18:00 IST, old value
    w.clock.set(new Date('2026-03-04T06:00:00Z')); // after it
    const after = await m2.submitSkip(w.m2, c, sub.subscriptionId, { days: ['2026-03-09'], key: key() });
    expect(after.days[0]).toMatchObject({ outcome: 'accepted', cutoff: '2026-03-08T06:30:00.000Z' }); // 12:00 IST, new value
  });
});

describe('TC-M1-19 / T-M1-010: access checks and parameter reads at launch volume', () => {
  it('2,000 customers, 15 cooks, riders and operations users: every answer is right and the timing is recorded', async () => {
    await setM8TestValues(w.ctx); await setM2TestValues(w.ctx);
    const now = w.clock.now();
    const ids: Record<string, string[]> = { customer: [], cook: [], rider: [], operations: [] };
    const counts: Record<string, number> = { customer: 2000, cook: 15, rider: 20, operations: 5 };
    const t0 = Date.now();
    await w.ctx.db.tx(async (q) => {
      for (const [role, n] of Object.entries(counts)) for (let i = 0; i < n; i++) {
        const id = (await q.query(`insert into m1.account(phone,email,display_name,language,status,created_at) values ($1,$2,$3,'en','active',$4) returning id`,
          [`+91${role.length}${String(i).padStart(7, '0')}`, `${role}${i}@example.test`, `${role} ${i}`, now])).rows[0].id as string;
        await q.query(`insert into m1.role_assignment(account_id,role,assigned_by,from_at) values ($1,$2,null,$3)`, [id, role, now]);
        ids[role].push(id);
      }
    });
    const loadMs = Date.now() - t0;
    // the lunch-hour pattern: many people at once, each doing an access check and a parameter read
    const checks: (() => Promise<boolean>)[] = [];
    for (const c of ids.customer) { checks.push(async () => (await checkAccess(w.ctx, c, 'open', 'interface:customer')).allow); checks.push(async () => !(await checkAccess(w.ctx, c, 'view', 'delivery_log')).allow); }
    for (const c of ids.cook) checks.push(async () => (await checkAccess(w.ctx, c, 'open', 'interface:cook')).allow);
    for (const r of ids.rider) checks.push(async () => !(await checkAccess(w.ctx, r, 'view', 'customer.allergies')).allow);
    for (const o of ids.operations) checks.push(async () => (await checkAccess(w.ctx, o, 'view', 'delivery_log')).allow);
    for (let i = 0; i < 1000; i++) checks.push(async () => (await getParameter(w.ctx, 'm2.cutoff')).set === true);
    const times: number[] = []; let wrong = 0, next = 0;
    const t1 = Date.now();
    await Promise.all(Array.from({ length: 20 }, async () => {
      while (next < checks.length) {
        const f = checks[next++], s = Date.now();
        if (!(await f())) wrong++;
        times.push(Date.now() - s);
      }
    }));
    const total = Date.now() - t1; times.sort((a, b) => a - b);
    const p95 = times[Math.floor(times.length * 0.95)];
    console.log(`M1 volume: ${checks.length} checks in ${total} ms (20 at a time), p95 ${p95} ms, max ${times.at(-1)} ms; loading ${loadMs} ms`);
    expect(wrong).toBe(0);              // correctness at volume; the availability and response figures are not set (OQ-032)
    expect(times.length).toBe(checks.length);
  }, 180000);
});
