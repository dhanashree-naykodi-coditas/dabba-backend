import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import * as cooks from '../src/m3/cooks.js';
import * as schedule from '../src/m3/schedule.js';
import * as menu from '../src/m3/menu.js';
import * as m2 from '../src/m2/index.js';
import * as m4lib from '../src/m4/index.js';
import type { PickupView } from '../src/m4/core.js';
import { closeDb, freshWorld, makeAccount, rejects, setM2TestValues, setM3TestValues, setM8TestValues, setSignInTestValues, setTestValue, type World } from './helpers.js';

let w: World;
let ops: string, cust: string, addr: string;
const M2 = { module: 'M2' }, M5 = { module: 'M5' }, M6 = { module: 'M6' }, M7 = { module: 'M7' };
// Test clock: Monday 2026-03-02 11:30 Asia/Kolkata. Cutoff for a day: 18:00 the day before. Latest replacement time (test value): 09:30 on the day.
const T0 = '2026-03-02T06:00:00Z';
const MON = '2026-03-02', TUE = '2026-03-03', WED = '2026-03-04', THU = '2026-03-05', FRI = '2026-03-06', SAT = '2026-03-07';
const at = (iso: string) => w.clock.set(new Date(iso));
let k = 0; const key = () => `key-${++k}`;
const pickups = { done: false };

async function setup(o: { m4values?: Record<string, unknown>; collected?: boolean } = {}) {
  pickups.done = false;
  const pv: PickupView = { collected: async () => pickups.done };
  w = await freshWorld({ realM4: true, pickups: pv });
  await setSignInTestValues(w.ctx); await setM8TestValues(w.ctx); await setM3TestValues(w.ctx); await setM2TestValues(w.ctx);
  const m4v: Record<string, unknown> = { 'm4.replacement_latest_time': '09:30', ...o.m4values };
  for (const [n, v] of Object.entries(m4v)) if (v !== undefined) await setTestValue(w.ctx, n, v);
  ops = await makeAccount(w.ctx, ['operations']);
  cust = await makeAccount(w.ctx, ['customer']);
  addr = (await m2.addAddress(w.m2, cust, { label: 'Home', text: '1 Test Road', area: 'north' })).addressId;
}
beforeEach(async () => { await setup(); });
afterAll(closeDb);

interface CookOpts { cap?: number | null; areas?: string[]; diets?: string[]; replaces?: boolean; kitchen?: string }
async function mkCook(name: string, o: CookOpts = {}) {
  const { cookId } = await cooks.inviteCook(w.m3, ops, { phone: `+9188${Math.floor(Math.random() * 1e8)}`, displayName: name });
  await w.ctx.db.query(`update m1.account set status='active' where id=$1`, [cookId]);
  await cooks.updateProfile(w.m3, cookId, cookId, { kitchenArea: o.kitchen ?? 'north', pickupDetails: 'gate' });
  await cooks.recordCookCheck(w.m3, ops, cookId, 'call');
  await cooks.recordRegistration(w.m3, ops, cookId, 'FSSAI-TEST-1');
  await cooks.setCookStatus(w.m3, ops, cookId, 'active', 'onboarded');
  await cooks.assignDeliveryAreas(w.m3, ops, cookId, o.areas ?? ['north', 'south']);
  await cooks.declareDiets(w.m3, cookId, cookId, o.diets ?? ['vegetarian', 'jain', 'peanut']);
  if (o.replaces !== false) await cooks.setAcceptsReplacements(w.m3, cookId, cookId, true);
  if (o.cap !== null) await schedule.setCapacity(w.m3, ops, cookId, { value: o.cap ?? 10, effectiveFrom: MON }); // operations enter it for her
  return cookId;
}
const customer = async (area = 'north') => {
  const c = await makeAccount(w.ctx, ['customer']);
  const a = (await m2.addAddress(w.m2, c, { label: 'Home', text: 'x', area })).addressId;
  return { c, a };
};
async function subscribe(cookId: string, who?: { c: string; a: string }) {
  const { c, a } = who ?? (await customer());
  const r: any = await m2.createSubscription(w.m2, c, { cookId, plan: 'monthly', startDate: MON, addressId: a, key: key() });
  if (r.status !== 'awaiting_advance') throw new Error(`subscribe: ${JSON.stringify(r)}`);
  await m2.advanceConfirmed(w.m2, M7, { subscriptionId: r.subscriptionId, paymentRef: `PAY-${r.subscriptionId}` });
  return { sub: r.subscriptionId as string, c, a };
}
const events = async (type: string) => (await w.ctx.db.query(`select key, payload from platform.outbox where type=$1 order by key`, [type])).rows;
const notices = async (type: string) => (await w.ctx.db.query(`select 1 from m8.notice_request where type=$1`, [type])).rows.length;
const mealOn = async (sub: string, day: string) => (await w.ctx.db.query(`select id from m2.meal_day where subscription_id=$1 and day=$2`, [sub, day])).rows[0].id as string;
const alloc = async (mealDayId: string) => (await w.ctx.db.query(`select cook_id, state, kind, reason from m4.allocation where meal_day_id=$1 and purpose='regular'`, [mealDayId])).rows[0];
const load = async (cookId: string, day: string) => (await w.ctx.db.query(`select allocated, held from m4.cook_day where cook_id=$1 and day=$2`, [cookId, day])).rows[0] ?? { allocated: 0, held: 0 };
const consume = () => m4lib.consume(w.m4);

