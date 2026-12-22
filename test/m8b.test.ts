import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { recordIncident } from '../src/m1/compliance.js';
import { requestNotice } from '../src/m8/notices.js';
import { acknowledgeSafetyAlert, approveTemplate, confirmNotice, consume, listMyNotices, remindUnacknowledged, replyToNotice, runEscalations, setPreference } from '../src/m8/extras.js';
import { processDue } from '../src/m8/delivery.js';
import { closeDb, freshWorld, makeAccount, rejects, setM8TestValues, setSignInTestValues, setTestValue, type World } from './helpers.js';

let w: World;
const T0 = new Date('2026-03-02T06:00:00Z');
const routes = {
  customer: { '*': ['push'], allergen_change: ['push', 'sms'] }, cook: { '*': ['push', 'sms'] }, rider: { '*': ['push', 'sms'] },
  operations: { '*': ['inbox', 'push'], safety_incident: ['inbox', 'push'] }, lead: { '*': ['inbox'] }, administrator: { '*': ['inbox'] }, finance: { '*': ['inbox'] },
};
beforeEach(async () => { w = await freshWorld(); await setSignInTestValues(w.ctx); await setM8TestValues(w.ctx, { 'm8.channel_routes': routes }); });
afterAll(closeDb);

const sink = async (acct: string) => (await w.ctx.db.query(`select channel, body from m8.sink where account_id=$1 order by id`, [acct])).rows;
const M3 = { module: 'M3' }, M4 = { module: 'M4' }, M6 = { module: 'M6' };
const allergen = (key: string, cust: string, mealAt?: Date) =>
  requestNotice(w.m8, M3, { type: 'allergen_change', audience: { account: cust }, priority: 'urgent', data: { day: '2026-03-03', cook: 'Asha' }, actionKey: key, mealAt });
const deliveryOf = async (cust: string) => (await w.ctx.db.query(`select id, state, confirm_by from m8.delivery where account_id=$1 and request_id in (select id from m8.notice_request where type='allergen_change')`, [cust])).rows[0];

describe('moved meals and operations alerts (T-M8-006, 007; TC-M8-05, 06)', () => {
  it('TC-M8-05: each customer is told once with the day and the new cook; a repeat sends nothing; "no cook found" is told as such', async () => {
    const [a, b] = [await makeAccount(w.ctx, ['customer']), await makeAccount(w.ctx, ['customer'])];
    for (const [cust, key] of [[a, 'm1'], [a, 'm2'], [b, 'm3']] as const) {
      await requestNotice(w.m8, M4, { type: 'meal_moved', audience: { account: cust }, data: { day: 'Tue', new_cook: 'Cook 2' }, actionKey: `moved:${key}` });
    }
    await requestNotice(w.m8, M4, { type: 'meal_moved', audience: { account: b }, data: { day: 'Tue', new_cook: 'Cook 2' }, actionKey: 'moved:m3' }); // repeated request
    expect((await sink(a)).length).toBe(2); expect((await sink(b)).length).toBe(1);
    expect((await sink(b))[0].body).toBe('Your meal on Tue will come from Cook 2.');
    await requestNotice(w.m8, M4, { type: 'meal_unfulfilled', audience: { account: b }, data: { day: 'Wed' }, actionKey: 'unf:1' });
    expect((await sink(b))[1].body).toMatch(/could not arrange your meal on Wed/);
  });
  it('TC-M8-06: a delay, a missing meal, a cook unavailable and a delivery issue each reach the operations role', async () => {
    const [o1, o2] = [await makeAccount(w.ctx, ['operations']), await makeAccount(w.ctx, ['operations'])];
    const kinds = ['delivery_late', 'meal_missing', 'cook_unavailable', 'delivery_issue'];
    for (const k of kinds) await requestNotice(w.m8, { module: k === 'delivery_late' ? 'M5' : 'M4' }, { type: 'ops_alert', audience: { role: 'operations' }, data: { kind: k, reference: 'ref-1' }, actionKey: `a:${k}` });
    for (const o of [o1, o2]) expect((await sink(o)).map((x) => x.body)).toEqual(kinds.map((k) => `Alert: ${k} (ref-1).`));
  });
});

