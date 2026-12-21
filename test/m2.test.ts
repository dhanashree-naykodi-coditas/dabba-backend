import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import * as cooks from '../src/m3/cooks.js';
import * as schedule from '../src/m3/schedule.js';
import * as menu from '../src/m3/menu.js';
import { signin } from '../src/m1/index.js';
import * as m2 from '../src/m2/index.js';
import { LocalM4, type M4Port } from '../src/m2/support.js';
import { closeDb, freshWorld, lastCode, makeAccount, rejects, setM2TestValues, setM3TestValues, setM8TestValues, setSignInTestValues, setTestValue, type World } from './helpers.js';

let w: World;
let ops: string, cook: string, cook2: string, cust: string, addr: string;
const M4 = { module: 'M4' }, M5 = { module: 'M5' }, M6 = { module: 'M6' }, M7 = { module: 'M7' };
// Test clock: Monday 2026-03-02 11:30 Asia/Kolkata. The cutoff for a day is 18:00 the day before (= 12:30Z).
const T0 = '2026-03-02T06:00:00Z';
const MON = '2026-03-02', TUE = '2026-03-03', WED = '2026-03-04', THU = '2026-03-05', FRI = '2026-03-06', SUN = '2026-03-08', NMON = '2026-03-09', NTUE = '2026-03-10';
const cutoffOf = (day: string) => { const d = new Date(`${day}T12:30:00Z`); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString(); };
const at = (iso: string) => w.clock.set(new Date(iso));
let k = 0; const key = () => `key-${++k}`;

class FakeM4 implements M4Port {
  noRoomOn: string | null = null;
  held = new Set<string>(); released: string[] = []; confirmed: string[] = []; reserveCalls = 0;
  async suggest(a: Parameters<M4Port['suggest']>[0]) { return new LocalM4(w.m3).suggest(a); }
  async reserveRoom(a: Parameters<M4Port['reserveRoom']>[0]) {
    this.reserveCalls++;
    if (this.noRoomOn && a.days.includes(this.noRoomOn)) return { ok: false as const, day: this.noRoomOn };
    this.held.add(a.key); return { ok: true as const };
  }
  async releaseRoom(key: string) { this.held.delete(key); this.released.push(key); }
  async confirmRoom(a: Parameters<M4Port['confirmRoom']>[0]) { this.held.delete(a.key); this.confirmed.push(a.key); }
}
let fake: FakeM4;

async function setup(o: { m4?: boolean; m2values?: Record<string, unknown> } = {}) {
  fake = new FakeM4();
  w = await freshWorld(o.m4 ? { m4: fake } : {});
  await setSignInTestValues(w.ctx); await setM8TestValues(w.ctx); await setM3TestValues(w.ctx); await setM2TestValues(w.ctx, o.m2values);
  ops = await makeAccount(w.ctx, ['operations']);
  cook = await makeCook('Asha'); cook2 = await makeCook('Bina');
  cust = await makeAccount(w.ctx, ['customer']);
  addr = (await m2.addAddress(w.m2, cust, { label: 'Home', text: '1 Test Road', area: 'north' })).addressId;
}
beforeEach(async () => { await setup(); });
afterAll(closeDb);

async function makeCook(name: string) {
  const { cookId } = await cooks.inviteCook(w.m3, ops, { phone: `+9188${Math.floor(Math.random() * 1e8)}`, displayName: name });
  await w.ctx.db.query(`update m1.account set status='active' where id=$1`, [cookId]);
  await cooks.recordCookCheck(w.m3, ops, cookId, 'call');
  await cooks.recordRegistration(w.m3, ops, cookId, 'FSSAI-TEST-1');
  await cooks.setCookStatus(w.m3, ops, cookId, 'active', 'onboarded');
  await cooks.assignDeliveryAreas(w.m3, ops, cookId, ['north', 'south']);
  await cooks.declareDiets(w.m3, cookId, cookId, ['vegetarian', 'jain', 'peanut']); // 'peanut' = serves a peanut allergy
  return cookId;
}
const created = async (customer = cust, cookId = cook, k_ = key(), address = addr): Promise<any> =>
  m2.createSubscription(w.m2, customer, { cookId, plan: 'monthly', startDate: MON, addressId: address, key: k_ });
/** A started subscription: created, then M7 confirms the advance. */
async function subscribe(customer = cust, cookId = cook, address = addr) {
  const r = await created(customer, cookId, key(), address);
  await m2.advanceConfirmed(w.m2, M7, { subscriptionId: r.subscriptionId, paymentRef: `PAY-${r.subscriptionId}` });
  return r.subscriptionId as string;
}
const events = async (type: string) => (await w.ctx.db.query(`select key, payload from platform.outbox where type=$1 order by key`, [type])).rows;
const states = async (sub: string) => Object.fromEntries((await w.ctx.db.query(`select day::text, state from m2.meal_day where subscription_id=$1 order by day`, [sub])).rows.map((r) => [r.day, r.state]));
const list = async (day: string) => m2.getMealList(w.m2, M4, day);
const notices = async (type: string) => (await w.ctx.db.query(`select 1 from m8.notice_request where type=$1`, [type])).rows.length;
const newCustomer = async () => {
  const c = await makeAccount(w.ctx, ['customer']);
  const a = (await m2.addAddress(w.m2, c, { label: 'Home', text: 'x', area: 'north' })).addressId;
  return { c, a };
};

