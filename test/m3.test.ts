import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { cutoffInstant, businessDay, weekdayIndex } from '../src/platform/time.js';
import * as cooks from '../src/m3/cooks.js';
import * as schedule from '../src/m3/schedule.js';
import * as menu from '../src/m3/menu.js';
import * as views from '../src/m3/views.js';
import { roles } from '../src/m1/index.js';
import { closeDb, freshWorld, makeAccount, rejects, setM3TestValues, setM8TestValues, setSignInTestValues, type World } from './helpers.js';

let w: World;
let ops: string, lead: string, admin: string;
const M4 = { module: 'M4' };
// Test clock: Monday 2026-03-02 11:30 in Asia/Kolkata
const MON = '2026-03-02', TUE = '2026-03-03', WED = '2026-03-04', NEXT_MON = '2026-03-09';

async function setup(o: Parameters<typeof freshWorld>[0] = {}) {
  w = await freshWorld(o);
  await setSignInTestValues(w.ctx); await setM8TestValues(w.ctx); await setM3TestValues(w.ctx);
  [ops, lead, admin] = [await makeAccount(w.ctx, ['operations']), await makeAccount(w.ctx, ['lead', 'operations']), await makeAccount(w.ctx, ['administrator'])];
}
beforeEach(async () => { await setup(); });
afterAll(closeDb);

/** An active cook, onboarded the way M3-FR-14 describes. */
async function activeCook(name = 'Cook') {
  const { cookId } = await cooks.inviteCook(w.m3, ops, { phone: `+9188${Math.floor(Math.random() * 1e8)}`, displayName: name });
  await w.ctx.db.query(`update m1.account set status='active' where id=$1`, [cookId]); // what her first sign-in does
  await cooks.recordCookCheck(w.m3, ops, cookId, 'call');
  await cooks.recordRegistration(w.m3, ops, cookId, 'FSSAI-TEST-1');
  await cooks.setCookStatus(w.m3, ops, cookId, 'active', 'onboarded');
  return cookId;
}
const entry = (day: string, o: object = {}) => ({ day, name: 'Dal rice', allergens: [] as string[], dietTags: ['vegetarian'], ...o });
const events = async (type: string) => (await w.ctx.db.query(`select key, payload from platform.outbox where type=$1 order by key`, [type])).rows;

describe('time helpers', () => {
  it('cutoff instants and business days follow the business time zone', () => {
    expect(cutoffInstant(TUE, { time: '18:00', days_before: 1 }, 'Asia/Kolkata').toISOString()).toBe('2026-03-02T12:30:00.000Z');
    expect(businessDay(new Date('2026-03-02T19:00:00Z'), 'Asia/Kolkata')).toBe('2026-03-03');
    expect(weekdayIndex(MON)).toBe(0);
    expect(weekdayIndex('2026-03-08')).toBe(6);
  });
});