describe('allocation and room (T-M4-001 to 004, 020; TC-M4-01, 02, 03, 05, 28, 29)', () => {
  it('TC-M4-01 / 05: room is held for every day, the hold becomes the allocation, nothing on a non-working day', async () => {
    const c = await mkCook('Asha', { cap: 2 });
    const r: any = await m2.createSubscription(w.m2, cust, { cookId: c, plan: 'monthly', startDate: MON, addressId: addr, key: key() });
    expect(await load(c, TUE)).toEqual({ allocated: 0, held: 1 });
    expect(await load(c, '2026-04-02')).toEqual({ allocated: 0, held: 1 });
    await m2.advanceConfirmed(w.m2, M7, { subscriptionId: r.subscriptionId, paymentRef: 'P1' });
    expect(await load(c, TUE)).toEqual({ allocated: 1, held: 0 });
    expect(await alloc(await mealOn(r.subscriptionId, TUE))).toMatchObject({ cook_id: c, state: 'planned', kind: 'subscribed' });
    expect((await w.ctx.db.query(`select 1 from m4.allocation where day=$1`, [SAT])).rows).toHaveLength(0);
    expect((await w.ctx.db.query(`select 1 from m4.allocation`)).rows).toHaveLength(23);
  });
  it('TC-M4-02 / 28: a cook is never given more than her capacity; the full day is named', async () => {
    const c = await mkCook('Asha', { cap: 2 });
    await schedule.setCapacity(w.m3, ops, c, { value: 1, effectiveFrom: WED, weekdays: [2] }); // Wednesdays: one place
    await subscribe(c); // takes Tuesday and every Wednesday
    const second: any = await m2.createSubscription(w.m2, cust, { cookId: c, plan: 'monthly', startDate: MON, addressId: addr, key: key() });
    expect(second).toMatchObject({ status: 'no_room', day: WED }); // Tuesday has room, Wednesday does not: nothing is held
    expect(await load(c, TUE)).toEqual({ allocated: 1, held: 0 });
    expect(await load(c, WED)).toEqual({ allocated: 1, held: 0 });
    const third = await m4lib.reserveRoom(w.m4, { cookId: c, days: [WED], key: 'direct' });
    expect(third).toEqual({ ok: false, day: WED });
  });
  it('TC-M4-03: five customers ask for three places at once: exactly three get them', async () => {
    const c = await mkCook('Asha', { cap: 3 });
    const who = await Promise.all([1, 2, 3, 4, 5].map(() => customer()));
    const rs: any[] = await Promise.all(who.map(({ c: cu, a }) => m2.createSubscription(w.m2, cu, { cookId: c, plan: 'monthly', startDate: MON, addressId: a, key: key() })));
    expect(rs.filter((r) => r.status === 'awaiting_advance')).toHaveLength(3);
    expect(rs.filter((r) => r.status === 'no_room')).toHaveLength(2);
    expect(await load(c, TUE)).toEqual({ allocated: 0, held: 3 });
  });
  it('TC-M4-29: a held place counts against capacity; it ends at expiry and at once on a failed payment', async () => {
    const c = await mkCook('Asha', { cap: 1 });
    const r1: any = await m2.createSubscription(w.m2, cust, { cookId: c, plan: 'monthly', startDate: MON, addressId: addr, key: key() });
    const other = await customer();
    await rejects(m2.createSubscription(w.m2, other.c, { cookId: c, plan: 'monthly', startDate: MON, addressId: other.a, key: key() }), 'cook_not_suggested'); // the held place counts: she is full
    expect(await m4lib.reserveRoom(w.m4, { cookId: c, days: [TUE], key: 'probe' })).toEqual({ ok: false, day: TUE });
    at('2026-03-02T06:31:00Z');
    expect(await m4lib.releaseExpiredHolds(w.m4)).toBe(1);
    expect(await load(c, TUE)).toEqual({ allocated: 0, held: 0 });
    void r1;
    const r2: any = await m2.createSubscription(w.m2, other.c, { cookId: c, plan: 'monthly', startDate: MON, addressId: other.a, key: key() });
    expect(r2.status).toBe('awaiting_advance'); expect((await load(c, TUE)).held).toBe(1);
    await rejects(m4lib.paymentFailed(w.m4, M6, `hold:${other.c}:key-${k}`), 'caller_not_allowed');
    await m4lib.paymentFailed(w.m4, M7, `hold:${other.c}:key-${k}`);
    expect(await load(c, TUE)).toEqual({ allocated: 0, held: 0 });
    await m4lib.paymentFailed(w.m4, M7, `hold:${other.c}:key-${k}`); // again: nothing changes
    expect(await load(c, TUE)).toEqual({ allocated: 0, held: 0 });
  });
  it('TC-M4-02: allocation itself refuses beyond capacity (N succeed, N+1 refused), also at the same moment', async () => {
    const c = await mkCook('Asha', { cap: 2 });
    const subs = await Promise.all([1, 2, 3].map(async () => {
      const { c: cu, a } = await customer();
      const s = (await w.ctx.db.query(`insert into m2.subscription(payer_id,state,request_key,created_at,default_address_id) values ($1,'active','v',$2,$3) returning id`, [cu, new Date(T0), a])).rows[0].id;
      const p = (await w.ctx.db.query(`insert into m2.plan_period(subscription_id,cook_id,period_start,period_end,state,created_at) values ($1,$2,'2026-03-03','2026-04-02','paid',$3) returning id`, [s, c, new Date(T0)])).rows[0].id;
      return (await w.ctx.db.query(`insert into m2.meal_day(subscription_id,period_id,day,cook_id,state,updated_at) values ($1,$2,$3,$4,'scheduled',$5) returning id`, [s, p, WED, c, new Date(T0)])).rows[0].id as string;
    }));
    await mkCook('Spare', { cap: 0 });
    const res = await Promise.all(subs.map((id) => m4lib.allocateMeal(w.m4, id)));
    expect(res.filter((r) => r.outcome === 'allocated' && r.cookId === c)).toHaveLength(2);
    expect((await load(c, WED)).allocated).toBe(2);
    expect(res.filter((r) => r.outcome === 'unfulfilled')).toHaveLength(1); // nobody else qualifies
  });
});