describe('subscribe and start (T-M2-002, 003, 021; TC-M2-01, 32, 34)', () => {
  it('TC-M2-01 / TC-M2-32: no meal days until M7 confirms; a start after the cutoff moves to the next open day', async () => {
    const r = await created();
    expect(r).toMatchObject({ status: 'awaiting_advance', periodStart: TUE, startMoved: true, periodEnd: '2026-04-02' });
    expect((await w.ctx.db.query(`select 1 from m2.meal_day`)).rows).toHaveLength(0);
    expect((await m2.getSubscriptionView(w.m2, cust, r.subscriptionId)).state).toBe('awaiting_advance');
    const c = await m2.advanceConfirmed(w.m2, M7, { subscriptionId: r.subscriptionId, paymentRef: 'PAY-1' });
    expect(c).toEqual({ repeat: false, mealDays: 23 }); // Tue 3 Mar to Thu 2 Apr, Monday to Friday
    const s = await states(r.subscriptionId);
    expect(Object.keys(s)[0]).toBe(TUE); expect(s['2026-03-07']).toBeUndefined(); expect(Object.values(s).every((x) => x === 'scheduled')).toBe(true);
    expect(await m2.advanceConfirmed(w.m2, M7, { subscriptionId: r.subscriptionId, paymentRef: 'PAY-1' })).toEqual({ repeat: true });
    expect((await m2.getSubscriptionView(w.m2, cust, r.subscriptionId)).state).toBe('active');
  });
  it('a start date whose cutoff is open is kept (TC-M2-32)', async () => {
    const r = await m2.createSubscription(w.m2, cust, { cookId: cook, plan: 'monthly', startDate: WED, addressId: addr, key: key() }) as any;
    expect(r).toMatchObject({ periodStart: WED, startMoved: false });
  });
  it('TC-M2-11: only M7 confirms an advance', async () => {
    const r = await created();
    await rejects(m2.advanceConfirmed(w.m2, M6, { subscriptionId: r.subscriptionId, paymentRef: 'x' }), 'caller_not_allowed');
    await rejects(m2.applyApprovedException(w.m2, M7, r.subscriptionId, WED, 'x'), 'caller_not_allowed');
  });
  it('the plan must exist, the cook must be one M4 suggests and the address must be the customer\'s own', async () => {
    await rejects(m2.createSubscription(w.m2, cust, { cookId: cook, plan: 'gold', startDate: MON, addressId: addr, key: key() }), 'unknown_plan');
    await rejects(m2.createSubscription(w.m2, cust, { cookId: await makeAccount(w.ctx, ['cook']), plan: 'monthly', startDate: MON, addressId: addr, key: key() }), 'cook_not_suggested');
    await rejects(m2.createSubscription(w.m2, (await newCustomer()).c, { cookId: cook, plan: 'monthly', startDate: MON, addressId: addr, key: key() }), 'not_authorised');
  });
  it('TC-M2-34: room is held, refused with the day when missing, released on cancel and on timeout; the same key changes nothing', async () => {
    await setup({ m4: true });
    fake.noRoomOn = THU;
    expect(await created()).toMatchObject({ status: 'no_room', day: THU });
    expect((await w.ctx.db.query(`select 1 from m2.subscription`)).rows).toHaveLength(0);
    fake.noRoomOn = null;
    const k1 = key();
    const r = await created(cust, cook, k1);
    expect(fake.held.size).toBe(1);
    expect((await created(cust, cook, k1)).status).toBe('repeat');
    expect(fake.reserveCalls).toBe(2); // the refused try and the first real one; the repeat asked nobody
    await m2.cancelAwaiting(w.m2, cust, r.subscriptionId);
    expect(fake.held.size).toBe(0); expect(fake.released).toHaveLength(1);
    expect((await m2.getSubscriptionView(w.m2, cust, r.subscriptionId)).state).toBe('cancelled');
    const r2 = await created(); at('2026-03-02T06:31:00Z'); // a hold that runs out
    expect(await m2.releaseExpiredHolds(w.m2)).toBe(1);
    await rejects(m2.advanceConfirmed(w.m2, M7, { subscriptionId: r2.subscriptionId, paymentRef: 'late' }), 'period_not_awaiting');
    at(T0);
    const r3 = await created(); await m2.advanceConfirmed(w.m2, M7, { subscriptionId: r3.subscriptionId, paymentRef: 'ok' }); // paid: the hold becomes the allocation
    expect(fake.confirmed).toHaveLength(1);
  });
});