describe('onboarding and status (T-M3-001, T-M3-015, T-M3-022)', () => {
  it('TC-M3-20 / TC-M3-33: no activation without a check and a registration number', async () => {
    const { cookId } = await cooks.inviteCook(w.m3, ops, { phone: '+918800000001', displayName: 'New' });
    await w.ctx.db.query(`update m1.account set status='active' where id=$1`, [cookId]);
    await cooks.updateProfile(w.m3, cookId, cookId, { kitchenArea: 'north', pickupDetails: 'gate 2' }); // she sets up while invited
    await rejects(cooks.setCookStatus(w.m3, ops, cookId, 'active', 'try'), 'check_required');
    await cooks.recordCookCheck(w.m3, ops, cookId, 'visit');
    await rejects(cooks.setCookStatus(w.m3, ops, cookId, 'active', 'try'), 'registration_required');
    await cooks.recordRegistration(w.m3, ops, cookId, 'FSSAI-TEST-2');
    await cooks.setCookStatus(w.m3, ops, cookId, 'active', 'checked');
    await menu.publishMenu(w.m3, cookId, cookId, MON, [entry(TUE)]);
    const full = await views.getCookForOperations(w.m3, ops, cookId);
    expect(full.checks).toHaveLength(1);
    expect(full.checks[0]).toMatchObject({ kind: 'visit', checked_by: ops });
    await rejects(cooks.setCookStatus(w.m3, ops, cookId, 'suspended', ''), 'reason_required');
  });

  it('only operations invite cooks; a cook cannot invite or check anyone', async () => {
    const c = await activeCook();
    await rejects(cooks.inviteCook(w.m3, c, { phone: '+918800000009' }), 'not_authorised');
    await rejects(cooks.recordCookCheck(w.m3, c, c, 'self'), 'not_authorised');
  });

  it('TC-M3-08 / TC-M3-24 / TC-M3-09: suspension is immediate and total; reinstating needs the lead; a deactivated account is treated as left', async () => {
    const c = await activeCook();
    await cooks.setCookStatus(w.m3, ops, c, 'suspended', 'complaint');
    await rejects(menu.publishMenu(w.m3, c, c, MON, [entry(TUE)]), 'cook_not_active');
    await rejects(schedule.setPrice(w.m3, c, c, { minor: 100, currency: 'INR', effectiveFrom: TUE }), 'cook_not_active');
    const v = await views.getCookDayView(w.m3, M4, c, TUE);
    expect(v).toMatchObject({ available: false, unavailableReasons: ['status:suspended'] });
    await rejects(cooks.setCookStatus(w.m3, ops, c, 'active', 'back'), 'not_authorised');
    await cooks.setCookStatus(w.m3, lead, c, 'active', 'reviewed');
    expect((await views.getCookDayView(w.m3, M4, c, TUE)).available).toBe(true);
    await rejects(cooks.setCookStatus(w.m3, ops, c, 'left', 'quit'), 'not_authorised');
    await cooks.setCookStatus(w.m3, admin, c, 'left', 'quit');
    expect((await views.getCookDayView(w.m3, M4, c, WED)).unavailableReasons).toContain('status:left');
    expect((await events('CookStatusChanged')).length).toBe(3);

    const c2 = await activeCook('Two');
    await w.ctx.db.query(`update m1.account set status='deactivated' where id=$1`, [c2]);
    expect((await views.getCookDayView(w.m3, M4, c2, TUE)).unavailableReasons).toContain('account_inactive');
  });

  it('TC-M3-33: an invalid registration makes her unavailable until corrected', async () => {
    const c = await activeCook();
    await cooks.markRegistrationInvalid(w.m3, ops, c, 'expired');
    expect((await views.getCookDayView(w.m3, M4, c, TUE)).unavailableReasons).toContain('registration_invalid');
    await cooks.recordRegistration(w.m3, ops, c, 'FSSAI-TEST-NEW');
    expect((await views.getCookDayView(w.m3, M4, c, TUE)).available).toBe(true);
  });
});

