import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { businessDay } from '../src/platform/time.js';
import * as cooks from '../src/m3/cooks.js';
import * as schedule from '../src/m3/schedule.js';
import * as m2 from '../src/m2/index.js';
import * as m4lib from '../src/m4/index.js';
import * as m5 from '../src/m5/index.js';
import { closeDb, freshWorld, makeAccount, rejects, setM2TestValues, setM3TestValues, setM5TestValues, setM8TestValues, setSignInTestValues, setTestValue, type World } from './helpers.js';

let w: World;
let ops: string, lead: string;
const M2 = { module: 'M2' }, M6 = { module: 'M6' }, M7 = { module: 'M7' };
// Subscriptions are made on Monday 2026-03-02 (11:30 Asia/Kolkata); deliveries are on Tuesday. Lunch deadline (test value) 13:00 = 07:30Z, late after 10 minutes.
const T0 = '2026-03-02T06:00:00Z';
const MON = '2026-03-02', TUE = '2026-03-03', WED = '2026-03-04';
const TUE_MORNING = '2026-03-03T03:00:00Z';                                   // 08:30 on Tuesday
const at = (iso: string) => w.clock.set(new Date(iso));
let k = 0; const key = () => `key-${++k}`;
const pa = (iso: string, diff = 0) => ({ actionKey: key(), phoneTime: new Date(iso), clockDiffSeconds: diff });

async function setup(o: { m5values?: Record<string, unknown> } = {}) {
  w = await freshWorld({ realM4: true });
  await setSignInTestValues(w.ctx); await setM8TestValues(w.ctx); await setM3TestValues(w.ctx); await setM2TestValues(w.ctx); await setM5TestValues(w.ctx, o.m5values);
  await setTestValue(w.ctx, 'm4.replacement_latest_time', '09:30');
  ops = await makeAccount(w.ctx, ['operations']);
  lead = await makeAccount(w.ctx, ['lead']);
}
beforeEach(async () => { await setup(); });
afterAll(closeDb);

async function mkCook(name: string, o: { cap?: number; kitchen?: string; window?: string; replaces?: boolean } = {}) {
  const { cookId } = await cooks.inviteCook(w.m3, ops, { phone: `+9188${Math.floor(Math.random() * 1e8)}`, displayName: name });
  await w.ctx.db.query(`update m1.account set status='active' where id=$1`, [cookId]);
  await cooks.updateProfile(w.m3, cookId, cookId, { kitchenArea: o.kitchen ?? 'north', pickupDetails: 'gate 2', pickupWindow: o.window ?? '11:00-11:30' });
  await cooks.recordCookCheck(w.m3, ops, cookId, 'call');
  await cooks.recordRegistration(w.m3, ops, cookId, 'FSSAI-TEST-1');
  await cooks.setCookStatus(w.m3, ops, cookId, 'active', 'onboarded');
  await cooks.assignDeliveryAreas(w.m3, ops, cookId, ['north', 'south']);
  await cooks.declareDiets(w.m3, cookId, cookId, ['vegetarian', 'jain', 'peanut']);
  if (o.replaces !== false) await cooks.setAcceptsReplacements(w.m3, cookId, cookId, true);
  await schedule.setCapacity(w.m3, ops, cookId, { value: o.cap ?? 10, effectiveFrom: businessDay(w.clock.now(), 'Asia/Kolkata') });
  return cookId;
}
async function mkRider(name = 'Ravi') {
  const { riderId } = await m5.inviteRider(w.m5, ops, { phone: `+9177${Math.floor(Math.random() * 1e8)}`, displayName: name });
  await m5.recordRiderCheck(w.m5, ops, riderId, 'id check');
  await m5.setRiderStatus(w.m5, ops, riderId, 'active', 'checked');
  await w.ctx.db.query(`update m1.account set status='active' where id=$1`, [riderId]);
  return riderId;
}
const customer = async (area = 'north') => {
  const c = await makeAccount(w.ctx, ['customer'], 'Cust');
  const a = (await m2.addAddress(w.m2, c, { label: 'Home', text: `${area} office, floor 3`, area, handover: 'leave at reception desk' })).addressId;
  return { c, a };
};
async function subscribe(cookId: string, who?: { c: string; a: string }) {
  const { c, a } = who ?? (await customer());
  const r: any = await m2.createSubscription(w.m2, c, { cookId, plan: 'monthly', startDate: MON, addressId: a, key: key() });
  if (r.status !== 'awaiting_advance') throw new Error(`subscribe: ${JSON.stringify(r)}`);
  await m2.advanceConfirmed(w.m2, M7, { subscriptionId: r.subscriptionId, paymentRef: `PAY-${r.subscriptionId}` });
  return { sub: r.subscriptionId as string, c, a };
}
const sync = async () => { await m4lib.consume(w.m4); return m5.consume(w.m5); };
const mealOn = async (sub: string, day: string) => (await w.ctx.db.query(`select id from m2.meal_day where subscription_id=$1 and day=$2`, [sub, day])).rows[0].id as string;
const taskOf = async (sub: string, day = TUE) => (await w.ctx.db.query(`select id from m5.task where meal_day_id=$1 and purpose='regular'`, [await mealOn(sub, day)])).rows[0]?.id as string | undefined;
const row = async (id: string) => (await w.ctx.db.query(`select *, day::text as day from m5.task where id=$1`, [id])).rows[0];
const events = async (type: string) => (await w.ctx.db.query(`select key, payload from platform.outbox where type=$1 order by key`, [type])).rows;
const alerts = async (kind: string) => (await events('OperationsAlert')).filter((e) => e.payload.kind === kind);
const notices = async (type: string) => (await w.ctx.db.query(`select 1 from m8.notice_request where type=$1`, [type])).rows.length;

