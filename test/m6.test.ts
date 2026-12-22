import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { businessDay } from '../src/platform/time.js';
import { emit } from '../src/platform/events.js';
import * as cooks from '../src/m3/cooks.js';
import * as schedule from '../src/m3/schedule.js';
import * as m2 from '../src/m2/index.js';
import * as m4lib from '../src/m4/index.js';
import * as m5 from '../src/m5/index.js';
import * as m6 from '../src/m6/index.js';
import { closeDb, freshWorld, makeAccount, rejects, setM2TestValues, setM3TestValues, setM5TestValues, setM6TestValues, setM8TestValues, setSignInTestValues, setTestValue, type World } from './helpers.js';

let w: World;
let ops: string, ops2: string, lead: string, admin: string;
const M2 = { module: 'M2' }, M7 = { module: 'M7' };
// Subscriptions are made on Monday 2026-03-02; deliveries are on Tuesday. Lunch deadline (test value) 13:00 = 07:30Z; the replacement limit is 09:30 = 04:00Z.
const MON = '2026-03-02', TUE = '2026-03-03', WED = '2026-03-04';
const TUE_MORNING = '2026-03-03T03:00:00Z';   // 08:30 Tuesday
const TUE_NOON = '2026-03-03T07:00:00Z';      // 12:30 Tuesday, after the replacement limit
const at = (iso: string) => w.clock.set(new Date(iso));
let k = 0; const key = () => `key-${++k}`;
const pa = (iso: string) => ({ actionKey: key(), phoneTime: new Date(iso), clockDiffSeconds: 0 });
const m7 = () => w.m6.m7 as m6.LocalM7;

async function setup(o: { m6values?: Record<string, unknown> } = {}) {
  w = await freshWorld({ realM4: true, localM7: true });
  await setSignInTestValues(w.ctx); await setM8TestValues(w.ctx); await setM3TestValues(w.ctx); await setM2TestValues(w.ctx); await setM5TestValues(w.ctx); await setM6TestValues(w.ctx, o.m6values);
  await setTestValue(w.ctx, 'm4.replacement_latest_time', '09:30');
  ops = await makeAccount(w.ctx, ['operations']); ops2 = await makeAccount(w.ctx, ['operations']);
  lead = await makeAccount(w.ctx, ['lead']); admin = await makeAccount(w.ctx, ['administrator']);
}
beforeEach(async () => { await setup(); });
afterAll(closeDb);

async function mkCook(name: string, o: { cap?: number } = {}) {
  const { cookId } = await cooks.inviteCook(w.m3, ops, { phone: `+9188${Math.floor(Math.random() * 1e8)}`, displayName: name });
  await w.ctx.db.query(`update m1.account set status='active' where id=$1`, [cookId]);
  await cooks.updateProfile(w.m3, cookId, cookId, { kitchenArea: 'north', pickupDetails: 'gate 2', pickupWindow: '11:00-11:30' });
  await cooks.recordCookCheck(w.m3, ops, cookId, 'call'); await cooks.recordRegistration(w.m3, ops, cookId, 'FSSAI-TEST-1');
  await cooks.setCookStatus(w.m3, ops, cookId, 'active', 'onboarded');
  await cooks.assignDeliveryAreas(w.m3, ops, cookId, ['north', 'south']);
  await cooks.declareDiets(w.m3, cookId, cookId, ['vegetarian', 'jain', 'peanut']);
  await cooks.setAcceptsReplacements(w.m3, cookId, cookId, true);
  await schedule.setCapacity(w.m3, ops, cookId, { value: o.cap ?? 10, effectiveFrom: businessDay(w.clock.now(), 'Asia/Kolkata') });
  return cookId;
}
async function mkRider() {
  const { riderId } = await m5.inviteRider(w.m5, ops, { phone: `+9177${Math.floor(Math.random() * 1e8)}`, displayName: 'Ravi' });
  await m5.recordRiderCheck(w.m5, ops, riderId, 'id check'); await m5.setRiderStatus(w.m5, ops, riderId, 'active', 'checked');
  await w.ctx.db.query(`update m1.account set status='active' where id=$1`, [riderId]);
  return riderId;
}
async function subscribe(cookId: string) {
  const c = await makeAccount(w.ctx, ['customer'], 'Cust');
  const a = (await m2.addAddress(w.m2, c, { label: 'Home', text: 'north office, floor 3', area: 'north', handover: 'leave at reception desk' })).addressId;
  const r: any = await m2.createSubscription(w.m2, c, { cookId, plan: 'monthly', startDate: MON, addressId: a, key: key() });
  if (r.status !== 'awaiting_advance') throw new Error(`subscribe: ${JSON.stringify(r)}`);
  await m2.advanceConfirmed(w.m2, M7, { subscriptionId: r.subscriptionId, paymentRef: `PAY-${r.subscriptionId}` });
  return { sub: r.subscriptionId as string, c };
}
const sync = async () => { await m4lib.consume(w.m4); return m5.consume(w.m5); };
const mealOn = async (sub: string, day: string) => (await w.ctx.db.query(`select id from m2.meal_day where subscription_id=$1 and day=$2`, [sub, day])).rows[0].id as string;
const taskOf = async (sub: string) => (await w.ctx.db.query(`select id from m5.task where meal_day_id=$1 and purpose='regular'`, [await mealOn(sub, TUE)])).rows[0].id as string;
const noticeCount = async (type: string) => (await w.ctx.db.query(`select 1 from m8.notice_request where type=$1`, [type])).rows.length;
const received = (kind: string) => m7().received.filter((m) => m.kind === kind);