describe('capacity, price, availability (T-M3-002, 003, 005, 018, 019)', () => {
  it('TC-M3-02 / TC-M3-04: capacity is dated and per weekday; before any value it is "not set"', async () => {
    const c = await activeCook();
    expect((await views.getCookDayView(w.m3, M4, c, TUE)).capacity).toEqual({ set: false });
    await schedule.setCapacity(w.m3, c, c, { value: 100, effectiveFrom: WED });
    await schedule.setCapacity(w.m3, c, c, { value: 60, effectiveFrom: NEXT_MON, weekdays: [0] });
    const cap = async (d: string) => (await views.getCookDayView(w.m3, M4, c, d)).capacity;
    expect(await cap(TUE)).toEqual({ set: false });
    expect(await cap(WED)).toEqual({ set: true, value: 100 });
    expect(await cap(NEXT_MON)).toEqual({ set: true, value: 60 });
    expect(await cap('2026-03-10')).toEqual({ set: true, value: 100 }); // Tuesday unaffected by the Monday-only change
  });

  it('capacity: the cook is refused after the change deadline; operations may enter it for her and it is recorded', async () => {
    const c = await activeCook();
    await rejects(schedule.setCapacity(w.m3, c, c, { value: 50, effectiveFrom: MON }), 'after_deadline'); // Monday's deadline was Sunday 18:00
    await rejects(schedule.setCapacity(w.m3, ops, c, { value: 50, effectiveFrom: '2026-03-01' }), 'start_in_past');
    // Tuesday's deadline is Monday 18:00 IST = 12:30Z; clock is 06:00Z so it is still open
    await schedule.setCapacity(w.m3, c, c, { value: 50, effectiveFrom: TUE, weekdays: [1] });
    w.clock.set('2026-03-02T13:00:00Z');
    await rejects(schedule.setCapacity(w.m3, c, c, { value: 40, effectiveFrom: TUE, weekdays: [1] }), 'after_deadline');
    await schedule.setCapacity(w.m3, ops, c, { value: 40, effectiveFrom: TUE, weekdays: [1] });
    expect((await views.getCookDayView(w.m3, M4, c, TUE)).capacity).toEqual({ set: true, value: 40 });
    const rec = await w.ctx.db.query(`select entered_by, on_behalf from m3.change_record where kind='capacity' order by id desc limit 1`);
    expect(rec.rows[0]).toEqual({ entered_by: ops, on_behalf: true });
  });

  it('TC-M3-27: a cut below the meals already allocated tells M4 and operations; the same request twice adds nothing', async () => {
    await setup({ allocations: { allocated: async () => 80 } });
    const c = await activeCook();
    await schedule.setCapacity(w.m3, c, c, { value: 50, effectiveFrom: TUE, weekdays: [1] });
    await schedule.setCapacity(w.m3, c, c, { value: 50, effectiveFrom: TUE, weekdays: [1] });
    expect((await events('CapacityReduced')).length).toBe(1);
    expect((await events('CapacityReducedAlert')).length).toBe(1);
    expect((await w.ctx.db.query(`select count(*)::int n from m3.capacity`)).rows[0].n).toBe(1);
  });

  it('TC-M3-05: price is dated, history stays, no limit on the amount, wrong currency refused, no backdating', async () => {
    const c = await activeCook();
    await schedule.setPrice(w.m3, c, c, { minor: 9000, currency: 'INR', effectiveFrom: TUE });
    await schedule.setPrice(w.m3, c, c, { minor: 99999999, currency: 'INR', effectiveFrom: NEXT_MON });
    const price = async (d: string) => (await views.getCookDayView(w.m3, M4, c, d)).price;
    expect(await price(MON)).toEqual({ set: false });
    expect(await price(WED)).toEqual({ set: true, minor: 9000, currency: 'INR' });
    expect(await price(NEXT_MON)).toMatchObject({ minor: 99999999 });
    await rejects(schedule.setPrice(w.m3, c, c, { minor: 1, currency: 'USD', effectiveFrom: TUE }), 'wrong_currency');
    await rejects(schedule.setPrice(w.m3, c, c, { minor: 1, currency: 'INR', effectiveFrom: '2026-03-01' }), 'start_in_past');
  });

  it('TC-M3-06 / TC-M3-28: unavailability is reported once; short notice alerts operations and is listed; never refused', async () => {
    const c = await activeCook();
    w.clock.set('2026-03-02T09:00:00Z'); // 14:30 in Kolkata: Tuesday starts in 9.5 hours, the test notice period is 12
    const first = await schedule.markUnavailable(w.m3, c, c, { from: TUE, to: TUE, reason: 'gas' });
    const again = await schedule.markUnavailable(w.m3, c, c, { from: TUE, to: TUE, reason: 'gas' });
    expect(first).toMatchObject({ repeat: false, shortNotice: true }); // Tuesday 00:00 IST is 12.5 hours away...
    expect(again.repeat).toBe(true);
    expect((await events('CookAvailabilityChanged')).length).toBe(1);
    expect((await views.getCookDayView(w.m3, M4, c, TUE)).unavailableReasons).toContain('unavailable');
    expect((await views.getCookDayView(w.m3, M4, c, WED)).available).toBe(true);
    await schedule.markUnavailable(w.m3, c, c, { from: '2026-03-12', to: '2026-03-13' }); // plenty of notice
    expect((await events('ShortNoticeUnavailability')).length).toBe(1);
    expect(await schedule.listShortNoticeCases(w.m3, ops)).toMatchObject([{ cook_id: c, cases: 1 }]);
    await rejects(schedule.listShortNoticeCases(w.m3, c), 'not_authorised');
  });
});