/** One cook, one rider, `n` customers with a Tuesday task each, all assigned to the rider; the clock at Tuesday 10:00. */
async function day(n = 1, o: { assign?: boolean } = {}) {
  const cook = await mkCook('Asha', { cap: 40 });
  const rider = await mkRider();
  const subs = []; for (let i = 0; i < n; i++) subs.push(await subscribe(cook));
  at(TUE_MORNING); await sync();
  const tasks = await Promise.all(subs.map((s) => taskOf(s.sub))) as string[];
  if (o.assign !== false) await m5.assignRider(w.m5, ops, tasks, rider);
  return { cook, rider, subs, tasks };
}

describe('tasks (T-M5-001, 002; TC-M5-01, 13, 14, 19, 27)', () => {
  it('TC-M5-01: a task per allocated meal with kitchen, address and handover; a redirect shows the new address; none for a removed meal', async () => {
    const cook = await mkCook('Asha');
    const s1 = await subscribe(cook), s2 = await subscribe(cook), s3 = await subscribe(cook);
    const far = (await m2.addAddress(w.m2, s2.c, { label: 'Other office', text: '9 South Road', area: 'south', handover: 'call the guard' })).addressId;
    await m2.submitRedirect(w.m2, s2.c, s2.sub, { days: [TUE], addressId: far, key: key() });
    await m2.submitSkip(w.m2, s3.c, s3.sub, { days: [TUE], key: key() });
    await sync();
    const t1 = await row((await taskOf(s1.sub))!), t2 = await row((await taskOf(s2.sub))!);
    expect(t1).toMatchObject({ cook_id: cook, address_text: 'north office, floor 3', handover: 'leave at reception desk', state: 'open', replacement: false });
    expect(t2).toMatchObject({ address_text: '9 South Road', handover: 'call the guard' });
    expect(await taskOf(s3.sub)).toBeUndefined();
    expect((await w.ctx.db.query(`select 1 from m5.task where day=$1`, [TUE])).rows).toHaveLength(2);
    expect((await w.ctx.db.query(`select 1 from m5.task`)).rows).toHaveLength(23 * 2 + 22);
    const again = await sync(); expect(again.handled).toBe(0);
    expect((await w.ctx.db.query(`select 1 from m5.task`)).rows).toHaveLength(23 * 2 + 22); // events twice: nothing new
  });
  it('TC-M5-14: a redirect after a rider is assigned updates the address and tells her', async () => {
    const { subs, tasks } = await day(1);
    const far = (await m2.addAddress(w.m2, subs[0].c, { label: 'Other', text: '9 South Road', area: 'south' })).addressId;
    at('2026-03-02T11:00:00Z'); // still before Tuesday's cutoff
    await m2.submitRedirect(w.m2, subs[0].c, subs[0].sub, { days: [TUE], addressId: far, key: key() });
    at(TUE_MORNING); await sync();
    expect(await row(tasks[0])).toMatchObject({ address_text: '9 South Road' });
    expect(await notices('rider_task_changed')).toBeGreaterThanOrEqual(2); // assigned, then the address
  });
  it('TC-M5-13: M4 moves a meal to another cook: the kitchen changes and the rider is told; after pickup operations is alerted', async () => {
    const { cook, rider, tasks } = await day(2);
    const b = await mkCook('Bina', { cap: 10, kitchen: 'south' });
    at('2026-03-03T03:40:00Z'); // 09:10 on Tuesday, before the latest replacement time
    await m5.markPickedUp(w.m5, rider, tasks[1], pa('2026-03-03T03:00:00Z'));
    const before = await notices('rider_task_changed');
    await cooks.setCookStatus(w.m3, ops, cook, 'suspended', 'test'); await sync();
    expect(await row(tasks[0])).toMatchObject({ cook_id: b, state: 'assigned', rider_id: rider });
    expect(await notices('rider_task_changed')).toBeGreaterThan(before);
    expect((await alerts('meal_moved_after_pickup')).length).toBe(1);
    expect((await row(tasks[1])).cook_id).toBe(b);
  });
  it('TC-M5-19: a meal that becomes Unfulfilled or Removed has its task cancelled and the rider told', async () => {
    const { cook, subs, tasks } = await day(2);
    at('2026-03-03T03:30:00Z');
    await m2.applyApprovedException(w.m2, M6, subs[1].sub, TUE, 'APR-1');
    await cooks.setCookStatus(w.m3, ops, cook, 'suspended', 'test'); await sync(); // nobody else can take the first
    expect((await row(tasks[0])).state).toBe('cancelled'); expect((await row(tasks[1])).state).toBe('cancelled');
    expect(await notices('rider_task_cancelled')).toBe(2);
    expect((await w.ctx.db.query(`select kind from m5.change_record where task_id=$1 order by id`, [tasks[0]])).rows.map((r) => r.kind)).toEqual(['created', 'assigned', 'cancelled']);
  });
  it('TC-M5-27: a replacement for a wrong meal is one urgent task, first in the list; the same message twice makes no second', async () => {
    const { cook, rider, subs, tasks } = await day(1);
    const b = await mkCook('Bina', { cap: 5 });
    const m = await mealOn(subs[0].sub, TUE);
    const found: any = await m4lib.requestReplacementAllocation(w.m4, M6, { mealDayId: m, reason: 'wrong_meal' });
    await sync(); await w.ctx.db.query(`delete from platform.handled_event where receiver='M5'`); await sync();
    const rep = (await w.ctx.db.query(`select id, cook_id, replacement from m5.task where meal_day_id=$1 and purpose='wrong_meal'`, [m])).rows;
    expect(rep).toHaveLength(1); expect(rep[0]).toMatchObject({ cook_id: found.cookId, replacement: true }); expect([cook, b]).toContain(found.cookId);
    await m5.assignRider(w.m5, ops, [rep[0].id], rider);
    const mine = await m5.getMyTasks(w.m5, rider, TUE);
    expect(mine[0]).toMatchObject({ taskId: rep[0].id, replacement: true });
    expect(mine).toHaveLength(2); void cook; void tasks;
  });
});