describe('who is eligible (T-M4-002, 005; TC-M4-04, 06, 07, 09)', () => {
  it('TC-M4-04: a suspended cook, an unavailable cook and a cook with no capacity get nothing', async () => {
    const meal = { day: WED, area: 'north' as string | null, needs: { allergies: [] as string[], preferences: [] as string[] } };
    const ok = await mkCook('Ok'); const sus = await mkCook('Sus'); const away = await mkCook('Away'); const nocap = await mkCook('NoCap', { cap: null }); const full = await mkCook('Full', { cap: 1 });
    await cooks.setCookStatus(w.m3, ops, sus, 'suspended', 'test');
    await schedule.markUnavailable(w.m3, away, away, { from: WED, to: WED });
    await w.ctx.db.query(`insert into m4.cook_day(cook_id, day, allocated) values ($1,$2,1)`, [full, WED]);
    expect((await m4lib.check(w.m4, ok, meal)).ok).toBe(true);
    expect(await m4lib.check(w.m4, sus, meal)).toEqual({ ok: false, reason: 'cook_not_active' });
    expect(await m4lib.check(w.m4, away, meal)).toEqual({ ok: false, reason: 'cook_unavailable' });
    expect(await m4lib.check(w.m4, nocap, meal)).toEqual({ ok: false, reason: 'no_capacity_set' });
    expect(await m4lib.check(w.m4, full, meal)).toEqual({ ok: false, reason: 'at_capacity' });
  });
  it('TC-M4-06 / 07: suggestions pass every filter, most free capacity first; an empty list is not an error', async () => {
    const big = await mkCook('Big', { cap: 10 }); const small = await mkCook('Small', { cap: 4 });
    const noJain = await mkCook('NoJain', { cap: 20, diets: ['vegetarian'] });
    const peanutMenu = await mkCook('PeanutMenu', { cap: 30 });
    const south = await mkCook('SouthOnly', { cap: 40, areas: ['south'] });
    await menu.publishMenu(w.m3, peanutMenu, peanutMenu, MON, [{ day: WED, name: 'Satay', allergens: ['peanut'], dietTags: ['vegetarian'] }]);
    const ask = (needed: string[], area: string | null = 'north') => m4lib.suggestCooks(w.m4, { needed, area, day: WED });
    expect(await ask(['jain'])).toEqual([peanutMenu, big, small]);            // Jain-declaring, north, most free first (no peanut question yet)
    expect(await ask(['jain', 'peanut'])).toEqual([big, small]);              // her menu has peanut that day: left out
    expect(await ask([])).toEqual([peanutMenu, noJain, big, small]);          // no restriction: every cook who passes the other filters
    expect(await ask([], 'south')).toEqual([south, peanutMenu, noJain, big, small]);
    expect(await ask([], 'east')).toEqual([]);
    expect(await ask(['halal'].filter(() => false))).toHaveLength(4);
  });
  it('TC-M4-09: only a cook whose declaration matches is chosen for a Jain customer with a peanut allergy', async () => {
    const mine = await mkCook('Mine', { cap: 5 });
    const jainNoPeanut = await mkCook('JainOnly', { cap: 9, diets: ['vegetarian', 'jain'] });
    const plain = await mkCook('Plain', { cap: 9, diets: ['vegetarian'] });
    const peanutMenu = await mkCook('JainPeanutMenu', { cap: 9, diets: ['vegetarian', 'jain', 'peanut'] });
    const good = await mkCook('Good', { cap: 1, diets: ['vegetarian', 'jain', 'peanut'] });
    const who = await customer();
    await m2.setDiet(w.m2, who.c, { allergies: ['peanut'], preferences: ['jain'] });
    const { sub } = await subscribe(mine, who);
    await menu.publishMenu(w.m3, peanutMenu, peanutMenu, MON, [{ day: WED, name: 'Satay', allergens: ['peanut'], dietTags: ['vegetarian'] }]);
    await schedule.markUnavailable(w.m3, mine, mine, { from: WED, to: WED });
    await consume();
    expect((await alloc(await mealOn(sub, WED))).cook_id).toBe(good);
    expect([jainNoPeanut, plain, peanutMenu]).not.toContain(good);
  });
});