describe('skip, pause, redirect (T-M2-004 to 006, 009, 016, 022; TC-M2-02 to 09, 15, 16, 20, 22, 25, 26, 35)', () => {
  it('TC-M2-02 / 03 / 04 / 05 / 35 / 20: before the cutoff accepted once, at the cutoff not accepted, records kept', async () => {
    const sub = await subscribe();
    at(new Date(new Date(cutoffOf(WED)).getTime() - 60000).toISOString());
    const k1 = key();
    const r = await m2.submitSkip(w.m2, cust, sub, { days: [WED], key: k1 });
    expect(r).toMatchObject({ repeat: false, outcome: 'accepted', days: [{ day: WED, outcome: 'accepted', cutoff: cutoffOf(WED) }] });
    expect((await list(WED)).map((x) => x.subscriptionId)).not.toContain(sub);
    expect(await events('MealDayChanged')).toHaveLength(1);
    expect(await m2.submitSkip(w.m2, cust, sub, { days: [WED], key: k1 })).toMatchObject({ repeat: true, outcome: 'accepted' });
    expect(await events('MealDayChanged')).toHaveLength(1);
    at(cutoffOf(THU)); // exactly the cutoff instant
    expect(await m2.submitSkip(w.m2, cust, sub, { days: [THU], key: key() })).toMatchObject({ outcome: 'not_accepted_cutoff' });
    expect((await list(THU)).map((x) => x.subscriptionId)).toContain(sub);
    expect(await notices('request_outcome')).toBe(2);
    const rec = (await w.ctx.db.query(`select days from m2.request where subscription_id=$1 order by received_at`, [sub])).rows;
    expect(rec).toHaveLength(2); expect(rec[0].days[0].cutoff).toBe(cutoffOf(WED));
    await expect(w.ctx.db.query(`update m2.request set outcome='accepted'`)).rejects.toThrow();
    await expect(w.ctx.db.query(`delete from m2.request`)).rejects.toThrow();
  });
  it('TC-M2-06 / 07 / 25: a pause is judged per day; it ends, extends and is limited', async () => {
    const sub = await subscribe(); at('2026-03-03T13:00:00Z'); // Wednesday's cutoff has passed, Thursday's has not
    const r = await m2.submitPause(w.m2, cust, sub, { from: WED, to: SUN, key: key() });
    expect(r.outcome).toBe('partial');
    expect(r.days.map((d) => d.outcome)).toEqual(['not_accepted_cutoff', 'accepted', 'accepted', 'refused_no_meal_day', 'refused_no_meal_day']);
    let s = await states(sub);
    expect([s[WED], s[THU], s[FRI], s[NMON]]).toEqual(['scheduled', 'paused', 'paused', 'scheduled']); // resumes after the end day
    expect((await list(WED)).map((x) => x.subscriptionId)).toContain(sub);
    expect((await list(THU)).map((x) => x.subscriptionId)).not.toContain(sub);
    const pause = (await w.ctx.db.query(`select id from m2.pause where subscription_id=$1`, [sub])).rows[0].id;
    await m2.changePause(w.m2, cust, sub, pause, { newTo: NTUE, key: key() });
    s = await states(sub); expect([s[NMON], s[NTUE]]).toEqual(['paused', 'paused']);
    await m2.changePause(w.m2, cust, sub, pause, { newTo: THU, key: key() }); // end early
    s = await states(sub); expect([s[THU], s[FRI], s[NMON], s[NTUE]]).toEqual(['paused', 'scheduled', 'scheduled', 'scheduled']);
    await rejects(m2.submitPause(w.m2, cust, sub, { from: FRI, to: '2026-03-13', key: key() }), 'pause_too_long');
    expect((await events('MealDayChanged')).length).toBeGreaterThan(4); // each change reaches M7 once
  });
  it('TC-M2-08 / 09 / 26: redirect one day or a range; conflicts; outside the cook area is accepted with an alert', async () => {
    const sub = await subscribe(); at('2026-03-03T13:00:00Z');
    const home2 = (await m2.addAddress(w.m2, cust, { label: 'Office', text: '9 Work Lane', area: 'south' })).addressId;
    const far = (await m2.addAddress(w.m2, cust, { label: 'Away', text: '5 Far Road', area: 'east' })).addressId;
    const r = await m2.submitRedirect(w.m2, cust, sub, { days: [WED, THU, FRI], addressId: home2, key: key() });
    expect(r.days.map((d) => d.outcome)).toEqual(['not_accepted_cutoff', 'accepted', 'accepted']);
    const addrOn = async (d: string) => (await list(d)).find((x) => x.subscriptionId === sub)!.address!.text;
    expect(await addrOn(THU)).toBe('9 Work Lane'); expect(await addrOn(NMON)).toBe('1 Test Road'); expect(await addrOn(WED)).toBe('1 Test Road');
    expect(await events('RedirectOutsideArea')).toHaveLength(0);
    await m2.submitRedirect(w.m2, cust, sub, { days: [NMON], addressId: far, key: key() });
    expect(await events('RedirectOutsideArea')).toHaveLength(1);
    expect((await states(sub))[NMON]).toBe('redirected');
    await m2.submitSkip(w.m2, cust, sub, { days: [NTUE], key: key() }); // conflicts
    expect((await m2.submitRedirect(w.m2, cust, sub, { days: [NTUE], addressId: home2, key: key() })).days[0].outcome).toBe('refused_conflict');
    expect((await m2.submitSkip(w.m2, cust, sub, { days: [NTUE], key: key() })).days[0].outcome).toBe('no_change');
    await m2.submitPause(w.m2, cust, sub, { from: '2026-03-11', to: '2026-03-11', key: key() });
    expect((await m2.submitSkip(w.m2, cust, sub, { days: ['2026-03-11'], key: key() })).days[0].outcome).toBe('no_change');
    const strangerAddr = (await newCustomer()).a;
    await rejects(m2.submitRedirect(w.m2, cust, sub, { days: [NMON], addressId: strangerAddr, key: key() }), 'not_authorised');
  });
  it('TC-M2-22: the same cutoff for skip, pause and redirect and for every cook', async () => {
    const second = await newCustomer();
    for (const [customer, cookId, address] of [[cust, cook, addr], [second.c, cook2, second.a]] as const) {
      at(T0); const sub = await subscribe(customer, cookId, address);
      const alt = (await m2.addAddress(w.m2, customer, { label: 'Alt', text: 'Alt', area: 'north' })).addressId;
      const before = (iso: string) => new Date(new Date(iso).getTime() - 1000).toISOString();
      at(before(cutoffOf(WED))); expect((await m2.submitSkip(w.m2, customer, sub, { days: [WED], key: key() })).outcome).toBe('accepted');
      at(before(cutoffOf(THU))); expect((await m2.submitPause(w.m2, customer, sub, { from: THU, to: THU, key: key() })).outcome).toBe('accepted');
      at(before(cutoffOf(FRI))); expect((await m2.submitRedirect(w.m2, customer, sub, { days: [FRI], addressId: alt, key: key() })).outcome).toBe('accepted');
      at(cutoffOf(NMON)); expect((await m2.submitSkip(w.m2, customer, sub, { days: [NMON], key: key() })).outcome).toBe('not_accepted_cutoff');
      at(cutoffOf(NTUE)); expect((await m2.submitPause(w.m2, customer, sub, { from: NTUE, to: NTUE, key: key() })).outcome).toBe('not_accepted_cutoff');
      at(cutoffOf('2026-03-11')); expect((await m2.submitRedirect(w.m2, customer, sub, { days: ['2026-03-11'], addressId: alt, key: key() })).outcome).toBe('not_accepted_cutoff');
    }
  });
  it('TC-M2-15: the cutoff in force when the request is received is used', async () => {
    const sub = await subscribe();
    await setTestValue(w.ctx, 'm2.cutoff', { time: '12:00', days_before: 2 }, new Date('2026-03-03T00:00:00Z')); // from Tuesday: two days before, at noon
    at('2026-03-02T20:00:00Z'); expect((await m2.submitSkip(w.m2, cust, sub, { days: [THU], key: key() })).outcome).toBe('accepted'); // old rule: Wednesday 18:00
    at('2026-03-03T07:00:00Z'); // new rule for Friday: Wednesday 12:00, still open; for Thursday: Tuesday 12:00 (06:30Z), already past
    expect((await m2.submitSkip(w.m2, cust, sub, { days: [FRI], key: key() })).outcome).toBe('accepted');
    expect((await m2.submitSkip(w.m2, cust, sub, { days: [NMON], key: key() })).outcome).toBe('accepted');
    expect((await m2.submitPause(w.m2, cust, sub, { from: WED, to: WED, key: key() })).outcome).toBe('not_accepted_cutoff'); // Monday 12:00 IST had passed
  });
  it('TC-M2-16: with the cutoff not set, nothing is decided and operations is alerted', async () => {
    await setup({ m2values: { 'm2.cutoff': undefined } });
    await rejects(created(), 'cannot_process_now'); // no default is used to start either
    const t = new Date(T0);
    const s = (await w.ctx.db.query(`insert into m2.subscription(payer_id,state,request_key,created_at,default_address_id) values ($1,'active','d',$2,$3) returning id`, [cust, t, addr])).rows[0].id;
    const p = (await w.ctx.db.query(`insert into m2.plan_period(subscription_id,cook_id,period_start,period_end,state,created_at) values ($1,$2,'2026-03-03','2026-04-02','paid',$3) returning id`, [s, cook, t])).rows[0].id;
    await w.ctx.db.query(`insert into m2.meal_day(subscription_id,period_id,day,cook_id,state,updated_at) values ($1,$2,$3,$4,'scheduled',$5)`, [s, p, WED, cook, t]);
    await rejects(m2.submitSkip(w.m2, cust, s, { days: [WED], key: key() }), 'cannot_process_now');
    expect((await w.ctx.db.query(`select 1 from m2.request`)).rows).toHaveLength(0);
    expect((await events('ParameterNotSetAlert')).length).toBeGreaterThan(0);
    expect((await states(s))[WED]).toBe('scheduled');
  });
});