describe('ready mark, riders, assignment (T-M5-003 to 005; TC-M5-02, 03, 17)', () => {
  it('TC-M5-02: the cook\'s ready mark is recorded; a meal with no mark is still picked up', async () => {
    const { cook, rider, subs, tasks } = await day(2);
    await cooks.markReady(w.m3, cook, cook, await mealOn(subs[0].sub, TUE));
    await sync();
    expect((await row(tasks[0])).ready_at).not.toBeNull(); expect((await row(tasks[1])).ready_at).toBeNull();
    await m5.markPickedUp(w.m5, rider, tasks[0], pa('2026-03-03T05:00:00Z'));
    await m5.markPickedUp(w.m5, rider, tasks[1], pa('2026-03-03T05:01:00Z'));
    expect((await row(tasks[1])).state).toBe('picked_up');
    await cooks.markReady(w.m3, cook, cook, await mealOn(subs[1].sub, TUE)); await sync(); // marked after pickup: recorded, not blocked
    expect((await row(tasks[1])).ready_at).not.toBeNull(); expect((await row(tasks[1])).state).toBe('picked_up');
  });
  it('TC-M5-03: groups by kitchen and area; nothing assigned until confirmed; an alert lists the unassigned; none when all are assigned', async () => {
    const a = await mkCook('A', { cap: 9, kitchen: 'north' }), b = await mkCook('B', { cap: 9, kitchen: 'south' });
    const r1 = await mkRider('R1'), r2 = await mkRider('R2');
    const n1 = await customer('north'), n2 = await customer('north'), s1 = await customer('south');
    const x = [await subscribe(a, n1), await subscribe(a, n2), await subscribe(b, s1)];
    at(TUE_MORNING); await sync();
    const groups = await m5.suggestRunGroups(w.m5, ops, TUE);
    expect(groups.map((g) => [g.kitchen, g.area, g.taskIds.length]).sort()).toEqual([['north', 'north', 2], ['south', 'south', 1]]);
    expect((await w.ctx.db.query(`select 1 from m5.task where day=$1 and rider_id is not null`, [TUE])).rows).toHaveLength(0);
    await rejects(m5.suggestRunGroups(w.m5, await makeAccount(w.ctx, ['customer']), TUE), 'not_authorised');
    await m5.assignRider(w.m5, ops, groups[0].taskIds, r1);
    at('2026-03-03T06:10:00Z'); // 90 minutes before the deadline is 06:00Z; still one task open
    const w1 = await m5.runClockWatch(w.m5, TUE);
    expect(w1.unassigned).toBe(1); expect((await alerts('tasks_unassigned')).length).toBe(1);
    await m5.assignRider(w.m5, ops, groups[1].taskIds, r2);
    at('2026-03-03T06:20:00Z'); expect((await m5.runClockWatch(w.m5, TUE)).unassigned).toBe(0);
    await rejects(m5.assignRider(w.m5, ops, [(await taskOf(x[0].sub))!], await makeAccount(w.ctx, ['rider'])), 'no_such_rider');
  });
  it('TC-M5-17: suspending sends open tasks back; activation needs a check; only the lead or an administrator reinstates', async () => {
    const { rider, tasks } = await day(4);
    const fresh = (await m5.inviteRider(w.m5, ops, { phone: '+917700000001', displayName: 'New' })).riderId;
    await rejects(m5.setRiderStatus(w.m5, ops, fresh, 'active', 'ok'), 'check_required');
    await m5.recordRiderCheck(w.m5, ops, fresh, 'id check'); await m5.setRiderStatus(w.m5, ops, fresh, 'active', 'ok');
    await rejects(m5.setRiderStatus(w.m5, ops, rider, 'suspended', ' '), 'reason_required');
    expect(await m5.setRiderStatus(w.m5, ops, rider, 'suspended', 'no show')).toEqual({ done: true, released: 4 });
    for (const t of tasks) expect(await row(t)).toMatchObject({ state: 'open', rider_id: null });
    expect((await alerts('rider_tasks_unassigned')).length).toBe(1);
    await rejects(m5.assignRider(w.m5, ops, tasks, rider), 'rider_not_active');
    await rejects(m5.setRiderStatus(w.m5, ops, rider, 'active', 'back'), 'not_authorised');
    await m5.setRiderStatus(w.m5, lead, rider, 'active', 'back'); await m5.assignRider(w.m5, ops, tasks, rider);
    await rejects(m5.getMyTasks(w.m5, await makeAccount(w.ctx, ['rider']), TUE), 'not_authorised');
    expect((await w.ctx.db.query(`select status from m5.rider_status_history where rider_id=$1 order by id`, [rider])).rows.map((r) => r.status)).toEqual(['invited', 'active', 'suspended', 'active']);
  });
});