/** `n` customers of one cook, all delivered by one rider on Tuesday at 11:30 (06:00Z); the clock ends at 12:30. */
async function delivered(n = 1, cap = 40) {
  const cook = await mkCook('Asha', { cap }); const rider = await mkRider();
  const subs = []; for (let i = 0; i < n; i++) subs.push(await subscribe(cook));
  at(TUE_MORNING); await sync();
  const tasks = await Promise.all(subs.map((s) => taskOf(s.sub)));
  await m5.assignRider(w.m5, ops, tasks, rider);
  for (const t of tasks) { await m5.markPickedUp(w.m5, rider, t, pa('2026-03-03T05:00:00Z')); await m5.markDelivered(w.m5, rider, t, { ...pa('2026-03-03T06:00:00Z'), kind: 'delivered' }); }
  at(TUE_NOON);
  return { cook, rider, subs };
}
const report = (s: { sub: string; c: string }, types: m6.ReportType[], o: { photo?: boolean; diet?: boolean; key?: string } = {}) =>
  m6.reportIssue(w.m6, s.c, { subscriptionId: s.sub, day: TUE, types, photoRefs: o.photo ? ['photo-1'] : [], dietIssue: o.diet, key: o.key ?? key() }) as Promise<any>;

describe('alerts (T-M6-001, 013, 014, 020; TC-M6-01, 02, 21, 22, 29)', () => {
  it('one alert per cause, grouped by meal, repeats counted, operations told (TC-M6-01, 02)', async () => {
    const meal = 'meal-1', cook = 'cook-1';
    await emit(w.ctx.db, 'e1', 'DeliveryLate', { mealDayId: meal }, w.clock.now());
    await emit(w.ctx.db, 'e2', 'DeliveryLate', { mealDayId: meal }, w.clock.now());
    await emit(w.ctx.db, 'e3', 'EarlyWarning', { mealDayId: meal, reason: 'not_ready' }, w.clock.now());
    await emit(w.ctx.db, 'e4', 'MealUnfulfilled', { mealDayId: 'meal-2' }, w.clock.now());
    await emit(w.ctx.db, 'e5', 'ShortNoticeUnavailability', { cookId: cook, from: TUE }, w.clock.now());
    await emit(w.ctx.db, 'e6', 'DeliveryFailed', { mealDayId: 'meal-3' }, w.clock.now());
    expect(await m6.consume(w.m6)).toEqual({ handled: 6, waiting: 0 });
    expect(await m6.consume(w.m6)).toEqual({ handled: 0, waiting: 0 });
    const groups = await m6.listAlerts(w.m6, ops);
    expect(groups.map((g) => g.groupRef).sort()).toEqual([cook, meal, 'meal-2', 'meal-3']);
    const mine = groups.find((g) => g.groupRef === meal)!.alerts;
    expect(mine.map((a) => a.kind).sort()).toEqual(['delay', 'delay_risk']);
    expect(mine.find((a) => a.kind === 'delay')!.repeats).toBe(1);
    expect(await noticeCount('ops_alert')).toBeGreaterThanOrEqual(4);
    await rejects(m6.listAlerts(w.m6, await makeAccount(w.ctx, ['customer'])), 'not_authorised');
  });
  it('acknowledge, resolve with a note, and a record of each change (T-M6-001, TC-M6-19)', async () => {
    await emit(w.ctx.db, 'e1', 'MealUnfulfilled', { mealDayId: 'm' }, w.clock.now()); await m6.consume(w.m6);
    const id = (await m6.listAlerts(w.m6, ops))[0].alerts[0].id;
    await m6.acknowledgeAlert(w.m6, ops, id);
    await rejects(m6.resolveAlert(w.m6, ops, id, ' '), 'note_required');
    await m6.resolveAlert(w.m6, ops, id, 'called the cook');
    const rec = (await w.ctx.db.query(`select field, old_value, new_value from m6.change_record where entity='alert' and entity_id=$1 order by id`, [id])).rows;
    expect(rec.map((r) => r.new_value)).toEqual(['open', 'acknowledged', 'resolved', 'called the cook']);
    await expect(w.ctx.db.query(`delete from m6.change_record`)).rejects.toThrow(/append-only/);
  });
  it('an alert left unacknowledged moves to the lead and raises another; an acknowledged one does not (TC-M6-02, 29)', async () => {
    await emit(w.ctx.db, 'e1', 'MealUnfulfilled', { mealDayId: 'm1' }, w.clock.now()); await emit(w.ctx.db, 'e2', 'MealUnfulfilled', { mealDayId: 'm2' }, w.clock.now()); await m6.consume(w.m6);
    const ids = (await m6.listAlerts(w.m6, ops)).flatMap((g) => g.alerts.map((a) => a.id));
    await m6.acknowledgeAlert(w.m6, ops, ids[0]);
    at('2026-03-02T06:16:00Z');
    const r = await m6.runWatch(w.m6);
    expect(r.escalated).toBe(1);
    const all = (await m6.listAlerts(w.m6, ops)).flatMap((g) => g.alerts);
    expect(all.find((a) => a.kind === 'alert_unanswered')).toBeTruthy();
    expect(all.find((a) => a.id === ids[1])!.escalatedTo).toBe(lead);
    expect((await m6.runWatch(w.m6)).escalated).toBe(0);
    const v = await m6.dailyView(w.m6, ops);
    expect(v.openAlerts).toBe(3); expect(v.openCases).toBe(0); expect(v.averageResponseSeconds).toBe(0);
  });
  it('an unset value gets no default and operations is alerted (TC-M6-21)', async () => {
    await setup({ m6values: { 'm6.alert_response_minutes': undefined } });
    await emit(w.ctx.db, 'e1', 'MealUnfulfilled', { mealDayId: 'm1' }, w.clock.now()); await m6.consume(w.m6);
    at('2026-03-03T06:00:00Z');
    expect((await m6.runWatch(w.m6)).escalated).toBe(0);
    const kinds = (await m6.listAlerts(w.m6, ops)).flatMap((g) => g.alerts.map((a) => a.kind));
    expect(kinds).toContain('parameter_not_set');
  });
  it('a case and a contest that wait too long each raise an alert (TC-M6-22)', async () => {
    const { subs } = await delivered(1);
    const c = (await report(subs[0], ['not_delivered'])).caseId;
    at('2026-03-03T13:30:00Z'); // seven hours later
    expect((await m6.runWatch(w.m6)).caseAlerts).toBe(1);
    await m6.decideCause(w.m6, ops, c, { cause: 'cook', reason: 'ready mark late' });
    await m6.contestDecision(w.m6, (await w.ctx.db.query(`select cook_id from m6.report_case where id=$1`, [c])).rows[0].cook_id, c);
    at('2026-03-04T02:00:00Z');
    expect((await m6.runWatch(w.m6)).contestAlerts).toBe(1);
    expect((await m6.runWatch(w.m6))).toMatchObject({ caseAlerts: 0, contestAlerts: 0 });
  });
});