describe('replacement (T-M4-006, 007, 021; TC-M4-08, 10, 11, 13, 14, 22, 30)', () => {
  it('TC-M4-08 / 30: an unavailable cook\'s meals move once; the customer, the new cook and M5 know; the old cook stays in the record', async () => {
    const a = await mkCook('Asha'); const b = await mkCook('Bina', { cap: 5 });
    const { sub } = await subscribe(a);
    await schedule.markUnavailable(w.m3, a, a, { from: TUE, to: TUE });
    expect((await consume()).waiting).toBe(0);
    const m = await mealOn(sub, TUE);
    expect(await alloc(m)).toMatchObject({ cook_id: b, state: 'planned', kind: 'replacement' });
    expect(await load(a, TUE)).toEqual({ allocated: 0, held: 0 }); expect(await load(b, TUE)).toEqual({ allocated: 1, held: 0 });
    expect(await notices('meal_moved')).toBe(1); expect(await notices('cook_new_meal')).toBe(1);
    expect(await events('MealReassigned')).toHaveLength(1);
    expect((await m4lib.getAllocation(w.m4, M5, TUE)).find((x) => x.mealDayId === m)).toMatchObject({ cookId: b, state: 'planned' });
    const hist: any = (await m4lib.getAllocation(w.m4, M6, TUE)).find((x) => x.mealDayId === m)!.history;
    expect(hist.map((h: any) => [h.cook_id, h.previous_cook_id])).toEqual([[a, null], [b, a]]);
    expect(await consume()).toMatchObject({ handled: 0 }); // the same event again: nothing new
    expect(await notices('meal_moved')).toBe(1);
    expect((await alloc(await mealOn(sub, WED))).cook_id).toBe(a); // only the unavailable day moved
  });
  it('TC-M4-22: area match, then free capacity, then fewest replacements; a cook who did not opt in is never used', async () => {
    const a = await mkCook('Asha');
    const local = await mkCook('Local', { cap: 3, kitchen: 'north' }); const far = await mkCook('Far', { cap: 50, kitchen: 'south' });
    const roomy = await mkCook('Roomy', { cap: 6, kitchen: 'north' }); const no = await mkCook('NoOpt', { cap: 99, kitchen: 'north', replaces: false });
    const s1 = await subscribe(a), s2 = await subscribe(a), s3 = await subscribe(a);
    await schedule.markUnavailable(w.m3, a, a, { from: TUE, to: TUE });
    await consume();
    const cooksFor = await Promise.all([s1, s2, s3].map(async (s) => (await alloc(await mealOn(s.sub, TUE))).cook_id));
    expect(cooksFor).not.toContain(no);
    // her own kitchen area first, then the most free places: Roomy (6 free) then Roomy again (5 free) ... until Local is the better one
    expect(cooksFor.filter((x) => x === far)).toHaveLength(0);
    expect(cooksFor.every((x) => x === roomy || x === local)).toBe(true);
    expect(cooksFor[0]).toBe(roomy);
  });
  it('TC-M4-10: two cooks fail together for five meals and one cook has three places: three move, two are Unfulfilled, never over capacity', async () => {
    const a = await mkCook('A', { cap: 3 }), b = await mkCook('B', { cap: 2 }); const c = await mkCook('C', { cap: 3 });
    const subs = [await subscribe(a), await subscribe(a), await subscribe(a), await subscribe(b), await subscribe(b)];
    await schedule.markUnavailable(w.m3, a, a, { from: TUE, to: TUE }); await schedule.markUnavailable(w.m3, b, b, { from: TUE, to: TUE });
    await Promise.all([m4lib.reassignCook(w.m4, a, { from: TUE, to: TUE }), m4lib.reassignCook(w.m4, b, { from: TUE, to: TUE })]);
    const states = await Promise.all(subs.map(async (s) => (await alloc(await mealOn(s.sub, TUE)))));
    expect(states.filter((s) => s.state === 'planned' && s.cook_id === c)).toHaveLength(3);
    expect(states.filter((s) => s.state === 'unfulfilled')).toHaveLength(2);
    expect(await load(c, TUE)).toEqual({ allocated: 3, held: 0 });
    expect(await load(a, TUE)).toEqual({ allocated: 0, held: 0 });
  });
  it('TC-M4-11: with nobody eligible the meal is Unfulfilled and M7, M6, M8 and operations are told', async () => {
    const a = await mkCook('Asha');
    const { sub } = await subscribe(a);
    await schedule.markUnavailable(w.m3, a, a, { from: TUE, to: TUE }); await consume();
    expect(await alloc(await mealOn(sub, TUE))).toMatchObject({ cook_id: null, state: 'unfulfilled' });
    expect(await events('MealUnfulfilled')).toHaveLength(1);
    expect(await notices('meal_unfulfilled')).toBe(1);
    expect((await events('OperationsAlert')).some((e) => e.payload.kind === 'meal_unfulfilled')).toBe(true);
    expect(await load(a, TUE)).toEqual({ allocated: 0, held: 0 });
    const a2 = await consume(); expect(a2.handled).toBe(0);
    expect(await events('MealUnfulfilled')).toHaveLength(1);
  });
  it('TC-M4-13: a suspended cook\'s future meals are all moved or Unfulfilled, in date order', async () => {
    const a = await mkCook('Asha', { cap: 3 }); const b = await mkCook('Bina', { cap: 1 });
    const s1 = await subscribe(a), s2 = await subscribe(a);
    await cooks.setCookStatus(w.m3, ops, a, 'suspended', 'complaint'); await consume();
    for (const s of [s1, s2]) {
      const rows = (await w.ctx.db.query(`select a.state, a.cook_id from m4.allocation a join m2.meal_day d on d.id=a.meal_day_id where d.subscription_id=$1 and a.purpose='regular'`, [s.sub])).rows;
      expect(rows.every((r) => (r.state === 'planned' && r.cook_id === b) || r.state === 'unfulfilled')).toBe(true);
    }
    expect((await w.ctx.db.query(`select 1 from m4.allocation where cook_id=$1 and state='planned'`, [a])).rows).toHaveLength(0);
    expect((await w.ctx.db.query(`select 1 from m4.allocation where cook_id=$1 and state='planned'`, [b])).rows).toHaveLength(23); // she took one meal per day (capacity 1)
    expect(await notices('meal_moved')).toBe(23);
  });
  it('TC-M4-14: the replacement cook becomes unavailable: moved again before the latest time, Unfulfilled after it', async () => {
    const a = await mkCook('Asha'); const b = await mkCook('Bina', { cap: 5 }); const c = await mkCook('Cora', { cap: 5, kitchen: 'south' });
    const { sub } = await subscribe(a);
    await schedule.markUnavailable(w.m3, a, a, { from: TUE, to: TUE }); await consume();
    expect((await alloc(await mealOn(sub, TUE))).cook_id).toBe(b);
    await schedule.markUnavailable(w.m3, b, b, { from: TUE, to: TUE }); await consume();
    expect((await alloc(await mealOn(sub, TUE))).cook_id).toBe(c);
    at('2026-03-03T04:30:00Z'); // 10:00 on Tuesday: after the latest time (09:30)
    await schedule.markUnavailable(w.m3, c, c, { from: TUE, to: TUE }).catch(() => {});
    await m4lib.reassignCook(w.m4, c, { from: TUE, to: TUE });
    expect(await alloc(await mealOn(sub, TUE))).toMatchObject({ state: 'unfulfilled' });
    expect((await alloc(await mealOn(sub, TUE))).reason).toContain('too_late');
  });
  it('TC-M4-18: with the latest time not set, nothing is replaced and operations is alerted; once set, it applies', async () => {
    await setup({ m4values: { 'm4.replacement_latest_time': undefined } });
    const a = await mkCook('Asha'); const b = await mkCook('Bina', { cap: 5 });
    const { sub } = await subscribe(a);
    await schedule.markUnavailable(w.m3, a, a, { from: TUE, to: TUE });
    expect((await consume()).waiting).toBe(1);
    expect((await alloc(await mealOn(sub, TUE))).cook_id).toBe(a); // not moved on missing data
    expect((await events('OperationsAlert')).some((e) => e.payload.kind === 'parameter_not_set')).toBe(true);
    await setTestValue(w.ctx, 'm4.replacement_latest_time', '09:30');
    expect((await consume()).waiting).toBe(0);
    expect((await alloc(await mealOn(sub, TUE))).cook_id).toBe(b);
  });
});