describe('operations entry (T-M2-016; TC-M2-30)', () => {
  it('the message time counts, the message is recorded, only operations may enter it', async () => {
    const sub = await subscribe(); at('2026-03-03T13:00:00Z'); // Wednesday's cutoff passed at 12:30Z
    expect((await m2.submitSkip(w.m2, ops, sub, { days: [THU], key: key(), message: { at: new Date('2026-03-03T12:00:00Z'), ref: 'call-1' } })).outcome).toBe('accepted');
    expect((await m2.submitSkip(w.m2, ops, sub, { days: [WED], key: key(), message: { at: new Date('2026-03-03T12:45:00Z'), ref: 'call-2' } })).outcome).toBe('not_accepted_cutoff');
    const rec = (await w.ctx.db.query(`select on_behalf, message_ref, message_at, received_at, entered_by from m2.request order by message_ref`)).rows;
    expect(rec[0]).toMatchObject({ on_behalf: true, message_ref: 'call-1', entered_by: ops });
    expect(new Date(rec[0].message_at).toISOString()).toBe('2026-03-03T12:00:00.000Z');
    expect(new Date(rec[0].received_at).toISOString()).toBe('2026-03-03T13:00:00.000Z');
    await rejects(m2.submitSkip(w.m2, ops, sub, { days: [FRI], key: key() }), 'message_required');
    await rejects(m2.submitSkip(w.m2, ops, sub, { days: [FRI], key: key(), message: { at: new Date('2026-03-04T00:00:00Z'), ref: 'x' } }), 'message_in_future');
    await rejects(m2.submitSkip(w.m2, cust, sub, { days: [FRI], key: key(), message: { at: new Date('2026-03-03T12:00:00Z'), ref: 'x' } }), 'message_only_for_operations');
    await rejects(m2.submitSkip(w.m2, (await newCustomer()).c, sub, { days: [FRI], key: key() }), 'not_authorised');
  });
});

