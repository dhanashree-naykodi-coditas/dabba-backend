import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { businessDay } from '../src/platform/time.js';
import { createHttpServer } from '../src/http/server.js';
import { consume as m7consume } from '../src/m7/meals.js';
import { consume as m4consume } from '../src/m4/events.js';
import { consume as m5consume } from '../src/m5/tasks.js';
import * as cooks from '../src/m3/cooks.js';
import * as schedule from '../src/m3/schedule.js';
import { closeDb, freshWorld, makeAccount, setM2TestValues, setM3TestValues, setM5TestValues, setM6TestValues, setM7TestValues, setM8TestValues, setSignInTestValues, type World } from './helpers.js';

let w: World, server: Server, base: string;
let cookId: string, opsId: string;
const call = async (method: string, path: string, body?: unknown, token?: string) => {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: (await r.json()) as any };
};

beforeAll(async () => {
  w = await freshWorld({ realM4: true });
  for (const f of [setSignInTestValues, setM8TestValues, setM3TestValues, setM2TestValues, setM5TestValues, setM6TestValues, setM7TestValues]) await f(w.ctx);
  const ops = await makeAccount(w.ctx, ['operations']);
  opsId = ops;
  ({ cookId } = await cooks.inviteCook(w.m3, ops, { phone: '+918800000002', displayName: 'Asha' }));
  await w.ctx.db.query(`update m1.account set status='active' where id=$1`, [cookId]);
  await cooks.updateProfile(w.m3, cookId, cookId, { kitchenArea: 'north', pickupDetails: 'gate 2', pickupWindow: '11:00-11:30' });
  await cooks.recordCookCheck(w.m3, ops, cookId, 'call'); await cooks.recordRegistration(w.m3, ops, cookId, 'FSSAI-1'); await cooks.setCookStatus(w.m3, ops, cookId, 'active', 'ok');
  await cooks.assignDeliveryAreas(w.m3, ops, cookId, ['north']);
  await cooks.declareDiets(w.m3, cookId, cookId, ['vegetarian']);
  const today = businessDay(w.clock.now(), 'Asia/Kolkata');
  await schedule.setCapacity(w.m3, ops, cookId, { value: 40, effectiveFrom: today });
  await schedule.setPrice(w.m3, cookId, cookId, { minor: 12000, currency: 'INR', effectiveFrom: today });
  server = createHttpServer(w as any).listen(0);
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { server.close(); await closeDb(); });

describe('customer flow over HTTP: sign up, subscribe, pay, view, skip', () => {
  it('works end to end, and refuses what it should', async () => {
    expect((await call('GET', '/me')).status).toBe(401);                                   // nothing without a session
    const phone = '+919876500001';
    expect((await call('POST', '/auth/sign-up', { phone, displayName: 'Meera' })).status).toBe(200);
    expect((await call('POST', '/auth/request-code', { identifier: phone })).json).toEqual({ sent: true });
    const handset = (await call('GET', `/dev/handset?identifier=${encodeURIComponent(phone)}`)).json;
    const code = handset[0].body.match(/\d{6}/)[0];                                         // the "handset" shows the code
    expect((await call('POST', '/auth/verify', { identifier: phone, code: '000000' })).status).toBe(400);
    const v = (await call('POST', '/auth/verify', { identifier: phone, code })).json;
    expect(v.secondStepRequired).toBe(false);
    const t = v.token;
    expect((await call('GET', '/me', undefined, t)).json).toMatchObject({ displayName: 'Meera', roles: ['customer'] });
    expect((await call('GET', '/plans', undefined, t)).json).toEqual([{ name: 'monthly', price: { minor: 300000, currency: 'INR' } }]);

    const addr = (await call('POST', '/addresses', { label: 'Office', text: 'North tower, floor 3', area: 'north', handover: 'Leave at reception' }, t)).json;
    const cooksList = (await call('GET', `/cooks/suggest?addressId=${addr.addressId}`, undefined, t)).json;
    expect(cooksList.map((c: any) => c.cookId)).toEqual([cookId]);
    expect(JSON.stringify(cooksList)).not.toMatch(/8800000002|gate 2/);                    // no phone or pickup details for customers

    const sub = (await call('POST', '/subscriptions', { cookId, plan: 'monthly', startDate: '2026-03-02', addressId: addr.addressId, key: 'sub-1' }, t)).json;
    expect(sub.status).toBe('awaiting_advance');
    expect((await call('POST', '/subscriptions', { cookId, plan: 'monthly', startDate: '2026-03-02', addressId: addr.addressId, key: 'sub-1' }, t)).json.status).toBe('repeat');
    const pay = (await call('POST', `/subscriptions/${sub.subscriptionId}/pay`, { key: 'pay-1' }, t)).json;
    expect(pay.amount).toBe(300000);
    expect((await call('POST', `/dev/payments/${pay.paymentRef}/confirm`)).status).toBe(200);   // the fake provider calls back
    await m7consume(w.m7);

    const list = (await call('GET', '/subscriptions', undefined, t)).json;
    expect(list).toHaveLength(1);
    const view = (await call('GET', `/subscriptions/${sub.subscriptionId}`, undefined, t)).json;
    expect(view).toBeTruthy();
    expect((await call('GET', '/balance', undefined, t)).json.balance).toBe(300000);
    expect((await call('GET', `/receipts/${pay.paymentRef}`, undefined, t)).json.number).toBe('R-000001');
    const skip = (await call('POST', `/subscriptions/${sub.subscriptionId}/skip`, { days: ['2026-03-05'], key: 'skip-1' }, t)).json;
    expect(skip.days[0].outcome).toBe('accepted');
    expect((await call('GET', '/notices', undefined, t)).json.map((n: any) => n.type)).toContain('advance_confirmed');

    // another customer cannot see it
    const other = await makeAccount(w.ctx, ['customer']);
    const ot = await signInAs(other);
    expect((await call('GET', `/subscriptions/${sub.subscriptionId}`, undefined, ot)).status).toBe(403);
    expect((await call('POST', `/subscriptions/${sub.subscriptionId}/pay`, { key: 'x' }, ot)).status).toBe(403);
  });
});

describe('cook screens over HTTP (needs the customer above to have subscribed)', () => {
  it('shows her own data, takes her changes, and keeps other roles out', async () => {
    const t = await signInAs(cookId);
    const o = (await call('GET', '/cook/overview', undefined, t)).json;
    expect(o).toMatchObject({ name: 'Asha', status: 'active', deliveryAreas: ['north'], diets: ['vegetarian'], price: { minor: 12000 }, menus: [] });
    expect(o.capacityByWeekday).toEqual([40, 40, 40, 40, 40, 40, 40]);
    expect(o.terms.length).toBeGreaterThan(5);

    expect((await call('PUT', '/cook/profile', { pickupDetails: 'Side gate, call on arrival' }, t)).status).toBe(200);
    expect((await call('PUT', '/cook/diets', { diets: ['vegetarian', 'jain'] }, t)).status).toBe(200);
    expect((await call('PUT', '/cook/diets', { diets: ['nonsense'] }, t)).json.error).toBe('unknown_term');
    expect((await call('PUT', '/cook/capacity', { value: 25, effectiveFrom: '2026-04-06', weekdays: [0, 1, 2, 3, 4] }, t)).status).toBe(200);
    expect((await call('PUT', '/cook/price', { minor: 13000, currency: 'INR', effectiveFrom: '2026-04-06' }, t)).status).toBe(200);
    const week = '2026-03-09';
    const entries = [{ day: '2026-03-09', name: 'Dal and rice', allergens: [], dietTags: ['vegetarian'] }, { day: '2026-03-10', name: 'Paneer curry', allergens: ['milk'], dietTags: ['vegetarian'] }];
    expect((await call('PUT', '/cook/menu', { weekStart: week, entries }, t)).json).toMatchObject({ version: 1 });
    expect((await call('GET', '/cook/overview', undefined, t)).json.menus[0]).toMatchObject({ weekStart: week, version: 1 });
    expect((await call('POST', '/cook/unavailable', { from: '2026-03-20', to: '2026-03-20', reason: 'festival' }, t)).status).toBe(200);

    await m4consume(w.m4);
    const day = (await call('GET', '/cook/day?day=2026-03-03', undefined, t)).json;
    expect(day.count).toBe(1);
    expect(JSON.stringify(day)).not.toMatch(/phone|Tower|North tower/);                   // diets only, never the customer's details
    const ready = (await call('POST', '/cook/ready', { mealRef: day.meals[0].mealDayId }, t)).json;
    expect(ready.repeat).toBe(false);
    expect((await call('POST', '/cook/ready', { mealRef: day.meals[0].mealDayId }, t)).json.repeat).toBe(true);

    // a customer cannot use the cook routes
    const cust = await signInAs(await makeAccount(w.ctx, ['customer']));
    expect((await call('GET', '/cook/overview', undefined, cust)).status).toBe(403);
    expect((await call('PUT', '/cook/price', { minor: 1, currency: 'INR', effectiveFrom: '2026-05-01' }, cust)).json.error).toBe('no_such_cook');
  });
});

describe('operations screens over HTTP', () => {
  it('shows the day, cooks and deliveries, assigns a rider, and keeps other roles out', async () => {
    const t = await signInAs(opsId);
    const phone = (await w.ctx.db.query(`select phone from m1.account where id=$1`, [opsId])).rows[0].phone;
    expect((await call('GET', '/ops/daily', undefined, t)).status).toBe(403);                // staff: second step first
    await call('POST', '/auth/second-step/request', {}, t);
    const code = (await call('GET', `/dev/handset?identifier=${encodeURIComponent(phone)}`)).json[0].body.match(/\d{6}/)[0];
    expect((await call('POST', '/auth/second-step/complete', { code }, t)).status).toBe(200);

    const daily = (await call('GET', '/ops/daily?day=2026-03-03', undefined, t)).json;
    expect(daily).toMatchObject({ day: '2026-03-03', capacity: { expected: 1 } });
    expect(typeof daily.openAlerts).toBe('number');
    expect((await call('GET', '/ops/alerts', undefined, t)).status).toBe(200);
    expect((await call('GET', '/ops/cases', undefined, t)).json).toEqual([]);

    const list = (await call('GET', '/ops/cooks', undefined, t)).json;
    expect(list.find((c: any) => c.cookId === cookId)).toMatchObject({ name: 'Asha', status: 'active', deliveryAreas: ['north'], checked: true });
    expect((await call('PUT', `/ops/cooks/${cookId}/areas`, { areas: ['north', 'south'] }, t)).status).toBe(200);
    expect((await call('POST', `/ops/cooks/${cookId}/status`, { status: 'suspended' }, t)).json.error).toBe('reason_required');

    const rider = (await call('POST', '/ops/riders', { phone: '+918800000099', displayName: 'Ravi' }, t)).json.riderId;
    expect((await call('POST', `/ops/riders/${rider}/status`, { status: 'active', reason: 'ok' }, t)).json.error).toBe('check_required');
    await call('POST', `/ops/riders/${rider}/check`, { kind: 'call' }, t);
    expect((await call('POST', `/ops/riders/${rider}/status`, { status: 'active', reason: 'checked' }, t)).status).toBe(200);
    expect((await call('GET', '/ops/riders', undefined, t)).json[0]).toMatchObject({ name: 'Ravi', status: 'active', checked: true });

    await m5consume(w.m5);
    const d = (await call('GET', '/ops/deliveries?day=2026-03-03', undefined, t)).json;
    expect(d.tasks).toHaveLength(1);
    expect(d.groups[0].taskIds).toHaveLength(1);
    expect((await call('POST', '/ops/deliveries/assign', { taskIds: d.groups[0].taskIds, riderId: rider }, t)).json).toEqual({ assigned: 1 });
    expect((await call('GET', '/ops/deliveries?day=2026-03-03', undefined, t)).json.tasks[0]).toMatchObject({ outcome: 'assigned', riderId: rider });

    const cust = await signInAs(await makeAccount(w.ctx, ['customer']));
    for (const path of ['/ops/daily', '/ops/alerts', '/ops/cooks', '/ops/riders', '/ops/deliveries']) expect((await call('GET', path, undefined, cust)).status).toBe(403);
  });
});

describe('finance and parameters over HTTP', () => {
  it('lets finance read the month and ledger and staff read parameters, and keeps others out', async () => {
    const fin = await makeAccount(w.ctx, ['finance']);
    const t = await signInAs(fin);
    const phone = (await w.ctx.db.query(`select phone from m1.account where id=$1`, [fin])).rows[0].phone;
    await call('POST', '/auth/second-step/request', {}, t);
    const code = (await call('GET', `/dev/handset?identifier=${encodeURIComponent(phone)}`)).json[0].body.match(/\d{6}/)[0];
    await call('POST', '/auth/second-step/complete', { code }, t);

    const month = (await call('GET', '/finance/month/2026-03', undefined, t)).json;
    expect(month).toMatchObject({ month: '2026-03', closed: null });
    expect(month.totals.advances).toBe(300000);
    expect(Array.isArray(month.differences)).toBe(true);
    expect((await call('GET', '/finance/ledger?month=2026-03', undefined, t)).json.length).toBeGreaterThan(0);
    expect((await call('POST', '/finance/month/2026-03/close', {}, t)).status).toBe(403);   // only the lead or an administrator closes

    const params = (await call('GET', '/parameters', undefined, t)).json;
    expect(params.find((p: any) => p.name === 'platform.time_zone')).toMatchObject({ current: { value: 'Asia/Kolkata' } });
    expect((await call('POST', '/parameters/platform.time_zone', { value: 'UTC', effectiveFrom: '2030-01-01' }, t)).status).toBe(403);

    const cust = await signInAs(await makeAccount(w.ctx, ['customer']));
    for (const path of ['/finance/month/2026-03', '/finance/ledger', '/parameters']) expect((await call('GET', path, undefined, cust)).status).toBe(403);
  });
});

describe('rider screens over HTTP', () => {
  it('shows only her own tasks for today and takes each action once', async () => {
    const o1 = await staff(opsId);
    const riderId = (await call('POST', '/ops/riders', { phone: '+918800000077', displayName: 'Rita' }, o1)).json.riderId;
    await call('POST', `/ops/riders/${riderId}/check`, { kind: 'call' }, o1);
    expect((await call('POST', `/ops/riders/${riderId}/status`, { status: 'active', reason: 'ok' }, o1)).status).toBe(200);
    await w.ctx.db.query(`update m1.account set status='active' where id=$1`, [riderId]);
    w.clock.set('2026-03-03T06:00:00.000Z');                                                  // the customer's first meal day
    const o = await staff(opsId), t = await signInAs(riderId);
    const first = await call('GET', '/rider/tasks', undefined, t);
    expect(first.json.tasks).toEqual([]);                                                       // nothing assigned: nothing shown
    const taskId = (await call('GET', '/ops/deliveries?day=2026-03-03', undefined, o)).json.tasks[0].taskId;
    await call('POST', '/ops/deliveries/assign', { taskIds: [taskId], riderId }, o);
    const list = (await call('GET', '/rider/tasks', undefined, t)).json;
    expect(list.day).toBe('2026-03-03');
    expect(list.tasks).toHaveLength(1);
    expect(JSON.stringify(list)).not.toMatch(/allerg|phone|balance/i);                        // no diets, no phone numbers, no money
    const act = { actionKey: 'a1', phoneTime: new Date().toISOString(), clockDiffSeconds: 0 };
    expect((await call('POST', `/rider/tasks/${taskId}/pickup`, act, t)).json).toMatchObject({ status: 'received', repeat: false });
    expect((await call('POST', `/rider/tasks/${taskId}/pickup`, act, t)).json.repeat).toBe(true);      // same key twice: one pickup
    expect((await call('POST', `/rider/tasks/${taskId}/deliver`, { ...act, actionKey: 'a2', kind: 'at_reception' }, t)).json.error).toBe('photo_required');
    expect((await call('POST', `/rider/tasks/${taskId}/deliver`, { ...act, actionKey: 'a3', kind: 'delivered' }, t)).json).toMatchObject({ status: 'received', repeat: false });
    expect((await call('GET', '/ops/deliveries?day=2026-03-03', undefined, o)).json.tasks[0]).toMatchObject({ outcome: 'delivered', riderId });
    // another rider or a customer sees nothing of hers
    expect((await call('GET', '/rider/tasks', undefined, await signInAs(await makeAccount(w.ctx, ['customer'])))).status).toBe(403);
    expect((await call('POST', `/rider/tasks/${taskId}/pickup`, { ...act, actionKey: 'b1' }, await signInAs(await makeAccount(w.ctx, ['customer'])))).status).toBe(403);
  });
});
async function staff(id: string) {
  const t = await signInAs(id);
  const phone = (await w.ctx.db.query(`select phone from m1.account where id=$1`, [id])).rows[0].phone;
  await call('POST', '/auth/second-step/request', {}, t);
  const code = (await call('GET', `/dev/handset?identifier=${encodeURIComponent(phone)}`)).json[0].body.match(/\d{6}/)[0];
  await call('POST', '/auth/second-step/complete', { code }, t);
  return t;
}

describe('customer diet and photo uploads over HTTP', () => {
  const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
  it('keeps her diet, stores only her own small images, and shows them to staff only', async () => {
    const t = await signInAs(await makeAccount(w.ctx, ['customer']));
    expect((await call('PUT', '/diet', { allergies: ['peanut'], preferences: ['vegetarian'], note: 'no onion' }, t)).json.changed).toBe(true);
    expect((await call('GET', '/diet', undefined, t)).json).toMatchObject({ allergies: ['peanut'], preferences: ['vegetarian'], note: 'no onion' });
    expect((await call('PUT', '/diet', { allergies: ['vegetarian'], preferences: [] }, t)).json.error).toBe('unknown_term');

    const up = (await call('POST', '/uploads', { contentType: 'image/png', data: PNG }, t)).json;
    expect(up.ref).toMatch(/^file:/);
    expect((await call('GET', `/files/${up.ref}`, undefined, t)).json).toMatchObject({ contentType: 'image/png', data: PNG });
    expect((await call('POST', '/uploads', { contentType: 'application/pdf', data: PNG }, t)).json.error).toBe('file_type_not_allowed');
    expect((await call('POST', '/uploads', { contentType: 'image/png', data: Buffer.alloc(3 * 1024 * 1024).toString('base64') }, t)).json.error).toBe('file_too_large');

    const other = await signInAs(await makeAccount(w.ctx, ['customer']));
    expect((await call('GET', `/files/${up.ref}`, undefined, other)).status).toBe(403);
    expect((await call('POST', '/subscriptions/00000000-0000-0000-0000-000000000000/report', { day: '2026-03-03', types: ['late'], photoRefs: [up.ref] }, other)).status).toBe(403); // not her file
    expect((await call('GET', `/files/${up.ref}`, undefined, await staff(opsId))).json.contentType).toBe('image/png');
  });
});

async function signInAs(accountId: string) {
  const a = (await w.ctx.db.query(`select phone from m1.account where id=$1`, [accountId])).rows[0];
  await call('POST', '/auth/request-code', { identifier: a.phone });
  const code = (await call('GET', `/dev/handset?identifier=${encodeURIComponent(a.phone)}`)).json[0].body.match(/\d{6}/)[0];
  return (await call('POST', '/auth/verify', { identifier: a.phone, code })).json.token as string;
}