describe('M2 events (T-M4-008, 012, 018; TC-M4-12, 19, 26)', () => {
  it('TC-M4-12: a skip and an approved exception free the place; a reassignment run never brings them back', async () => {
    const a = await mkCook('Asha', { cap: 2 }); const b = await mkCook('Bina', { cap: 5 });
    const { sub, c } = await subscribe(a);
    await m2.submitSkip(w.m2, c, sub, { days: [WED], key: key() });
    at('2026-03-04T13:00:00Z'); await m2.applyApprovedException(w.m2, M6, sub, THU, 'APR-1');
    at(T0); await consume();
    expect(await alloc(await mealOn(sub, WED))).toMatchObject({ state: 'removed' });
    expect(await alloc(await mealOn(sub, THU))).toMatchObject({ state: 'removed' });
    expect(await load(a, WED)).toEqual({ allocated: 0, held: 0 });
    await schedule.markUnavailable(w.m3, a, a, { from: MON, to: '2026-03-31' }); await consume();
    expect(await alloc(await mealOn(sub, WED))).toMatchObject({ state: 'removed' });
    expect((await alloc(await mealOn(sub, FRI))).cook_id).toBe(b);
    expect(await load(b, WED)).toEqual({ allocated: 0, held: 0 });
  });
  it('TC-M4-19: the same events twice, or in the wrong order, give the same allocations', async () => {
    const a = await mkCook('Asha');
    const { sub, c } = await subscribe(a);
    await m2.submitPause(w.m2, c, sub, { from: THU, to: THU, key: key() });
    const pause = (await w.ctx.db.query(`select id from m2.pause where subscription_id=$1`, [sub])).rows[0].id;
    await m2.changePause(w.m2, c, sub, pause, { newTo: WED, key: key() }); // ended before M4 read the pause: the meal is needed again
    await consume(); await consume();
    expect(await alloc(await mealOn(sub, THU))).toMatchObject({ state: 'planned', cook_id: a });
    expect(await load(a, THU)).toEqual({ allocated: 1, held: 0 });
    await w.ctx.db.query(`delete from platform.handled_event where receiver='M4'`); // every event delivered again
    await consume();
    expect(await load(a, THU)).toEqual({ allocated: 1, held: 0 });
    expect((await w.ctx.db.query(`select 1 from m4.allocation where state='planned'`)).rows).toHaveLength(23);
  });
  it('TC-M4-19: a paused meal that resumes is allocated again', async () => {
    const a = await mkCook('Asha');
    const { sub, c } = await subscribe(a);
    await m2.submitPause(w.m2, c, sub, { from: THU, to: FRI, key: key() }); await consume();
    expect(await load(a, THU)).toEqual({ allocated: 0, held: 0 });
    const pause = (await w.ctx.db.query(`select id from m2.pause where subscription_id=$1`, [sub])).rows[0].id;
    await m2.changePause(w.m2, c, sub, pause, { newTo: WED, key: key() }); await consume();
    expect(await load(a, THU)).toEqual({ allocated: 1, held: 0 });
  });
  it('TC-M4-26: a redirect outside the cook\'s areas is not refused; operations is alerted', async () => {
    const a = await mkCook('Asha');
    const { sub, c } = await subscribe(a);
    const far = (await m2.addAddress(w.m2, c, { label: 'Away', text: '5 Far Road', area: 'east' })).addressId;
    expect((await m2.submitRedirect(w.m2, c, sub, { days: [THU], addressId: far, key: key() })).outcome).toBe('accepted');
    await consume();
    expect((await events('OperationsAlert')).some((e) => e.payload.kind === 'redirect_outside_area')).toBe(true);
    expect((await alloc(await mealOn(sub, THU))).cook_id).toBe(a); // her meal stays with her
  });
  it('M3-FR-20: a cook who lowers capacity below the meals allocated is reported; nothing moves (held, OQ-067)', async () => {
    const a = await mkCook('Asha', { cap: 3 });
    await subscribe(a); await subscribe(a);
    await schedule.setCapacity(w.m3, ops, a, { value: 1, effectiveFrom: WED });
    await consume();
    expect((await events('OperationsAlert')).some((e) => e.payload.kind === 'capacity_below_allocated')).toBe(true);
    expect((await load(a, WED)).allocated).toBe(2);
  });
});