describe('exceptions (T-M2-007; TC-M2-10)', () => {
  it('after the cutoff only M6 can skip a day by exception, once, and the customer is told', async () => {
    const sub = await subscribe(); at('2026-03-04T13:00:00Z');
    expect((await m2.submitSkip(w.m2, cust, sub, { days: [THU], key: key() })).outcome).toBe('not_accepted_cutoff');
    expect(await m2.applyApprovedException(w.m2, M6, sub, THU, 'APR-1')).toEqual({ repeat: false, changed: true });
    expect((await states(sub))[THU]).toBe('skipped_by_exception');
    expect((await list(THU)).map((x) => x.subscriptionId)).not.toContain(sub);
    expect(await m2.applyApprovedException(w.m2, M6, sub, THU, 'APR-1')).toMatchObject({ repeat: true });
    expect((await events('MealDayChanged')).filter((e) => e.payload.state === 'skipped_by_exception')).toHaveLength(1);
    expect(await notices('exception_outcome')).toBe(1);
    at('2026-03-06T10:00:00Z'); await rejects(m2.applyApprovedException(w.m2, M6, sub, WED, 'APR-2'), 'day_already_delivered');
  });
});

describe('meal list, views and profile (T-M2-001, 008, 010; TC-M2-12, 13, 14, 18, 27)', () => {
  it('TC-M2-12 / 13: the meal list carries only what the caller may see', async () => {
    await m2.setDiet(w.m2, cust, { allergies: ['peanut'], preferences: ['jain'], note: 'no onion please' });
    const sub = await subscribe(); at('2026-03-04T13:00:00Z');
    await m2.submitSkip(w.m2, cust, sub, { days: [NMON], key: key() });
    const rows = (await list(THU)).filter((x) => x.subscriptionId === sub);
    expect(rows).toMatchObject([{ cookId: cook, address: { text: '1 Test Road' }, diets: [{ accountId: cust, allergies: ['peanut'], preferences: ['jain'] }] }]);
    expect((await m2.getMealList(w.m2, M5, THU))[0].diets).toBeUndefined();
    expect((await m2.getMealList(w.m2, M5, THU))[0].address).toBeDefined();
    await rejects(m2.getMealList(w.m2, M6, THU), 'caller_not_allowed');
    const rider = await makeAccount(w.ctx, ['rider']);
    w.assigned.add(`${rider}|${cust}|customer.address`);
    const forRider = (await m2.getMealList(w.m2, { account: rider }, THU))[0];
    expect(forRider.address).toBeDefined(); expect(forRider.diets).toBeUndefined();
    expect((await w.ctx.db.query(`select 1 from m1.access_record where kind='refused_access' and actor=$1`, [rider])).rows.length).toBeGreaterThan(0);
    expect((await m2.getMealList(w.m2, { account: ops }, THU))[0].diets).toBeDefined();
    expect((await m2.getMealList(w.m2, M4, NMON)).map((x) => x.subscriptionId)).not.toContain(sub); // skipped
  });
  it('TC-M2-14: allergies are visible to the assigned cook only; the free note stays private', async () => {
    await m2.setDiet(w.m2, cust, { allergies: ['peanut'], preferences: [], note: 'private note' });
    w.assigned.add(`${cook}|${cust}|customer.allergies`); w.assigned.add(`${cook}|${cust}|customer.preferences`);
    expect(await m2.getDiet(w.m2, cook, cust)).toEqual({ allergies: ['peanut'], preferences: [], note: null });
    await rejects(m2.getDiet(w.m2, cook2, cust), 'not_authorised');
    expect((await m2.getDiet(w.m2, ops, cust)).note).toBe('private note');
    expect((await w.ctx.db.query(`select 1 from m1.access_record where kind='personal_data_view' and actor=$1`, [ops])).rows).toHaveLength(1);
    expect((await m2.getDiet(w.m2, cust, cust)).note).toBe('private note');
    await rejects(m2.listAddresses(w.m2, cook, cust), 'not_authorised');
    expect(await m2.listAddresses(w.m2, cust, cust)).toHaveLength(1);
    await rejects(m2.updateAddress(w.m2, (await newCustomer()).c, addr, { text: 'hijack' }), 'not_authorised');
    expect((await w.ctx.db.query(`select 1 from m2.profile_history where customer_id=$1`, [cust])).rows.length).toBeGreaterThan(0);
  });
  it('TC-M2-13 / 18: a customer sees only her own subscription and the cutoff for each day', async () => {
    const sub = await subscribe();
    const other = (await newCustomer()).c;
    await rejects(m2.getSubscriptionView(w.m2, other, sub), 'not_authorised');
    expect(await m2.listMySubscriptions(w.m2, other)).toEqual([]);
    const v = (await m2.listMySubscriptions(w.m2, cust))[0];
    expect(v.upcoming[0]).toMatchObject({ day: TUE, cutoff: cutoffOf(TUE), changeable: true });
    expect(v.upcoming.every((d) => d.cutoff)).toBe(true);
  });
  it('TC-M2-27: a diet change applies from the next open day; an allocated meal goes to operations', async () => {
    await rejects(m2.setDiet(w.m2, cust, { allergies: ['moonrock'], preferences: [] }), 'unknown_term');
    const sub = await subscribe(); at('2026-03-03T13:00:00Z');
    expect(await m2.setDiet(w.m2, cust, { allergies: ['peanut'], preferences: [] })).toMatchObject({ changed: true, effectiveFrom: THU, needsReview: [TUE, WED] });
    expect(await events('DietChangeNeedsReview')).toHaveLength(1);
    expect((await m2.getMealList(w.m2, M4, WED)).find((x) => x.subscriptionId === sub)!.diets![0].allergies).toEqual([]);
    expect((await m2.getMealList(w.m2, M4, THU)).find((x) => x.subscriptionId === sub)!.diets![0].allergies).toEqual(['peanut']);
    expect(await m2.setDiet(w.m2, cust, { allergies: ['peanut'], preferences: [] })).toMatchObject({ changed: false });
  });
  it('M3-FR-17: an allergen change in the menu notifies only the customer whose restriction it touches', async () => {
    const entry = (o: object = {}) => ({ day: WED, name: 'Dal rice', allergens: [] as string[], dietTags: ['vegetarian'], ...o });
    await m2.setDiet(w.m2, cust, { allergies: ['peanut'], preferences: [] });
    const fine = await newCustomer();
    await subscribe(cust); await subscribe(fine.c, cook, fine.a);
    await menu.publishMenu(w.m3, cook, cook, MON, [entry()]);
    const res = await menu.publishMenu(w.m3, cook, cook, MON, [entry({ allergens: ['peanut'] })]);
    expect(res.notified).toEqual([cust]);
  });
});