describe('permissions (T-M3-008)', () => {
  it('TC-M3-07: other cooks, customers and riders cannot change a cook\'s data', async () => {
    const c = await activeCook(), other = await activeCook('Other');
    const cust = await makeAccount(w.ctx, ['customer']), rider = await makeAccount(w.ctx, ['rider']);
    for (const who of [other, cust, rider]) {
      await rejects(menu.publishMenu(w.m3, who, c, MON, [entry(TUE)]), 'not_authorised');
      await rejects(schedule.setCapacity(w.m3, who, c, { value: 1, effectiveFrom: WED }), 'not_authorised');
      await rejects(schedule.setPrice(w.m3, who, c, { minor: 1, currency: 'INR', effectiveFrom: WED }), 'not_authorised');
      await rejects(schedule.markUnavailable(w.m3, who, c, { from: WED, to: WED }), 'not_authorised');
      await rejects(cooks.declareDiets(w.m3, who, c, ['jain']), 'not_authorised');
      await rejects(cooks.setAcceptsReplacements(w.m3, who, c, true), 'not_authorised');
      await rejects(cooks.markReady(w.m3, who, c, 'meal-x'), 'not_authorised');
    }
  });

  it('TC-M3-25 / TC-M3-26: replacement opt-in is the cook\'s; delivery areas are operations\' from the list in M1', async () => {
    const c = await activeCook();
    await cooks.setAcceptsReplacements(w.m3, c, c, true);
    expect((await views.getCookDayView(w.m3, M4, c, TUE)).acceptsReplacements).toBe(true);
    await cooks.setAcceptsReplacements(w.m3, c, c, false);
    expect((await views.getCookDayView(w.m3, M4, c, TUE)).acceptsReplacements).toBe(false);
    await rejects(cooks.assignDeliveryAreas(w.m3, c, c, ['north']), 'not_authorised');
    await rejects(cooks.assignDeliveryAreas(w.m3, ops, c, ['east']), 'unknown_area');
    await cooks.assignDeliveryAreas(w.m3, ops, c, ['north', 'south']);
    expect((await views.getCookDayView(w.m3, M4, c, TUE)).deliveryAreas).toEqual(['north', 'south']);
  });

  it('TC-M3-14: a deadline that is not set means no default; a changed value is used without code changes', async () => {
    const w2 = await freshWorld();
    await setSignInTestValues(w2.ctx); await setM3TestValues(w2.ctx, { 'm3.capacity_change_deadline': { time: '18:00', days_before: 1 } });
    await w2.ctx.db.query(`delete from m1.parameter_value where parameter='m3.menu_change_deadline'`);
    const o = await makeAccount(w2.ctx, ['operations']);
    const { cookId } = await cooks.inviteCook(w2.m3, o, { phone: '+918800000077', displayName: 'X' });
    await w2.ctx.db.query(`update m1.account set status='active' where id=$1`, [cookId]);
    await cooks.recordCookCheck(w2.m3, o, cookId, 'call'); await cooks.recordRegistration(w2.m3, o, cookId, 'N');
    await cooks.setCookStatus(w2.m3, o, cookId, 'active', 'ok');
    await menu.publishMenu(w2.m3, cookId, cookId, MON, [entry(TUE)]);
    await rejects(menu.publishMenu(w2.m3, cookId, cookId, MON, [entry(TUE, { name: 'Changed' })]), 'parameter_not_set');
  });
});