describe('views (T-M4-009, 010; TC-M4-15, 16, 17)', () => {
  it('TC-M4-15: a cook sees her own meals and their diets, never the customer\'s address; others are refused', async () => {
    const a = await mkCook('Asha'); const b = await mkCook('Bina');
    const who = await customer(); await m2.setDiet(w.m2, who.c, { allergies: ['peanut'], preferences: ['jain'] });
    await subscribe(a, who); await subscribe(a);
    const day = await m4lib.getCookDay(w.m4, a, a, WED);
    expect(day.count).toBe(2);
    expect(day.meals.find((m) => m.allergies.length)).toMatchObject({ allergies: ['peanut'], preferences: ['jain'] });
    expect(JSON.stringify(day)).not.toMatch(/Road|phone|address|\+91/);
    await rejects(m4lib.getCookDay(w.m4, b, a, WED), 'not_authorised');
    await rejects(m4lib.getCookDay(w.m4, who.c, a, WED), 'not_authorised');
    await rejects(m4lib.getCookDay(w.m4, await makeAccount(w.ctx, ['rider']), a, WED), 'not_authorised');
  });
  it('TC-M4-16 / 17: each reader gets only its fields; a customer is refused; decisions cannot be changed', async () => {
    const a = await mkCook('Asha'); const { sub } = await subscribe(a);
    const basic: any = (await m4lib.getAllocation(w.m4, M5, WED))[0], reason: any = (await m4lib.getAllocation(w.m4, M7, WED))[0], full: any = (await m4lib.getAllocation(w.m4, { account: ops }, WED))[0];
    expect(Object.keys(basic).sort()).toEqual(['cookId', 'mealDayId', 'purpose', 'state']);
    expect(reason.reason).toBe('subscribed_cook'); expect(reason.history).toBeUndefined();
    expect(full.history).toHaveLength(1); expect(full.history[0]).toMatchObject({ cook_id: a, rule: 'subscribed_cook', decided_by: 'system' });
    await rejects(m4lib.getAllocation(w.m4, { account: cust }, WED), 'not_authorised');
    await rejects(m4lib.getAllocation(w.m4, M2, WED), 'caller_not_allowed');
    await expect(w.ctx.db.query(`update m4.decision set rule='x'`)).rejects.toThrow();
    await expect(w.ctx.db.query(`delete from m4.decision`)).rejects.toThrow();
    void sub;
  });
  it('TC-M4-28: operations see the day\'s total capacity against meals expected, and a shortfall raises an alert', async () => {
    const a = await mkCook('Asha', { cap: 2 }); await subscribe(a); await subscribe(a);
    expect(await m4lib.capacityShortfall(w.m4, ops, WED)).toEqual({ day: WED, capacity: 2, expected: 2, short: 0 });
    await schedule.setCapacity(w.m3, ops, a, { value: 1, effectiveFrom: THU });
    expect(await m4lib.capacityShortfall(w.m4, ops, THU)).toEqual({ day: THU, capacity: 1, expected: 2, short: 1 });
    expect(await events('CapacityShortfall')).toHaveLength(1);
    await rejects(m4lib.capacityShortfall(w.m4, cust, THU), 'not_authorised');
  });
});