describe('renewal, cook changes, shared subscription, trial, report, payment problem (T-M2-002, 017 to 020; TC-M2-23, 24, 28, 29, 31, 33)', () => {
  it('TC-M2-24: a period ends without the next advance; with it the next period has meal days', async () => {
    const sub = await subscribe();
    expect(await m2.renewSubscription(w.m2, cust, sub, { plan: 'monthly', key: key() })).toMatchObject({ status: 'awaiting_advance', periodStart: '2026-04-03' });
    await rejects(m2.renewSubscription(w.m2, cust, sub, { plan: 'monthly', key: key() }), 'renewal_pending');
    await m2.advanceConfirmed(w.m2, M7, { subscriptionId: sub, paymentRef: 'PAY-R' });
    expect(Object.keys(await states(sub)).at(-1)! > '2026-04-30').toBe(true);
    const second = await newCustomer();
    const sub2 = await subscribe(second.c, cook, second.a); at('2026-04-06T06:00:00Z');
    expect(await m2.closeFinishedPeriods(w.m2)).toBeGreaterThanOrEqual(1);
    expect((await m2.getSubscriptionView(w.m2, second.c, sub2)).state).toBe('ended');
    expect(Object.keys(await states(sub2)).at(-1)! <= '2026-04-02').toBe(true);
    expect((await m2.getSubscriptionView(w.m2, cust, sub)).state).toBe('active'); // her next period is paid
  });
  it('TC-M2-23: a customer changes cook at the next period; operations moves her only with confirmation when price or menu differ', async () => {
    await schedule.setPrice(w.m3, cook, cook, { minor: 10000, currency: 'INR', effectiveFrom: MON });
    await schedule.setPrice(w.m3, cook2, cook2, { minor: 12000, currency: 'INR', effectiveFrom: MON });
    const sub = await subscribe();
    expect(await m2.renewSubscription(w.m2, cust, sub, { plan: 'monthly', cookId: cook2, key: key() })).toMatchObject({ cookChanged: true });
    await m2.advanceConfirmed(w.m2, M7, { subscriptionId: sub, paymentRef: 'PAY-C' });
    const days = (await w.ctx.db.query(`select cook_id, day::text from m2.meal_day where subscription_id=$1 order by day`, [sub])).rows;
    expect(days.filter((d) => d.day < '2026-04-03').every((d) => d.cook_id === cook)).toBe(true);
    expect(days.filter((d) => d.day >= '2026-04-03').every((d) => d.cook_id === cook2)).toBe(true);
    await rejects(m2.moveCook(w.m2, ops, sub, { cookId: cook2, effectiveFrom: THU, key: key() }), 'confirmation_needed');
    await rejects(m2.moveCook(w.m2, cust, sub, { cookId: cook2, effectiveFrom: THU, customerConfirmed: true, key: key() }), 'not_authorised');
    const k2 = key();
    expect(await m2.moveCook(w.m2, ops, sub, { cookId: cook2, effectiveFrom: THU, customerConfirmed: true, key: k2 })).toMatchObject({ status: 'moved' });
    expect(await m2.moveCook(w.m2, ops, sub, { cookId: cook2, effectiveFrom: THU, customerConfirmed: true, key: k2 })).toEqual({ repeat: true });
    const cookOn = async (d: string) => (await w.ctx.db.query(`select cook_id from m2.meal_day where subscription_id=$1 and day=$2`, [sub, d])).rows[0].cook_id;
    expect(await cookOn(THU)).toBe(cook2); expect(await cookOn(WED)).toBe(cook);
    expect(await events('CookMoved')).toHaveLength(1);
  });
  it('TC-M2-28: only the payer or a member she names may skip; each keeps her own diet', async () => {
    const m = (await newCustomer()).c, n = (await newCustomer()).c, o = (await newCustomer()).c;
    await m2.setDiet(w.m2, cust, { allergies: ['peanut'], preferences: [] }); await m2.setDiet(w.m2, m, { allergies: [], preferences: ['jain'] });
    const sub = await subscribe();
    await m2.addMember(w.m2, cust, sub, m, { mayAct: true }); await m2.addMember(w.m2, cust, sub, n, { mayAct: false });
    await rejects(m2.addMember(w.m2, m, sub, o, { mayAct: true }), 'not_authorised'); // only the payer names members
    expect((await m2.submitSkip(w.m2, m, sub, { days: [WED], key: key() })).outcome).toBe('accepted');
    await rejects(m2.submitSkip(w.m2, n, sub, { days: [THU], key: key() }), 'not_authorised');
    await rejects(m2.submitSkip(w.m2, o, sub, { days: [THU], key: key() }), 'not_authorised');
    expect((await m2.getSubscriptionView(w.m2, n, sub)).subscriptionId).toBe(sub); // a member can see it
    await rejects(m2.getDiet(w.m2, m, cust), 'not_authorised'); // not each other's diet
    const diets = (await m2.getMealList(w.m2, M4, THU)).find((x) => x.subscriptionId === sub)!.diets!;
    expect(diets.find((d) => d.accountId === cust)!.allergies).toEqual(['peanut']);
    expect(diets.find((d) => d.accountId === m)!.preferences).toEqual(['jain']);
    await m2.removeMember(w.m2, cust, sub, m);
    await rejects(m2.submitSkip(w.m2, m, sub, { days: [THU], key: key() }), 'not_authorised');
  });
  it('TC-M2-29 / 21: a trial needs a verified phone and email, no payment, and only one per person', async () => {
    const { c: t, a: ta } = await newCustomer();
    const start = (k_ = key()) => m2.startTrial(w.m2, t, { cookId: cook, startDate: MON, addressId: ta, key: k_ }) as Promise<any>;
    await rejects(start(), 'identity_not_verified');
    await signin.requestEmailVerification(w.ctx, t); await rejects(signin.confirmEmail(w.ctx, t, '000000'), 'invalid_code');
    await signin.confirmEmail(w.ctx, t, await lastCode(w.ctx, t));
    const k1 = key(); const r = await start(k1);
    expect(r).toMatchObject({ status: 'active', mealDays: 3, periodStart: TUE, startMoved: true });
    expect(Object.keys(await states(r.subscriptionId))).toEqual([TUE, WED, THU]);
    expect((await start(k1)).status).toBe('repeat');
    await rejects(start(), 'trial_already_used');
    expect((await m2.submitSkip(w.m2, t, r.subscriptionId, { days: [THU], key: key() })).outcome).toBe('accepted'); // trial meals may be skipped
    await rejects(m2.renewSubscription(w.m2, t, r.subscriptionId, { plan: 'monthly', key: key() }), 'trial_cannot_renew');
  });
  it('a trial with its length not set is refused (no default)', async () => {
    await setup({ m2values: { 'm2.trial_days': undefined } });
    const { c, a } = await newCustomer();
    await signin.requestEmailVerification(w.ctx, c); await signin.confirmEmail(w.ctx, c, await lastCode(w.ctx, c));
    await rejects(m2.startTrial(w.m2, c, { cookId: cook, startDate: MON, addressId: a, key: key() }), 'parameter_not_set');
  });
  it('TC-M2-31: a report holds up to the photo limit', async () => {
    const sub = await subscribe(); at('2026-03-05T10:00:00Z');
    await rejects(m2.reportMeal(w.m2, cust, sub, { day: TUE, photoRefs: ['a', 'b', 'c', 'd'], key: key() }), 'too_many_photos');
    expect((await m2.reportMeal(w.m2, cust, sub, { day: TUE, text: 'cold', photoRefs: ['a', 'b'], key: key() })).repeat).toBe(false);
    expect((await m2.reportMeal(w.m2, cust, sub, { day: TUE, text: 'cold', photoRefs: ['a', 'b'], key: key() })).repeat).toBe(true);
    await rejects(m2.reportMeal(w.m2, cust, sub, { day: FRI, key: key() }), 'meal_not_delivered');
    await rejects(m2.reportMeal(w.m2, (await newCustomer()).c, sub, { day: TUE, key: key() }), 'not_authorised');
    expect(await events('MealReported')).toHaveLength(1);
  });
  it('TC-M2-33: a payment problem is shown once, creates no days after the paid period and clears on the next advance', async () => {
    const sub = await subscribe();
    await rejects(m2.paymentProblem(w.m2, M6, { subscriptionId: sub, eventKey: 'e1' }), 'caller_not_allowed');
    expect(await m2.paymentProblem(w.m2, M7, { subscriptionId: sub, eventKey: 'e1' })).toBe(true);
    expect(await m2.paymentProblem(w.m2, M7, { subscriptionId: sub, eventKey: 'e1' })).toBe(false);
    expect((await m2.getSubscriptionView(w.m2, cust, sub)).paymentProblem).toBe(true);
    expect(Object.keys(await states(sub)).at(-1)! <= '2026-04-02').toBe(true);
    expect((await m2.submitSkip(w.m2, cust, sub, { days: [WED], key: key() })).outcome).toBe('accepted'); // meals already paid are unaffected
    await m2.renewSubscription(w.m2, cust, sub, { plan: 'monthly', key: key() });
    await m2.advanceConfirmed(w.m2, M7, { subscriptionId: sub, paymentRef: 'PAY-NEXT' });
    expect((await m2.getSubscriptionView(w.m2, cust, sub)).paymentProblem).toBe(false);
  });
});