describe('reports and the automatic remedy (T-M6-002..004, 010, 015; TC-M6-03..09, 18, 25, 26, 28, 31)', () => {
  it('not delivered: a case with the delivery record and allocation; remedy at once; M7 told once; repeats link (TC-M6-03, 04, 08)', async () => {
    const { subs, cook } = await delivered(1);
    const r = await report(subs[0], ['not_delivered'], { key: 'same' });
    expect(r).toMatchObject({ state: 'remedied', remedy: 'not_charged_credited' });
    const c = await m6.getCase(w.m6, { account: ops }, r.caseId) as any;
    expect(c.evidence.delivery[0]).toMatchObject({ outcome: 'delivered' });
    expect(c.evidence.allocation[0]).toMatchObject({ cookId: cook, state: 'planned' });
    expect(c.inWindow).toBe(true);
    expect(received('remedy')).toHaveLength(1);
    expect(await noticeCount('issue_outcome')).toBe(1);
    expect(await report(subs[0], ['not_delivered'], { key: 'same' })).toMatchObject({ repeat: true, caseId: r.caseId });
    const second = await report(subs[0], ['late']);
    expect(second.linkedTo).toBe(r.caseId);
    expect(received('remedy')).toHaveLength(1);
    expect((await w.ctx.db.query(`select remedy from m6.report_case where id=$1`, [second.caseId])).rows[0].remedy).toBeNull();
  });
  it('late gets a credit instruction; wrong and late gets the larger remedy only (TC-M6-05, 07)', async () => {
    const { subs } = await delivered(2);
    const late = await report(subs[0], ['late']);
    expect(late.remedy).toBe('late_credit');
    expect(received('remedy')[0].payload).not.toHaveProperty('amount');
    const both = await report(subs[1], ['late', 'wrong'], { photo: true });
    expect(both.remedy).toBe('not_charged'); // wrong is the larger one; after the replacement limit, not charged
    expect(received('remedy')).toHaveLength(2);
  });
  it('credits above the monthly total flag the customer but never refuse a remedy (TC-M6-28)', async () => {
    const { subs } = await delivered(1);
    m7().credits.set(`${subs[0].c}:2026-03`, 60000);
    const r = await report(subs[0], ['not_delivered']);
    expect(r.remedy).toBe('not_charged_credited');
    expect((await w.ctx.db.query(`select total::int from m6.credit_flag`)).rows).toEqual([{ total: 60000 }]);
    expect((await m6.listAlerts(w.m6, ops)).flatMap((g) => g.alerts).map((a) => a.kind)).toContain('credit_review');
  });
  it('wrong meal with a photo: a replacement before the limit, not charged after it (TC-M6-06)', async () => {
    const cook = await mkCook('Asha', { cap: 40 }); await mkCook('Bina', { cap: 40 }); const rider = await mkRider(); void rider;
    const a = await subscribe(cook), b = await subscribe(cook);
    at(TUE_MORNING); await sync();
    at('2026-03-03T03:30:00Z'); // 09:00, before the 09:30 limit
    const r = await report(a, ['wrong'], { photo: true });
    expect(r).toMatchObject({ remedy: 'replacement' });
    expect((await w.ctx.db.query(`select state from m4.allocation where meal_day_id=$1 and purpose='wrong_meal'`, [await mealOn(a.sub, TUE)])).rows[0].state).toBe('planned');
    await sync();
    expect((await w.ctx.db.query(`select replacement from m5.task where meal_day_id=$1 and purpose='wrong_meal'`, [await mealOn(a.sub, TUE)])).rows[0].replacement).toBe(true);
    at(TUE_NOON);
    const late = await report(b, ['wrong'], { photo: true });
    expect(late).toMatchObject({ remedy: 'not_charged' });
    expect((await w.ctx.db.query(`select remedy_reason from m6.report_case where id=$1`, [late.caseId])).rows[0].remedy_reason).toBe('no_time_for_replacement');
    expect(await noticeCount('issue_outcome')).toBe(2);
  });
  it('nobody can take the replacement: not charged, customer told, operations alerted (TC-M6-26)', async () => {
    const cook = await mkCook('Asha', { cap: 1 });
    const a = await subscribe(cook);
    at(TUE_MORNING); await sync();
    const r = await report(a, ['wrong'], { photo: true });
    expect(r.remedy).toBe('not_charged');
    expect((await w.ctx.db.query(`select remedy_reason from m6.report_case where id=$1`, [r.caseId])).rows[0].remedy_reason).toBe('none_found');
    expect((await m6.listAlerts(w.m6, ops)).flatMap((g) => g.alerts).map((x) => x.kind)).toContain('no_replacement_found');
    expect(await noticeCount('issue_outcome')).toBe(1);
  });
  it('an allergy or diet wrong meal is a safety incident: urgent alert, the cook\'s count rises, money case runs (TC-M6-18)', async () => {
    const { subs, cook } = await delivered(2);
    const r = await report(subs[0], ['wrong'], { photo: true, diet: true });
    expect(r.remedy).toBe('not_charged');
    const kinds = (await m6.listAlerts(w.m6, ops)).flatMap((g) => g.alerts.map((a) => a.kind));
    expect(kinds).toContain('safety_incident');
    await report(subs[1], ['wrong'], { photo: true, diet: true });
    expect(await m6.incidentCounts(w.m6, ops)).toEqual([{ cook_id: cook, incidents: 2 }]);
  });
  it('no photo or outside the window: no automatic remedy; operations accepts or refuses with a reason (TC-M6-09, 31)', async () => {
    const { subs } = await delivered(3);
    const noPhoto = await report(subs[0], ['wrong']);
    expect(noPhoto.state).toBe('awaiting_acceptance');
    expect(received('remedy')).toHaveLength(0);
    expect((await report(subs[1], ['late'])).state).toBe('remedied'); // a late report needs no photo
    await rejects(m6.acceptReport(w.m6, ops, noPhoto.caseId, ' '), 'reason_required');
    await rejects(m6.acceptReport(w.m6, await makeAccount(w.ctx, ['customer']), noPhoto.caseId, 'ok'), 'not_authorised');
    expect(await m6.acceptReport(w.m6, ops, noPhoto.caseId, 'photo sent by phone')).toMatchObject({ remedy: 'not_charged' });
    expect(received('remedy')).toHaveLength(2);
    at('2026-03-04T07:00:00Z'); // 25 hours after the 06:00Z delivery
    const out = await report(subs[2], ['not_delivered']);
    expect(out.state).toBe('awaiting_acceptance');
    await m6.refuseReport(w.m6, ops, out.caseId, 'window closed');
    expect((await m6.getCase(w.m6, { account: subs[2].c }, out.caseId) as any).outcome).toBe('not_accepted');
    expect(received('remedy')).toHaveLength(2);
  });
  it('a value that is not set: the report waits for operations, nothing is assumed (TC-M6-21)', async () => {
    await setup({ m6values: { 'm6.reporting_window_hours': undefined } });
    const { subs } = await delivered(1);
    expect((await report(subs[0], ['not_delivered'])).state).toBe('awaiting_acceptance');
    expect((await m6.listAlerts(w.m6, ops)).flatMap((g) => g.alerts).map((a) => a.kind)).toEqual(expect.arrayContaining(['parameter_not_set', 'report_needs_decision']));
  });
  it('M7 cannot take the message: retried, shown not delivered, the remedy is not applied twice (TC-M6-25)', async () => {
    const { subs } = await delivered(1);
    m7().down = true;
    const r = await report(subs[0], ['not_delivered']);
    expect(r.state).toBe('remedied');
    expect((await m6.getCase(w.m6, { account: ops }, r.caseId) as any).settlements[0]).toMatchObject({ kind: 'remedy', status: 'not_delivered' });
    await report(subs[0], ['not_delivered'], { key: 'again' });
    m7().down = false;
    expect((await m6.runWatch(w.m6)).settlements).toEqual({ sent: 1, waiting: 0 });
    expect((await m6.runWatch(w.m6)).settlements).toEqual({ sent: 0, waiting: 0 });
    expect(received('remedy')).toHaveLength(1);
  });
  it('only the people on the subscription can report (T-M6-002)', async () => {
    const { subs } = await delivered(1);
    await rejects(m6.reportIssue(w.m6, await makeAccount(w.ctx, ['customer']), { subscriptionId: subs[0].sub, day: TUE, types: ['late'], key: key() }), 'not_authorised');
    await rejects(m6.reportIssue(w.m6, subs[0].c, { subscriptionId: subs[0].sub, day: TUE, types: [], key: key() }), 'invalid_value');
    await rejects(m6.reportIssue(w.m6, subs[0].c, { subscriptionId: subs[0].sub, day: TUE, types: ['late'], photoRefs: ['a', 'b', 'c', 'd'], key: key() }), 'too_many_photos');
  });
});

