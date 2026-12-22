import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { businessDay } from '../src/platform/time.js';
import { createHttpServer } from '../src/http/server.js';
import { consume as m7consume } from '../src/m7/meals.js';
import * as cooks from '../src/m3/cooks.js';
import * as schedule from '../src/m3/schedule.js';
import { closeDb, freshWorld, makeAccount, setM2TestValues, setM3TestValues, setM5TestValues, setM6TestValues, setM7TestValues, setM8TestValues, setSignInTestValues, type World } from './helpers.js';

let w: World, server: Server, base: string;
let cookId: string;
const call = async (method: string, path: string, body?: unknown, token?: string) => {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: (await r.json()) as any };
};

beforeAll(async () => {
  w = await freshWorld({ realM4: true });
  for (const f of [setSignInTestValues, setM8TestValues, setM3TestValues, setM2TestValues, setM5TestValues, setM6TestValues, setM7TestValues]) await f(w.ctx);
  const ops = await makeAccount(w.ctx, ['operations']);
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

async function signInAs(accountId: string) {
  const a = (await w.ctx.db.query(`select phone from m1.account where id=$1`, [accountId])).rows[0];
  await call('POST', '/auth/request-code', { identifier: a.phone });
  const code = (await call('GET', `/dev/handset?identifier=${encodeURIComponent(a.phone)}`)).json[0].body.match(/\d{6}/)[0];
  return (await call('POST', '/auth/verify', { identifier: a.phone, code })).json.token as string;
}