describe('M6 replacement, manual, late adds (T-M4-017, 019, 021, 022; TC-M4-27, 31, 32)', () => {
  it('TC-M4-27: a replacement for a wrong meal is allocated within capacity; none found is answered; an allergy meal uses only a matching cook', async () => {
    const a = await mkCook('Asha', { cap: 1 }); const b = await mkCook('Bina', { cap: 1 });
    const { sub } = await subscribe(a); const m = await mealOn(sub, WED);
    await rejects(m4lib.requestReplacementAllocation(w.m4, M7, { mealDayId: m, reason: 'wrong' }), 'caller_not_allowed');
    expect(await m4lib.requestReplacementAllocation(w.m4, M6, { mealDayId: m, reason: 'wrong_meal' })).toMatchObject({ found: true, cookId: b }); // Asha has no place left; Bina is the only one
    expect((await events('UrgentReplacementTask'))).toHaveLength(1);
    expect(await m4lib.requestReplacementAllocation(w.m4, M6, { mealDayId: m, reason: 'wrong_meal' })).toMatchObject({ found: true, repeat: true });
    expect(await load(b, WED)).toEqual({ allocated: 1, held: 0 });
    expect(await alloc(m)).toMatchObject({ cook_id: a }); // the original meal is untouched
    const d = await mkCook('Dina', { cap: 1 });
    const s2 = await subscribe(d); // Dina is full with her own meal, Asha and Bina are full: nobody
    expect(await m4lib.requestReplacementAllocation(w.m4, M6, { mealDayId: await mealOn(s2.sub, WED), reason: 'wrong_meal' })).toEqual({ found: false });
    const plain = await mkCook('Plain', { cap: 9, diets: ['vegetarian'] }); const match = await mkCook('Match', { cap: 1, diets: ['vegetarian', 'peanut'] });
    const own = await mkCook('Own', { cap: 1, diets: ['vegetarian', 'peanut'] });
    const who = await customer(); await m2.setDiet(w.m2, who.c, { allergies: ['peanut'], preferences: [] });
    const s3 = await subscribe(own, who);
    expect(await m4lib.requestReplacementAllocation(w.m4, M6, { mealDayId: await mealOn(s3.sub, WED), reason: 'allergy' })).toMatchObject({ found: true, cookId: match });
    expect(plain).not.toBe(match);
  });
  it('TC-M4-32: a manual allocation applies every automatic filter, then is recorded as manual', async () => {
    const a = await mkCook('Asha'); const { sub } = await subscribe(a); const m = await mealOn(sub, WED);
    const sus = await mkCook('Sus'); await cooks.setCookStatus(w.m3, ops, sus, 'suspended', 'x');
    const away = await mkCook('Away'); await schedule.markUnavailable(w.m3, away, away, { from: WED, to: WED });
    const no = await mkCook('NoOpt', { replaces: false }); const full = await mkCook('Full', { cap: 1 });
    await w.ctx.db.query(`insert into m4.cook_day(cook_id, day, allocated) values ($1,$2,1) on conflict (cook_id, day) do update set allocated=1`, [full, WED]);
    const diet = await mkCook('NoJain', { diets: ['vegetarian'] }); const south = await mkCook('SouthOnly', { areas: ['south'] });
    await m2.setDiet(w.m2, cust, { allergies: [], preferences: ['jain'] });
    const dm = await m2.createSubscription(w.m2, cust, { cookId: a, plan: 'monthly', startDate: MON, addressId: addr, key: key() }) as any;
    await m2.advanceConfirmed(w.m2, M7, { subscriptionId: dm.subscriptionId, paymentRef: 'PJ' });
    const jm = await mealOn(dm.subscriptionId, WED);
    const go = (cookId: string, meal = m, who = ops) => m4lib.manualReplacement(w.m4, who, { mealDayId: meal, cookId, reason: 'no one else' });
    await rejects(go(sus), 'cook_not_active'); await rejects(go(away), 'cook_unavailable'); await rejects(go(no), 'not_opted_in'); await rejects(go(full), 'at_capacity');
    await rejects(go(diet, jm), 'diet_mismatch'); await rejects(go(south), 'area_not_served');
    const fine1 = await mkCook('Fine'); const fine = await mkCook('Fine2', { cap: 5 }); const late = await mkCook('Late', { cap: 5 });
    await rejects(go(fine1, m, cust), 'not_authorised');
    await rejects(m4lib.manualReplacement(w.m4, ops, { mealDayId: m, cookId: a, reason: '' }), 'reason_required');
    expect(await go(fine)).toEqual({ cookId: fine });
    expect(await alloc(m)).toMatchObject({ cook_id: fine, kind: 'manual', state: 'planned' });
    expect((await w.ctx.db.query(`select decided_by, rule from m4.decision where meal_day_id=$1 order by id desc limit 1`, [m])).rows[0]).toMatchObject({ decided_by: ops, rule: 'manual:no one else' });
    at('2026-03-04T04:30:00Z'); await rejects(go(late), 'too_late');
  });
  it('TC-M4-31: a direct add after the cutoff or after pickup is refused; an approved exception or replacement is accepted', async () => {
    const a = await mkCook('Asha'); const { sub } = await subscribe(a);
    const m = await mealOn(sub, FRI);
    await w.ctx.db.query(`delete from m4.allocation where meal_day_id=$1`, [m]); await w.ctx.db.query(`update m4.cook_day set allocated=allocated-1 where cook_id=$1 and day=$2`, [a, FRI]);
    expect(await m4lib.addMeal(w.m4, M2, { mealDayId: m, reason: 'new' })).toMatchObject({ outcome: 'allocated' }); // before the cutoff
    await w.ctx.db.query(`delete from m4.allocation where meal_day_id=$1`, [m]); await w.ctx.db.query(`update m4.cook_day set allocated=allocated-1 where cook_id=$1 and day=$2`, [a, FRI]);
    at('2026-03-05T13:00:00Z'); // Friday's cutoff (Thursday 18:00) has passed
    await rejects(m4lib.addMeal(w.m4, M2, { mealDayId: m, reason: 'new' }), 'list_sealed');
    expect(await m4lib.addMeal(w.m4, M6, { mealDayId: m, reason: 'exception' })).toMatchObject({ outcome: 'allocated' });
    pickups.done = true; await w.ctx.db.query(`delete from m4.allocation where meal_day_id=$1`, [m]);
    await rejects(m4lib.addMeal(w.m4, M2, { mealDayId: m, reason: 'new' }), 'list_sealed');
    await rejects(m4lib.addMeal(w.m4, M7, { mealDayId: m, reason: 'exception' }), 'caller_not_allowed');
  });
});