describe('decisions, replies, contests (T-M6-005..008, 011, 012, 021; TC-M6-10..15, 19, 20, 23, 30)', () => {
  const caseOf = async (s: { sub: string; c: string }) => (await report(s, ['not_delivered'])).caseId as string;

  it('a cause needs a reason; the evidence is frozen; a missing ready mark and reply do not block (TC-M6-10, 11)', async () => {
    const { subs, cook } = await delivered(2);
    await cooks.markReady(w.m3, cook, cook, await mealOn(subs[0].sub, TUE));
    const a = await caseOf(subs[0]), b = await caseOf(subs[1]);
    await rejects(m6.decideCause(w.m6, ops, a, { cause: 'cook', reason: '' }), 'reason_required');
    await rejects(m6.decideCause(w.m6, await makeAccount(w.ctx, ['customer']), a, { cause: 'cook', reason: 'x' }), 'not_authorised');
    await m6.submitReply(w.m6, cook, a, { text: 'it was cooked and ready' });
    await m6.decideCause(w.m6, ops, a, { cause: 'rider', reason: 'pickup time was late' });
    await m6.decideCause(w.m6, ops2, b, { cause: 'platform', reason: 'no ready mark, times unclear' }); // never marked ready, rider never replied
    const ca = await m6.getCase(w.m6, { account: ops }, a) as any;
    expect(ca.decisions[0].evidence.readyAt).not.toBeNull();
    expect(ca.decisions[0].evidence.replies[0].text).toBe('it was cooked and ready');
    expect(((await m6.getCase(w.m6, { account: ops }, b)) as any).decisions[0].evidence.readyAt).toBeNull();
    await rejects(m6.decideCause(w.m6, ops, a, { cause: 'cook', reason: 'again' }), 'already_decided');
  });
  it('M7 is told who bears the cost: cook, platform, rider (and the fault), nobody (TC-M6-12, 23)', async () => {
    const { subs } = await delivered(4);
    const ids = await Promise.all(subs.map(caseOf));
    for (const [i, cause] of (['cook', 'platform', 'rider', 'customer'] as const).entries()) await m6.decideCause(w.m6, ops, ids[i], { cause, reason: `evidence ${i}` });
    expect(received('bearer').map((m) => [m.payload.cause, m.payload.bearer, m.payload.riderFault])).toEqual([['cook', 'cook', false], ['platform', 'platform', false], ['rider', 'platform', true], ['customer', 'nobody', false]]);
    expect(((await m6.getCase(w.m6, { module: 'M7' }, ids[2])) as any)).toMatchObject({ cause: 'rider', bearer: 'platform', riderFault: true, remedy: 'not_charged_credited' });
  });
  it('undecided: the platform bears it, the customer is unaffected, the lead sees it on the weekly list (TC-M6-23)', async () => {
    const { subs } = await delivered(1);
    const c = await caseOf(subs[0]);
    await m6.decideCause(w.m6, ops, c, { cause: 'undecided', reason: 'times conflict, no photo' });
    expect(received('bearer')[0].payload).toMatchObject({ bearer: 'platform' });
    expect(await noticeCount('issue_outcome')).toBe(1);
    const week = { from: new Date('2026-03-02T00:00:00Z'), to: new Date('2026-03-09T00:00:00Z') };
    expect(await m6.listUndecided(w.m6, lead, week)).toHaveLength(1);
    await rejects(m6.listUndecided(w.m6, ops, week), 'not_authorised');
  });
  it('a contest inside the period holds the deduction; a change is a new entry and the first stays (TC-M6-13)', async () => {
    const { subs, cook } = await delivered(1);
    const c = await caseOf(subs[0]);
    await m6.decideCause(w.m6, ops, c, { cause: 'cook', reason: 'late ready mark' });
    at('2026-03-04T07:00:00Z'); // 25 hours later, inside the 48-hour period
    expect(await m6.contestDecision(w.m6, cook, c)).toMatchObject({ repeat: false });
    expect(received('hold')).toHaveLength(1);
    expect(await m6.contestDecision(w.m6, cook, c)).toEqual({ repeat: true });
    await rejects(m6.reviewContest(w.m6, ops, c, { outcome: 'uphold', reason: 'x' }), 'not_authorised');
    expect(await m6.reviewContest(w.m6, lead, c, { outcome: 'change', cause: 'platform', reason: 'cook was ready on time' })).toMatchObject({ bearer: 'platform' });
    const full = await m6.getCase(w.m6, { account: ops }, c) as any;
    expect(full.decisions.map((d: any) => [d.kind, d.cause])).toEqual([['initial', 'cook'], ['review', 'platform']]);
    expect(full.state).toBe('final');
    expect(received('release')[0].payload).toMatchObject({ deduct: false });
    await expect(w.ctx.db.query(`update m6.decision set cause='cook'`)).rejects.toThrow(/append-only/);
  });
  it('a contest after the period is refused and the decision is final (TC-M6-14)', async () => {
    const { subs, cook } = await delivered(1);
    const c = await caseOf(subs[0]);
    await m6.decideCause(w.m6, ops, c, { cause: 'cook', reason: 'late ready mark' });
    at('2026-03-05T08:00:00Z'); // 49 hours later
    await rejects(m6.contestDecision(w.m6, cook, c), 'contest_period_over');
    expect(((await m6.getCase(w.m6, { account: ops }, c)) as any).state).toBe('final');
    await rejects(m6.contestDecision(w.m6, await makeAccount(w.ctx, ['cook']), c), 'not_authorised');
  });
  it('the reviewer is not the user who decided: another lead, or an administrator when there is none (TC-M6-15, 30)', async () => {
    const { subs, cook } = await delivered(2);
    const a = await caseOf(subs[0]), b = await caseOf(subs[1]);
    await m6.decideCause(w.m6, lead, a, { cause: 'cook', reason: 'ready mark late' });
    await m6.decideCause(w.m6, lead, b, { cause: 'cook', reason: 'ready mark late' });
    await m6.contestDecision(w.m6, cook, a); await m6.contestDecision(w.m6, cook, b);
    await rejects(m6.reviewContest(w.m6, lead, a, { outcome: 'uphold', reason: 'self' }), 'reviewer_not_independent');
    expect(await m6.reviewContest(w.m6, admin, a, { outcome: 'uphold', reason: 'no other lead' })).toMatchObject({ bearer: 'cook' });
    expect(received('release')[0].payload).toMatchObject({ deduct: true });
    const lead2 = await makeAccount(w.ctx, ['lead']);
    await rejects(m6.reviewContest(w.m6, admin, b, { outcome: 'uphold', reason: 'x' }), 'not_authorised'); // another lead exists now
    expect(await m6.reviewContest(w.m6, lead2, b, { outcome: 'uphold', reason: 'second lead' })).toMatchObject({ repeat: false });
  });
  it('a reply after the allowed time is marked late; only the cook or rider of the meal can reply (TC-M6-30)', async () => {
    const { subs, cook, rider } = await delivered(1);
    const c = await caseOf(subs[0]);
    expect(await m6.submitReply(w.m6, rider, c, { text: 'delivered it' })).toMatchObject({ late: false });
    at('2026-03-03T12:00:00Z'); // five hours after the request
    expect(await m6.submitReply(w.m6, cook, c, { text: 'ready at 10' })).toMatchObject({ late: true });
    await rejects(m6.submitReply(w.m6, await makeAccount(w.ctx, ['cook']), c, { text: 'not mine' }), 'not_authorised');
    await expect(w.ctx.db.query(`delete from m6.reply`)).rejects.toThrow(/append-only/);
  });
  it('each role sees only its allowed fields; operations views of personal data are recorded (TC-M6-20)', async () => {
    const { subs, cook } = await delivered(1);
    const c = await caseOf(subs[0]);
    await m6.decideCause(w.m6, ops, c, { cause: 'platform', reason: 'evidence' });
    expect(Object.keys((await m6.getCase(w.m6, { account: subs[0].c }, c)) as object).sort()).toEqual(['day', 'id', 'outcome', 'remedy', 'state', 'types']);
    const cookView = (await m6.getCase(w.m6, { account: cook }, c)) as any;
    expect(cookView).toMatchObject({ decision: { cause: 'platform' } }); expect(cookView).not.toHaveProperty('customerId');
    const fin = await makeAccount(w.ctx, ['finance']);
    expect(Object.keys((await m6.getCase(w.m6, { account: fin }, c)) as object)).toContain('bearer');
    expect(await m6.getCase(w.m6, { account: fin }, c)).not.toHaveProperty('evidence');
    await rejects(m6.getCase(w.m6, { account: await makeAccount(w.ctx, ['customer']) }, c), 'not_authorised');
    await rejects(m6.getCase(w.m6, { module: 'M5' }, c), 'caller_not_allowed');
    await m6.getCase(w.m6, { account: ops }, c);
    expect((await w.ctx.db.query(`select 1 from m1.access_record where kind='personal_data_view' and actor=$1`, [ops])).rows).toHaveLength(1);
  });
});