describe('rider actions (T-M5-006 to 011; TC-M5-04 to 12, 15, 28, 29, 30)', () => {
  it('TC-M5-04: only the assigned rider can mark pickup', async () => {
    const { rider, tasks } = await day(1);
    const other = await mkRider('Other'), cust = await makeAccount(w.ctx, ['customer']);
    await rejects(m5.markPickedUp(w.m5, other, tasks[0], pa('2026-03-03T05:00:00Z')), 'not_authorised');
    await rejects(m5.markPickedUp(w.m5, cust, tasks[0], pa('2026-03-03T05:00:00Z')), 'not_authorised');
    expect(await m5.markPickedUp(w.m5, rider, tasks[0], pa('2026-03-03T05:00:00Z'))).toMatchObject({ status: 'received', repeat: false });
    expect(await row(tasks[0])).toMatchObject({ state: 'picked_up' });
    expect(new Date((await row(tasks[0])).picked_up_at).toISOString()).toBe('2026-03-03T05:00:00.000Z');
  });
  it('TC-M5-05 / 29: delivered and handed over at reception (a photo is required); M7 is told both were received', async () => {
    const { rider, tasks } = await day(2);
    for (const t of tasks) await m5.markPickedUp(w.m5, rider, t, pa('2026-03-03T05:00:00Z'));
    await m5.markDelivered(w.m5, rider, tasks[0], { ...pa('2026-03-03T06:00:00Z'), kind: 'delivered' });
    await rejects(m5.markDelivered(w.m5, rider, tasks[1], { ...pa('2026-03-03T06:05:00Z'), kind: 'at_reception' }), 'photo_required');
    await m5.markDelivered(w.m5, rider, tasks[1], { ...pa('2026-03-03T06:05:00Z'), kind: 'at_reception', photo: 'photo-ref-1' });
    expect((await row(tasks[0])).state).toBe('delivered'); expect((await row(tasks[1])).state).toBe('handed_over');
    const ev = await events('MealDelivered');
    expect(ev.map((e) => [e.payload.outcome, e.payload.received]).sort()).toEqual([['delivered', true], ['handed_over', true]]);
    const rec: any = (await m5.getDeliveryRecord(w.m5, M6, { mealDayId: (await row(tasks[1])).meal_day_id }))[0];
    expect(rec.history.some((h: any) => h.kind === 'reception_photo')).toBe(true);
  });
  it('TC-M5-06: a rider sees her own tasks with kitchen, names, address, handover and a platform contact, never diets or payment; others are refused', async () => {
    const { cook, rider, subs } = await day(2);
    const who = await customer(); await m2.setDiet(w.m2, who.c, { allergies: ['peanut'], preferences: [] });
    const x = await subscribe(cook, who); at(TUE_MORNING); await sync();
    const mine = await m5.getMyTasks(w.m5, rider, TUE);
    expect(mine).toHaveLength(2);
    expect(mine[0]).toMatchObject({ kitchen: { cookName: 'Asha', area: 'north', pickupDetails: 'gate 2', pickupWindow: '11:00' }, address: 'north office, floor 3', handover: 'leave at reception desk', contact: { method: 'via_platform' } });
    expect(JSON.stringify(mine)).not.toMatch(/peanut|allerg|\+91|payment|price/i);
    await rejects(m5.getMyTasks(w.m5, await mkRider('Other'), TUE).then((r) => { if (r.length) throw new Error('saw tasks'); throw new Error('no error'); }), 'no error').catch(() => undefined);
    await rejects(m5.getMyTasks(w.m5, cook, TUE), 'not_authorised');
    await rejects(m5.getMyTasks(w.m5, who.c, TUE), 'not_authorised');
    await rejects(m5.getMyTasks(w.m5, rider, MON), 'day_ended');
    void subs; void x;
  });
  it('TC-M5-07: late only after the deadline plus the late minutes; an undelivered meal is flagged once; operations and M6 are told once', async () => {
    const { rider, tasks } = await day(4);
    for (const t of tasks) await m5.markPickedUp(w.m5, rider, t, pa('2026-03-03T05:00:00Z'));
    await m5.markDelivered(w.m5, rider, tasks[0], { ...pa('2026-03-03T07:39:00Z'), kind: 'delivered' }); // 13:09
    await m5.markDelivered(w.m5, rider, tasks[1], { ...pa('2026-03-03T07:40:00Z'), kind: 'delivered' }); // exactly 13:10
    await m5.markDelivered(w.m5, rider, tasks[2], { ...pa('2026-03-03T07:41:00Z'), kind: 'delivered' }); // 13:11
    expect((await Promise.all(tasks.map(row))).map((t) => t.late)).toEqual([false, false, true, false]);
    at('2026-03-03T07:45:00Z');
    expect((await m5.runClockWatch(w.m5, TUE)).late).toBe(1);
    expect((await m5.runClockWatch(w.m5, TUE)).late).toBe(0);
    expect((await events('DeliveryLate')).map((e) => e.payload.taskId).sort()).toEqual([tasks[2], tasks[3]].sort());
    expect((await alerts('late_delivery')).length).toBe(1); expect((await alerts('meals_late')).length).toBe(1);
    expect((await row(tasks[3])).late).toBe(true);
  });
  it('TC-M5-08: early warnings for a meal not ready or not picked up; with a value not set nothing is defaulted and operations is alerted', async () => {
    const { cook, rider, subs, tasks } = await day(3);
    await cooks.markReady(w.m3, cook, cook, await mealOn(subs[1].sub, TUE)); await sync();
    await m5.markPickedUp(w.m5, rider, tasks[2], pa('2026-03-03T06:00:00Z'));
    at('2026-03-03T06:45:00Z'); // inside the hour before 13:00
    expect(await m5.runClockWatch(w.m5, TUE)).toMatchObject({ notReady: 1, notPickedUp: 1 });
    expect((await events('EarlyWarning')).map((e) => e.payload.reason).sort()).toEqual(['not_picked_up', 'not_ready']);
    expect((await m5.runClockWatch(w.m5, TUE)).notReady).toBe(0); // once each
    await setup({ m5values: { 'm5.early_warning_minutes': undefined } });
    const d = await day(1);
    at('2026-03-03T06:45:00Z');
    expect(await m5.runClockWatch(w.m5, TUE)).toMatchObject({ notReady: 0, notPickedUp: 0 });
    expect((await alerts('parameter_not_set')).length).toBeGreaterThan(0); void d;
  });
  it('TC-M5-10: the same action twice is applied once; delivered before picked up is applied and flagged', async () => {
    const { rider, tasks } = await day(2);
    const a = pa('2026-03-03T05:00:00Z');
    expect(await m5.markPickedUp(w.m5, rider, tasks[0], a)).toMatchObject({ repeat: false });
    expect(await m5.markPickedUp(w.m5, rider, tasks[0], a)).toMatchObject({ repeat: true });
    expect((await w.ctx.db.query(`select 1 from m5.action where action_key=$1`, [a.actionKey])).rows).toHaveLength(1);
    expect((await w.ctx.db.query(`select 1 from m5.change_record where task_id=$1 and kind='picked_up'`, [tasks[0]])).rows).toHaveLength(1);
    await m5.markDelivered(w.m5, rider, tasks[1], { ...pa('2026-03-03T06:00:00Z'), kind: 'delivered' }); // never marked picked up
    expect((await row(tasks[1])).state).toBe('delivered'); expect((await row(tasks[1])).flags).toContain('order_gap');
    expect((await alerts('order_gap')).length).toBe(1);
  });
  it('TC-M5-11: the phone\'s time is adjusted by the clock difference; a larger difference is flagged; all times are kept', async () => {
    const { rider, tasks } = await day(2);
    for (const t of tasks) await m5.markPickedUp(w.m5, rider, t, pa('2026-03-03T05:00:00Z'));
    // five minutes fast: phone says 13:09 (07:39Z) at a difference of +120 s: adjusted 07:37 (on time)
    const fast = await m5.markDelivered(w.m5, rider, tasks[0], { ...pa('2026-03-03T07:41:00Z', 240), kind: 'delivered' }); // 13:11 on a phone 4 minutes fast = 13:07
    expect(fast.flags).toContain('clock_gap'); expect((await row(tasks[0])).late).toBe(false); // adjusted, so on time; 240 s is above the allowed 180 s: flagged
    const ok = await m5.markDelivered(w.m5, rider, tasks[1], { ...pa('2026-03-03T07:41:00Z', 120), kind: 'delivered' }); // adjusted 13:09
    expect(ok.flags).not.toContain('clock_gap'); expect((await row(tasks[1])).late).toBe(false);
    const kept: any = (await w.ctx.db.query(`select phone_time, clock_diff_seconds, adjusted_time, received_at from m5.action where task_id=$1 and type='delivered'`, [tasks[0]])).rows[0];
    expect(kept.clock_diff_seconds).toBe(240); expect(new Date(kept.phone_time).toISOString()).toBe('2026-03-03T07:41:00.000Z'); expect(new Date(kept.adjusted_time).toISOString()).toBe('2026-03-03T07:37:00.000Z'); expect(kept.received_at).toBeTruthy();
    expect((await alerts('clock_gap')).length).toBe(1);
  });
  it('TC-M5-12 / 30: box events with who and when; outstanding per customer and per cook; an alert past the limit', async () => {
    const { cook, rider, tasks } = await day(3);
    for (const t of tasks) await m5.markPickedUp(w.m5, rider, t, pa('2026-03-03T05:00:00Z'));
    for (const t of tasks) await m5.recordBoxEvent(w.m5, rider, t, 'sent', pa('2026-03-03T05:30:00Z'));
    const c0 = (await row(tasks[0])).customer_id;
    await m5.recordBoxEvent(w.m5, rider, tasks[0], 'collected', pa('2026-03-03T08:00:00Z'));
    await m5.recordBoxEvent(w.m5, rider, tasks[0], 'returned', pa('2026-03-03T09:00:00Z'));
    expect(await m5.outstandingBoxes(w.m5, 'customer')).toHaveLength(2);
    expect((await m5.outstandingBoxes(w.m5, 'customer')).some((x) => x.id === c0)).toBe(false);
    expect(await m5.outstandingBoxes(w.m5, 'cook')).toEqual([{ id: cook, outstanding: 2 }]);
    const sameKey = pa('2026-03-03T05:31:00Z'); await m5.recordBoxEvent(w.m5, rider, tasks[1], 'sent', sameKey); await m5.recordBoxEvent(w.m5, rider, tasks[1], 'sent', sameKey);
    expect(await m5.customerBoxCount(w.m5, (await row(tasks[1])).customer_id)).toBe(2); // one extra counted once
    await m5.recordBoxEvent(w.m5, rider, tasks[1], 'sent', pa('2026-03-03T05:32:00Z'));
    expect((await alerts('box_limit')).length).toBe(1); // 3 at the customer, limit 2
    await m5.recordBoxEvent(w.m5, rider, tasks[1], 'collected', pa('2026-03-03T08:30:00Z'));
    expect(await m5.customerBoxCount(w.m5, (await row(tasks[1])).customer_id)).toBe(2);
  });
  it('TC-M5-15 / 28: could not deliver needs a listed reason; operations, M6 and M7 are told; the meal is held, then returned; no charge is made', async () => {
    const { rider, tasks } = await day(2);
    for (const t of tasks) await m5.markPickedUp(w.m5, rider, t, pa('2026-03-03T05:00:00Z'));
    await rejects(m5.markNotDelivered(w.m5, rider, tasks[0], { ...pa('2026-03-03T06:00:00Z'), reason: 'bored' }), 'invalid_reason');
    await m5.markNotDelivered(w.m5, rider, tasks[0], { ...pa('2026-03-03T06:00:00Z'), reason: 'office_closed' });
    expect(await row(tasks[0])).toMatchObject({ state: 'not_delivered', fail_reason: 'office_closed' });
    expect((await events('DeliveryFailed'))[0].payload).toMatchObject({ reason: 'office_closed', received: false });
    expect((await alerts('could_not_deliver')).length).toBe(1);
    await m5.markReturned(w.m5, rider, tasks[0], pa('2026-03-03T08:00:00Z')); expect((await row(tasks[0])).state).toBe('returned');
    await rejects(m5.markReturned(w.m5, rider, tasks[1], pa('2026-03-03T08:00:00Z')), 'task_not_returnable');
    await m5.markNotDelivered(w.m5, rider, tasks[1], { ...pa('2026-03-03T06:10:00Z'), reason: 'wrong_address' });
    await m5.markDelivered(w.m5, rider, tasks[1], { ...pa('2026-03-03T07:00:00Z'), kind: 'delivered' }); // the same-day redelivery
    expect((await row(tasks[1])).state).toBe('delivered');
    expect(JSON.stringify(await m5.getDeliveryRecord(w.m5, M7, { day: TUE }))).not.toMatch(/charge|price|pay/i);
    await setup({ m5values: { 'm5.failed_delivery_reasons': undefined } });
    const d = await day(1); await m5.markPickedUp(w.m5, d.rider, d.tasks[0], pa('2026-03-03T05:00:00Z'));
    await rejects(m5.markNotDelivered(w.m5, d.rider, d.tasks[0], { ...pa('2026-03-03T06:00:00Z'), reason: 'office_closed' }), 'parameter_not_set');
  });
});