describe('volume (T-M4-014; TC-M4-25)', () => {
  it('one cook with many meals becomes unavailable: all are placed within capacity, in time', async () => {
    const big = await mkCook('Big', { cap: 60 });
    const others = []; for (let i = 0; i < 5; i++) others.push(await mkCook(`Other${i}`, { cap: 10 }));
    const t = new Date(T0); const ids: string[] = [];
    for (let i = 0; i < 40; i++) {
      const cu = await makeAccount(w.ctx, ['customer']);
      const ad = (await m2.addAddress(w.m2, cu, { label: 'H', text: 'x', area: 'north' })).addressId;
      const s = (await w.ctx.db.query(`insert into m2.subscription(payer_id,state,request_key,created_at,default_address_id) values ($1,'active','v',$2,$3) returning id`, [cu, t, ad])).rows[0].id;
      const p = (await w.ctx.db.query(`insert into m2.plan_period(subscription_id,cook_id,period_start,period_end,state,created_at) values ($1,$2,'2026-03-03','2026-04-02','paid',$3) returning id`, [s, big, t])).rows[0].id;
      ids.push((await w.ctx.db.query(`insert into m2.meal_day(subscription_id,period_id,day,cook_id,state,updated_at) values ($1,$2,$3,$4,'scheduled',$5) returning id`, [s, p, WED, big, t])).rows[0].id);
    }
    await Promise.all(ids.map((id) => m4lib.allocateMeal(w.m4, id)));
    expect((await load(big, WED)).allocated).toBe(40);
    const t0 = Date.now();
    await schedule.markUnavailable(w.m3, big, big, { from: WED, to: WED });
    await m4lib.reassignCook(w.m4, big, { from: WED, to: WED });
    const placed = (await w.ctx.db.query(`select cook_id, count(*)::int as n from m4.allocation where state='planned' and day=$1 group by cook_id`, [WED])).rows;
    expect(placed.reduce((s, r) => s + r.n, 0)).toBe(40);
    for (const o of others) expect((await load(o, WED)).allocated).toBeLessThanOrEqual(10);
    expect((await w.ctx.db.query(`select 1 from m4.allocation where state='unfulfilled' and day=$1`, [WED])).rows).toHaveLength(0); // 5 cooks x 10 places hold all 40
    expect(Date.now() - t0).toBeLessThan(60000);
  }, 120000);
});