describe('urgent notices and escalation (T-M8-008; TC-M8-07, 22)', () => {
  it('an urgent allergen notice goes at once on both channels and asks for confirmation', async () => {
    const c = await makeAccount(w.ctx, ['customer']);
    await allergen('al:1', c, new Date('2026-03-03T06:00:00Z'));
    expect((await sink(c)).map((x) => x.channel).sort()).toEqual(['push', 'sms']);
    expect((await deliveryOf(c)).state).toBe('sent');
  });
  it('confirmed: no escalation. Not confirmed by the set time before the meal: operations is told once, naming customer, day and cook', async () => {
    const [ops, c1, c2] = [await makeAccount(w.ctx, ['operations']), await makeAccount(w.ctx, ['customer']), await makeAccount(w.ctx, ['customer'])];
    const mealAt = new Date('2026-03-03T06:00:00Z'); // confirm by 05:00 (60 minutes before)
    await allergen('al:1', c1, mealAt); await allergen('al:2', c2, mealAt);
    expect((await deliveryOf(c1)).confirm_by).toEqual(new Date('2026-03-03T05:00:00Z'));
    await confirmNotice(w.m8, c1, (await deliveryOf(c1)).id);
    expect(await confirmNotice(w.m8, c1, (await deliveryOf(c1)).id)).toEqual({ repeat: true });
    await rejects(confirmNotice(w.m8, c1, (await deliveryOf(c2)).id), 'not_your_notice');
    w.clock.set(new Date('2026-03-03T04:59:00Z')); expect(await runEscalations(w.m8)).toEqual({ escalated: 0 });
    w.clock.set(new Date('2026-03-03T05:00:00Z')); expect(await runEscalations(w.m8)).toEqual({ escalated: 1 });
    expect(await runEscalations(w.m8)).toEqual({ escalated: 0 });
    const body = (await sink(ops)).at(-1)!.body;
    expect(body).toBe(`An urgent notice was not confirmed: customer ${c2}, meal on 2026-03-03 from Asha. Please call her.`);
    expect((await sink(ops)).length).toBe(1);
  });
  it('not delivered on any channel: it is escalated at once; an unset time never guesses', async () => {
    const [ops, c] = [await makeAccount(w.ctx, ['operations']), await makeAccount(w.ctx, ['customer'])];
    w.channels.setDown('push'); w.channels.setDown('sms');
    await allergen('al:1', c, new Date('2026-03-03T06:00:00Z'));
    for (let i = 0; i < 3; i++) { w.clock.set(new Date(w.clock.now().getTime() + 3600000)); await processDue(w.m8); }
    expect((await deliveryOf(c)).state).toBe('failed');
    expect(await runEscalations(w.m8)).toEqual({ escalated: 1 });
    expect((await sink(ops))[0].body).toMatch(/not delivered: customer/);
    await w.ctx.db.query(`delete from m1.parameter_value where parameter='m8.escalation_before_meal_minutes'`);
    const c2 = await makeAccount(w.ctx, ['customer']); await allergen('al:2', c2, new Date('2026-03-03T06:00:00Z'));
    expect((await deliveryOf(c2)).confirm_by).toBeNull();
  });
  it('a safety incident reaches operations on two channels and is repeated until acknowledged', async () => {
    const ops = await makeAccount(w.ctx, ['operations']);
    const send = () => requestNotice(w.m8, M6, { type: 'safety_incident', audience: { role: 'operations' }, data: { reference: 'case-9' }, priority: 'urgent', actionKey: 'm6alert:safety:9' });
    await send();
    expect((await sink(ops)).map((x) => x.channel).sort()).toEqual(['inbox', 'push']);
    w.clock.set(new Date(T0.getTime() + 9 * 60000)); expect(await remindUnacknowledged(w.m8)).toEqual({ reminded: 0 });
    w.clock.set(new Date(T0.getTime() + 10 * 60000)); expect(await remindUnacknowledged(w.m8)).toEqual({ reminded: 1 });
    expect((await sink(ops)).length).toBe(4);
    w.clock.set(new Date(T0.getTime() + 21 * 60000)); expect(await remindUnacknowledged(w.m8)).toEqual({ reminded: 1 });
    await acknowledgeSafetyAlert(w.m8, M6, 'm6alert:safety:9');
    w.clock.set(new Date(T0.getTime() + 60 * 60000)); expect(await remindUnacknowledged(w.m8)).toEqual({ reminded: 0 });
    await rejects(acknowledgeSafetyAlert(w.m8, M4, 'm6alert:safety:9'), 'sender_not_allowed');
  });
});