describe('launch volume around the cutoff (T-M2-012; TC-M2-19)', () => {
  it('many customers skipping together, each request sent twice: nothing lost, nothing doubled', async () => {
    const t = new Date(T0); const N = Number(process.env.VOL ?? 60); const subs: { c: string; s: string }[] = [];
    for (let i = 0; i < N; i++) {
      const c = await makeAccount(w.ctx, ['customer']);
      const s = (await w.ctx.db.query(`insert into m2.subscription(payer_id,state,request_key,created_at) values ($1,'active','v',$2) returning id`, [c, t])).rows[0].id;
      const p = (await w.ctx.db.query(`insert into m2.plan_period(subscription_id,cook_id,period_start,period_end,state,created_at) values ($1,$2,'2026-03-03','2026-04-02','paid',$3) returning id`, [s, cook, t])).rows[0].id;
      await w.ctx.db.query(`insert into m2.meal_day(subscription_id,period_id,day,cook_id,state,updated_at) values ($1,$2,$3,$4,'scheduled',$5)`, [s, p, WED, cook, t]);
      subs.push({ c, s });
    }
    await Promise.all(subs.flatMap(({ c, s }) => [1, 2].map(() => m2.submitSkip(w.m2, c, s, { days: [WED], key: 'same' }))));
    expect((await w.ctx.db.query(`select 1 from m2.request`)).rows).toHaveLength(N);
    expect(await events('MealDayChanged')).toHaveLength(N);
    expect((await w.ctx.db.query(`select 1 from m2.meal_day where state='skipped'`)).rows).toHaveLength(N);
  }, 60000);
});