describe('diets (T-M3-006)', () => {
  it('TC-M3-10: only cooks who declared the diet are suggested; terms come from the shared list that operations extend', async () => {
    const [a, b] = [await activeCook('A'), await activeCook('B')];
    await cooks.declareDiets(w.m3, a, a, ['jain', 'vegetarian']);
    await rejects(cooks.declareDiets(w.m3, b, b, ['martian']), 'unknown_term');
    expect(await views.cooksDeclaring(w.m3, M4, ['jain'])).toEqual([a]);
    expect(await views.cooksDeclaring(w.m3, M4, ['vegan'])).toEqual([]);
    await rejects(cooks.addDietaryTerm(w.m3, a, 'martian', 'diet'), 'not_authorised');
    await cooks.addDietaryTerm(w.m3, ops, 'martian', 'diet');
    await cooks.declareDiets(w.m3, b, b, ['martian']);
    await cooks.declareDiets(w.m3, a, a, ['vegetarian']); // history kept
    expect(await views.cooksDeclaring(w.m3, M4, ['jain'])).toEqual([]);
    expect((await w.ctx.db.query(`select count(*)::int n from m3.diet_declaration where cook_id=$1`, [a])).rows[0].n).toBe(2);
  });
});

describe('menu (T-M3-004)', () => {
  it('TC-M3-01: published week is shown to customers with allergens and tags; other weeks say not yet published', async () => {
    const c = await activeCook();
    const cust = await makeAccount(w.ctx, ['customer']);
    await menu.publishMenu(w.m3, c, c, MON, [entry(TUE, { allergens: ['peanut'] }), entry(WED)]);
    const v = await views.getCookPublicView(w.m3, cust, c, TUE);
    expect(v.menuStatus).toBe('published');
    expect(v.menu![0]).toMatchObject({ day: TUE, allergens: ['peanut'], dietTags: ['vegetarian'] });
    expect((await views.getCookPublicView(w.m3, cust, c, '2026-03-20')).menuStatus).toBe('menu not yet published');
    await rejects(menu.publishMenu(w.m3, c, c, MON, [entry(TUE, { allergens: ['dust'] })]), 'unknown_term');
    await rejects(menu.publishMenu(w.m3, c, c, MON, [entry('2026-03-07')]), 'not_a_working_day');
    await rejects(menu.publishMenu(w.m3, c, c, MON, [entry(TUE), entry(TUE)]), 'invalid_menu');
  });

  it('TC-M3-21: versions are kept; a cook edits before the deadline only; operations approve later with a reason', async () => {
    const c = await activeCook();
    const v1 = await menu.publishMenu(w.m3, c, c, MON, [entry(WED)]);
    expect(await menu.publishMenu(w.m3, c, c, MON, [entry(WED)])).toMatchObject({ repeat: true, version: 1 });
    const v2 = await menu.publishMenu(w.m3, c, c, MON, [entry(WED, { name: 'Khichdi' })]); // Wednesday's deadline is Tuesday 18:00
    expect(v2.version).toBe(2);
    w.clock.set('2026-03-03T13:00:00Z');
    await rejects(menu.publishMenu(w.m3, c, c, MON, [entry(WED, { name: 'Late' })]), 'after_deadline');
    await rejects(menu.approveMenuChange(w.m3, ops, c, MON, [entry(WED, { name: 'Late' })], ''), 'reason_required');
    await rejects(menu.approveMenuChange(w.m3, c, c, MON, [entry(WED, { name: 'Late' })], 'x'), 'not_authorised');
    const v3 = await menu.approveMenuChange(w.m3, ops, c, MON, [entry(WED, { name: 'Late' })], 'ingredient shortage');
    expect(v3.version).toBe(3);
    const all = await w.ctx.db.query(`select version, reason, on_behalf from m3.menu where cook_id=$1 order by version`, [c]);
    expect(all.rows).toEqual([{ version: 1, reason: null, on_behalf: false }, { version: 2, reason: null, on_behalf: false }, { version: 3, reason: 'ingredient shortage', on_behalf: true }]);
    expect(v1.menuId).not.toBe(v3.menuId);
    await expect(w.ctx.db.query(`update m3.menu set reason='x'`)).rejects.toThrow(/append-only/);
  });

  it('TC-M3-22: an allergen change sends an urgent notice only to the customer with the restriction', async () => {
    let restricted = '';
    const asked: string[][] = [];
    await setup({ customers: { customersWithRestriction: async (_c, _d, terms) => { asked.push(terms); return [restricted]; } } });
    restricted = await makeAccount(w.ctx, ['customer']);
    const unaffected = await makeAccount(w.ctx, ['customer']);
    const c = await activeCook('Asha');
    await menu.publishMenu(w.m3, c, c, MON, [entry(WED)]);
    const res = await menu.publishMenu(w.m3, c, c, MON, [entry(WED, { allergens: ['peanut'] })]);
    expect(asked).toEqual([['peanut']]);
    expect(res.notified).toEqual([restricted]);
    const d = await w.ctx.db.query(`select r.priority, r.type, d.account_id from m8.delivery d join m8.notice_request r on r.id=d.request_id`);
    expect(d.rows).toMatchObject([{ priority: 'urgent', type: 'allergen_change', account_id: restricted }]);
    expect(d.rows.some((r) => r.account_id === unaffected)).toBe(false);
    // a name-only change is not an allergen change
    await menu.publishMenu(w.m3, c, c, MON, [entry(WED, { allergens: ['peanut'], name: 'Renamed' })]);
    expect(asked).toHaveLength(1);
  });

  it('TC-M3-23: after the publication deadline operations hear about cooks with no menu; nothing is removed', async () => {
    const [a, b] = [await activeCook('A'), await activeCook('B')];
    await menu.publishMenu(w.m3, a, a, NEXT_MON, [entry('2026-03-10')]);
    expect(await menu.checkMenusPublished(w.m3, NEXT_MON)).toEqual([]); // deadline is Friday 12:00, three days before
    w.clock.set('2026-03-06T07:00:00Z');
    expect(await menu.checkMenusPublished(w.m3, NEXT_MON)).toEqual([b]);
    await menu.checkMenusPublished(w.m3, NEXT_MON);
    expect((await events('MenuNotPublished')).length).toBe(1);
    expect((await w.ctx.db.query(`select count(*)::int n from m3.menu`)).rows[0].n).toBe(1);
    expect((await views.getCookPublicView(w.m3, await makeAccount(w.ctx, ['customer']), b, '2026-03-10')).menuStatus).toBe('menu not yet published');
  });
});