describe('late-cancellation exceptions (T-M6-009, 018; TC-M6-16, 27)', () => {
  const subscribeAfter = async (cook: string) => { at('2026-03-02T06:00:00Z'); const s = await subscribe(cook); at(TUE_MORNING); return s; };

  it('approve: M2 skips the day, M7 told once, the customer told; refuse: nothing changes (TC-M6-16)', async () => {
    const cook = await mkCook('Asha');
    const s = await subscribeAfter(cook);
    const e1 = await m6.requestException(w.m6, s.c, { subscriptionId: s.sub, day: WED, reason: 'ill' });
    expect(await m6.requestException(w.m6, s.c, { subscriptionId: s.sub, day: WED })).toMatchObject({ repeat: true, exceptionId: e1.exceptionId });
    await rejects(m6.approveException(w.m6, ops, e1.exceptionId, ''), 'reason_required');
    await rejects(m6.approveException(w.m6, s.c, e1.exceptionId, 'self'), 'not_authorised');
    await m6.approveException(w.m6, ops, e1.exceptionId, 'illness');
    expect(await m6.approveException(w.m6, ops, e1.exceptionId, 'illness')).toEqual({ repeat: true });
    expect((await w.ctx.db.query(`select state from m2.meal_day where id=$1`, [await mealOn(s.sub, WED)])).rows[0].state).toBe('skipped_by_exception');
    expect(received('exception')).toHaveLength(1);
    expect(await noticeCount('exception_outcome')).toBe(1);
    const e2 = await m6.requestException(w.m6, s.c, { subscriptionId: s.sub, day: '2026-03-05' });
    await m6.refuseException(w.m6, ops, e2.exceptionId, 'not a valid reason');
    expect((await w.ctx.db.query(`select d.state, x.reason from m2.meal_day d join m6.exception x on x.day=d.day where x.id=$1`, [e2.exceptionId])).rows[0]).toMatchObject({ state: 'scheduled', reason: 'not a valid reason' });
    expect(received('exception')).toHaveLength(1);
    expect(await noticeCount('exception_refused')).toBe(1);
  });
  it('a request entered by operations is approved by another user; the per-customer limit applies (TC-M6-27)', async () => {
    await setup({ m6values: { 'm6.exception_limit': 1 } });
    const cook = await mkCook('Asha'); const s = await subscribeAfter(cook);
    const e1 = await m6.requestException(w.m6, ops, { subscriptionId: s.sub, day: WED, reason: 'called in' });
    await rejects(m6.approveException(w.m6, ops, e1.exceptionId, 'illness'), 'approver_not_independent');
    await m6.approveException(w.m6, ops2, e1.exceptionId, 'illness');
    const e2 = await m6.requestException(w.m6, s.c, { subscriptionId: s.sub, day: '2026-03-05' });
    await rejects(m6.approveException(w.m6, ops, e2.exceptionId, 'emergency'), 'exception_limit_reached');
    expect((await w.ctx.db.query(`select reason_listed from m6.exception where id=$1`, [e1.exceptionId])).rows[0].reason_listed).toBe(true);
  });
  it('a day already delivered is refused (M6-EC-09)', async () => {
    const { subs } = await delivered(1);
    at('2026-03-04T03:00:00Z');
    await rejects(m6.requestException(w.m6, subs[0].c, { subscriptionId: subs[0].sub, day: TUE }), 'day_already_delivered');
  });
});