describe('templates, preferences, history, breach (T-M8-016 to 018; TC-M8-23 to 26)', () => {
  it('TC-M8-23: safety and money wording is not sent without an approval; a lead approves it; a role is resolved through M1', async () => {
    await w.ctx.db.query(`delete from m8.template_approval`);
    const [c, lead, ops] = [await makeAccount(w.ctx, ['customer']), await makeAccount(w.ctx, ['lead']), await makeAccount(w.ctx, ['operations'])];
    await requestNotice(w.m8, { module: 'M7' }, { type: 'refund_done', audience: { account: c }, data: { amount: '100' }, actionKey: 'r1' });
    expect(await sink(c)).toHaveLength(0);
    expect((await w.ctx.db.query(`select 1 from platform.outbox where type='TemplateNotApproved'`)).rows).toHaveLength(1);
    await rejects(approveTemplate(w.m8, ops, 'refund_done'), 'not_authorised');
    await rejects(approveTemplate(w.m8, lead, 'meal_moved'), 'approval_not_needed');
    await approveTemplate(w.m8, lead, 'refund_done', 'wording checked');
    expect(await sink(c)).toHaveLength(1);
    await requestNotice(w.m8, { module: 'M5' }, { type: 'ops_alert', audience: { role: 'operations' }, data: { kind: 'x', reference: 'y' }, actionKey: 'o1' });
    expect(await sink(ops)).toHaveLength(1);
  });
  it('TC-M8-24: with notices turned off, an essential notice, an operations alert and an urgent notice at night are still sent; optional ones are not', async () => {
    const [c, ops] = [await makeAccount(w.ctx, ['customer']), await makeAccount(w.ctx, ['operations'])];
    await setPreference(w.m8, c, 'meal_moved', true);
    await rejects(setPreference(w.m8, c, 'issue_outcome', true), 'essential_notice');
    await rejects(setPreference(w.m8, c, 'nope', true), 'unknown_type');
    w.clock.set(new Date('2026-03-02T21:30:00Z')); // 03:00 at night
    await requestNotice(w.m8, M4, { type: 'meal_moved', audience: { account: c }, data: { day: 'Tue', new_cook: 'X' }, actionKey: 'n1' });
    await requestNotice(w.m8, { module: 'M6' }, { type: 'issue_outcome', audience: { account: c }, data: { day: 'Tue', outcome: 'credited' }, actionKey: 'n2' });
    await allergen('n3', c);
    await requestNotice(w.m8, M4, { type: 'ops_alert', audience: { role: 'operations' }, data: { kind: 'k', reference: 'r' }, actionKey: 'n4' });
    expect((await w.ctx.db.query(`select state from m8.delivery d join m8.notice_request r on r.id=d.request_id where r.action_key='n1'`)).rows[0].state).toBe('suppressed');
    expect((await sink(c)).map((x) => x.body)).toEqual([expect.stringMatching(/About your meal/), expect.stringMatching(/changed its allergens/), expect.stringMatching(/changed its allergens/)]);
    expect(await sink(ops)).toHaveLength(1);
    await setPreference(w.m8, c, 'meal_moved', false);
    await requestNotice(w.m8, M4, { type: 'meal_moved', audience: { account: c }, data: { day: 'Wed', new_cook: 'X' }, actionKey: 'n5' });
    expect((await sink(c)).length).toBe(4);
  });
  it('TC-M8-25: each recipient sees only her own history; there is no reply', async () => {
    const [a, b] = [await makeAccount(w.ctx, ['customer']), await makeAccount(w.ctx, ['customer'])];
    await requestNotice(w.m8, M4, { type: 'meal_moved', audience: { account: a }, data: { day: 'Tue', new_cook: 'X' }, actionKey: 'h1' });
    await requestNotice(w.m8, M4, { type: 'meal_unfulfilled', audience: { account: b }, data: { day: 'Wed' }, actionKey: 'h2' });
    const [ha, hb] = [await listMyNotices(w.m8, a), await listMyNotices(w.m8, b)];
    expect(ha).toMatchObject([{ type: 'meal_moved', state: 'sent', body: 'Your meal on Tue will come from X.' }]);
    expect(hb).toMatchObject([{ type: 'meal_unfulfilled' }]);
    await rejects(replyToNotice(w.m8, a, ha[0].id, 'thanks'), 'replies_not_supported');
  });
  it('TC-M8-26: a breach notice reaches both accounts, also the one with optional notices off; once', async () => {
    const [admin, a, b] = [await makeAccount(w.ctx, ['administrator']), await makeAccount(w.ctx, ['customer']), await makeAccount(w.ctx, ['customer'])];
    await setPreference(w.m8, b, 'meal_moved', true);
    await recordIncident(w.ctx, admin, { what: 'test incident', foundAt: T0, affected: [a, b] });
    expect(await consume(w.m8)).toEqual({ handled: 2 });
    expect(await consume(w.m8)).toEqual({ handled: 0 });
    for (const c of [a, b]) expect((await sink(c)).map((x) => x.body)).toEqual(['We found a problem that may affect your data. Please contact us.']);
  });
});