describe('views and records (T-M3-007, T-M3-009, T-M3-020, T-M3-021)', () => {
  it('TC-M3-11 / TC-M3-30: a customer sees only public fields; operations see all and the view is recorded', async () => {
    const c = await activeCook('Asha');
    await cooks.updateProfile(w.m3, c, c, { kitchenArea: 'north', pickupDetails: 'Flat 4, secret lane' });
    const cust = await makeAccount(w.ctx, ['customer']);
    const v = await views.getCookPublicView(w.m3, cust, c, TUE);
    expect(Object.keys(v).sort()).toEqual(['area', 'cookId', 'menu', 'menuStatus', 'name', 'registrationNumber']);
    expect(JSON.stringify(v)).not.toContain('secret lane');
    expect(v).toMatchObject({ name: 'Asha', area: 'north', registrationNumber: 'FSSAI-TEST-1' });
    await rejects(views.getCookPublicView(w.m3, await makeAccount(w.ctx, ['rider']), c, TUE), 'not_available');
    await rejects(views.getCookForOperations(w.m3, cust, c), 'not_authorised');
    const full = await views.getCookForOperations(w.m3, ops, c);
    expect(full.pickup_details).toBe('Flat 4, secret lane');
    expect((await w.ctx.db.query(`select record_ref from m1.access_record where kind='personal_data_view'`)).rows).toEqual([{ record_ref: `cook:${c}` }]);
  });

  it('TC-M3-12: only M2, M4, M5 and M7 read the cook-and-day view; it is read-only data', async () => {
    const c = await activeCook();
    for (const m of ['M2', 'M4', 'M5', 'M7']) expect((await views.getCookDayView(w.m3, { module: m }, c, TUE)).cookId).toBe(c);
    await rejects(views.getCookDayView(w.m3, { module: 'M6' }, c, TUE), 'caller_not_allowed');
    const v = await views.getCookDayView(w.m3, M4, c, TUE);
    expect(Object.keys(v)).toEqual(expect.arrayContaining(['status', 'available', 'capacity', 'price', 'menuEntry', 'diets', 'acceptsReplacements', 'deliveryAreas', 'rating']));
  });

  it('TC-M3-13: every change kind leaves an append-only record with who, what, when, old and new', async () => {
    const c = await activeCook();
    await schedule.setCapacity(w.m3, c, c, { value: 10, effectiveFrom: WED });
    await schedule.setCapacity(w.m3, c, c, { value: 20, effectiveFrom: WED });
    await schedule.setPrice(w.m3, c, c, { minor: 5, currency: 'INR', effectiveFrom: WED });
    await schedule.markUnavailable(w.m3, c, c, { from: '2026-03-12', to: '2026-03-12' });
    await cooks.declareDiets(w.m3, c, c, ['jain']);
    await menu.publishMenu(w.m3, c, c, MON, [entry(WED)]);
    const kinds = (await w.ctx.db.query(`select distinct kind from m3.change_record`)).rows.map((r) => r.kind);
    expect(kinds).toEqual(expect.arrayContaining(['capacity', 'price', 'unavailable', 'diets', 'menu', 'status']));
    const second = (await w.ctx.db.query(`select old_value, new_value, entered_by from m3.change_record where kind='capacity' order by id desc limit 1`)).rows[0];
    expect(second.old_value).toMatchObject({ value: 10 });
    expect(second.new_value).toMatchObject({ value: 20 });
    expect(second.entered_by).toBe(c);
    await expect(w.ctx.db.query(`update m3.change_record set kind='x'`)).rejects.toThrow(/append-only/);
    await expect(w.ctx.db.query(`delete from m3.change_record`)).rejects.toThrow(/append-only/);
  });

  it('TC-M3-32: a meal is marked ready on its own with system time; a repeat returns the first mark; no backdating or group mark exists', async () => {
    const c = await activeCook();
    const a = await cooks.markReady(w.m3, c, c, 'meal-1');
    w.clock.advanceMinutes(30);
    const again = await cooks.markReady(w.m3, c, c, 'meal-1');
    const b = await cooks.markReady(w.m3, c, c, 'meal-2');
    expect(again).toMatchObject({ repeat: true, markedAt: a.markedAt });
    expect(b.markedAt.getTime() - a.markedAt.getTime()).toBe(30 * 60000);
    expect((await events('MealReady')).length).toBe(2);
    expect(cooks.markReady.length).toBe(4); // (ctx, actor, cook, meal): no time argument
    expect('markAllReady' in cooks).toBe(false);
    const other = await activeCook('Other');
    await rejects(cooks.markReady(w.m3, other, other, 'meal-1'), 'not_your_meal');
    await expect(w.ctx.db.query(`update m3.ready_mark set marked_at=now()`)).rejects.toThrow(/append-only/);
  });
});

void roles;