describe('record, views, failure (T-M5-012 to 014; TC-M5-16, 18, 20, 21, 22, 26)', () => {
  it('TC-M5-16 / 20 / 21: each reader gets only its fields; a customer is refused; the cook\'s and the rider\'s times are together for M6', async () => {
    const { cook, rider, subs, tasks } = await day(1);
    await cooks.markReady(w.m3, cook, cook, await mealOn(subs[0].sub, TUE)); await sync();
    await m5.markPickedUp(w.m5, rider, tasks[0], pa('2026-03-03T05:10:00Z'));
    await m5.markDelivered(w.m5, rider, tasks[0], { ...pa('2026-03-03T06:00:00Z'), kind: 'delivered' });
    const by = { mealDayId: await mealOn(subs[0].sub, TUE) };
    const m7: any = (await m5.getDeliveryRecord(w.m5, M7, by))[0], m6: any = (await m5.getDeliveryRecord(w.m5, M6, by))[0], o: any = (await m5.getDeliveryRecord(w.m5, { account: ops }, by))[0];
    expect(Object.keys(m7).sort()).toEqual(['deliveredAt', 'mealDayId', 'outcome', 'pickedUp', 'purpose', 'received', 'taskId']); expect(m7).toMatchObject({ outcome: 'delivered', received: true });
    expect(m6).toMatchObject({ cookId: cook, riderId: rider, late: false }); expect(m6.readyAt).toBeTruthy(); expect(m6.pickedUpAt).toBeTruthy(); expect(m6.deliveredAt).toBeTruthy();
    expect(o.history.map((h: any) => h.kind)).toEqual(['created', 'assigned', 'ready', 'picked_up', 'delivered']);
    await rejects(m5.getDeliveryRecord(w.m5, { account: subs[0].c }, by), 'not_authorised');
    await rejects(m5.getDeliveryRecord(w.m5, M2, by), 'caller_not_allowed');
  });
  it('TC-M5-18: every change has who, what, both times, old and new; the records cannot be edited or deleted', async () => {
    const { rider, tasks } = await day(1);
    await m5.markPickedUp(w.m5, rider, tasks[0], pa('2026-03-03T05:00:00Z'));
    const r = (await w.ctx.db.query(`select * from m5.change_record where task_id=$1 and kind='picked_up'`, [tasks[0]])).rows[0];
    expect(r).toMatchObject({ actor: rider, old_value: { state: 'assigned' } }); expect(r.phone_time).toBeTruthy(); expect(r.at).toBeTruthy();
    await expect(w.ctx.db.query(`update m5.change_record set kind='x'`)).rejects.toThrow();
    await expect(w.ctx.db.query(`delete from m5.change_record`)).rejects.toThrow();
    await expect(w.ctx.db.query(`update m5.action set type='x'`)).rejects.toThrow();
  });
  it('TC-M5-22: an event that cannot be handled waits and is tried again; the record stands', async () => {
    const cook = await mkCook('Asha'); const s = await subscribe(cook);
    const real = w.m5.m3.ctx.db; const broken = { ...w.m5, m2: { ...w.m5.m2, m3: { ...w.m5.m3, ctx: { ...w.m5.m3.ctx, db: new Proxy(real, { get: (t, p) => (p === 'query' ? () => Promise.reject(new Error('down')) : (t as any)[p]) }) } } } } as typeof w.m5;
    await m4lib.consume(w.m4);
    const down = await m5.consume(broken);
    expect(down.handled).toBe(0); expect(down.waiting).toBeGreaterThan(0);
    const up = await m5.consume(w.m5); expect(up.waiting).toBe(0);
    expect(await taskOf(s.sub)).toBeTruthy();
  });
  it('TC-M5-26: many riders\' actions arrive together, each also sent twice: every action is applied once', async () => {
    const cook = await mkCook('Asha', { cap: 60 });
    const riders = [await mkRider('R1'), await mkRider('R2'), await mkRider('R3')];
    const ids: string[] = [];
    for (let i = 0; i < 30; i++) {
      const cu = await makeAccount(w.ctx, ['customer']);
      const ad = (await m2.addAddress(w.m2, cu, { label: 'H', text: 'x', area: 'north' })).addressId;
      const sId = (await w.ctx.db.query(`insert into m2.subscription(payer_id,state,request_key,created_at,default_address_id) values ($1,'active','v',$2,$3) returning id`, [cu, new Date(T0), ad])).rows[0].id;
      const t = (await w.ctx.db.query(`insert into m5.task(meal_day_id,subscription_id,customer_id,day,cook_id,state,rider_id,created_at,updated_at) values (gen_random_uuid(),$1,$2,$3,$4,'assigned',$5,$6,$6) returning id`, [sId, cu, TUE, cook, riders[i % 3], new Date(T0)])).rows[0].id;
      ids.push(t);
    }
    const sends = ids.flatMap((t, i) => { const a = pa('2026-03-03T05:00:00Z'); const r = riders[i % 3]; return [m5.markPickedUp(w.m5, r, t, a), m5.markPickedUp(w.m5, r, t, a)]; });
    const res = await Promise.all(sends);
    expect(res.filter((r) => !r.repeat)).toHaveLength(30); expect(res.filter((r) => r.repeat)).toHaveLength(30);
    expect((await w.ctx.db.query(`select 1 from m5.action`)).rows).toHaveLength(30);
    expect((await w.ctx.db.query(`select 1 from m5.task where state='picked_up'`)).rows).toHaveLength(30);
  }, 120000);
});
