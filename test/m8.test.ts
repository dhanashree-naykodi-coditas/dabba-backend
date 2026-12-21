import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts, signin } from '../src/m1/index.js';
import { requestNotice } from '../src/m8/notices.js';
import { processDue } from '../src/m8/delivery.js';
import { listDeliveryLog } from '../src/m8/log.js';
import { closeDb, freshWorld, lastCode, makeAccount, rejects, setM8TestValues, setSignInTestValues, type World } from './helpers.js';

let w: World;
beforeEach(async () => { w = await freshWorld(); await setSignInTestValues(w.ctx); await setM8TestValues(w.ctx); });
afterAll(closeDb);

const M4 = { module: 'M4' };
const handset = async (acct: string) => (await w.ctx.db.query(`select channel, body from m8.sink where account_id=$1 order by id`, [acct])).rows;
const deliveries = async () => (await w.ctx.db.query(`select account_id, state, channel, attempts from m8.delivery order by created_at, id`)).rows;
const meal = (key: string, acct: string, extra: object = {}) =>
  requestNotice(w.m8, M4, { type: 'meal_moved', audience: { account: acct }, data: { day: 'Tue', new_cook: 'Cook 2' }, actionKey: key, ...extra });

describe('intake (T-M8-001)', () => {
  it('TC-M8-01: first accepted, repeat is a duplicate with the first result, a non-module is refused', async () => {
    const c = await makeAccount(w.ctx, ['customer']);
    const a = await meal('k1', c);
    expect(a.status).toBe('accepted');
    const b = await meal('k1', c);
    expect(b).toMatchObject({ status: 'duplicate', first: { status: 'accepted', requestId: (a as any).requestId } });
    expect(await handset(c)).toHaveLength(1);
    await rejects(requestNotice(w.m8, { module: 'customer-app' }, { type: 'meal_moved', audience: { account: c }, data: { day: 'Tue', new_cook: 'x' }, actionKey: 'k2' }), 'sender_not_allowed');
  });

  it('TC-M8-11: one event, one person, once (even in a list with repeats)', async () => {
    const c = await makeAccount(w.ctx, ['customer']);
    await requestNotice(w.m8, M4, { type: 'meal_moved', audience: { accounts: [c, c] }, data: { day: 'Tue', new_cook: 'Cook 2' }, actionKey: 'k1' });
    await meal('k1', c);
    expect(await handset(c)).toHaveLength(1);
    expect(await deliveries()).toHaveLength(1);
  });

  it('TC-M8-12: unknown type, extra data, a code in data, and the wrong audience are refused', async () => {
    const [c, r] = [await makeAccount(w.ctx, ['customer']), await makeAccount(w.ctx, ['rider'])];
    await rejects(requestNotice(w.m8, M4, { type: 'nope', audience: { account: c }, data: {}, actionKey: 'a' }), 'unknown_type');
    await rejects(requestNotice(w.m8, M4, { type: 'meal_moved', audience: { account: c }, data: { day: 'Tue', new_cook: 'x', phone: '123' }, actionKey: 'b' }), 'field_not_allowed');
    await rejects(requestNotice(w.m8, { module: 'M1' }, { type: 'verification_code', audience: { account: c }, data: { code: '123456' }, actionKey: 'c' }), 'field_not_allowed');
    await rejects(meal('d', r), 'audience_not_allowed'); // a rider is not a customer-notice audience
    expect(await deliveries()).toHaveLength(0);
  });
});

describe('recipients and channels (T-M8-002, T-M8-003)', () => {
  it('TC-M8-02: an account, a list and a role are resolved; the sender never receives contact details', async () => {
    const [c1, c2] = [await makeAccount(w.ctx, ['customer']), await makeAccount(w.ctx, ['customer'])];
    const [o1, o2] = [await makeAccount(w.ctx, ['operations']), await makeAccount(w.ctx, ['operations'])];
    const r1 = await meal('a', c1);
    const r2 = await requestNotice(w.m8, M4, { type: 'meal_moved', audience: { accounts: [c1, c2] }, data: { day: 'Wed', new_cook: 'C' }, actionKey: 'b' });
    const r3 = await requestNotice(w.m8, { module: 'M6' }, { type: 'ops_alert', audience: { role: 'operations' }, data: { kind: 'delay', reference: 'x1' }, actionKey: 'c' });
    expect([(r1 as any).recipients, (r2 as any).recipients, (r3 as any).recipients]).toEqual([1, 2, 2]);
    expect(JSON.stringify([r1, r2, r3])).not.toMatch(/\+9199|example\.test/);
    expect(await handset(o1)).toHaveLength(1);
    expect(await handset(o2)).toHaveLength(1);
  });

  it('TC-M8-03 / TC-M8-13: a channel or setting that is not set means no default, the notice waits, operations is alerted', async () => {
    const w2 = await freshWorld();
    await setSignInTestValues(w2.ctx);
    await setM8TestValues(w2.ctx, { 'm8.channel_routes': { cook: { '*': ['push'] } } }); // none for customers
    const c = await makeAccount(w2.ctx, ['customer']);
    await requestNotice(w2.m8, M4, { type: 'meal_moved', audience: { account: c }, data: { day: 'Tue', new_cook: 'x' }, actionKey: 'k' });
    expect((await w2.ctx.db.query(`select state from m8.delivery`)).rows[0].state).toBe('queued');
    expect((await w2.ctx.db.query(`select count(*)::int n from platform.outbox where type='ChannelNotSet'`)).rows[0].n).toBe(1);

    const w3 = await freshWorld();
    await setM8TestValues(w3.ctx);
    await w3.ctx.db.query(`delete from m1.parameter_value where parameter='m8.retry_limit'`);
    const c3 = await makeAccount(w3.ctx, ['customer']);
    await requestNotice(w3.m8, M4, { type: 'meal_moved', audience: { account: c3 }, data: { day: 'Tue', new_cook: 'x' }, actionKey: 'k' });
    expect((await w3.ctx.db.query(`select state from m8.delivery`)).rows[0].state).toBe('queued');
    expect((await w3.ctx.db.query(`select count(*)::int n from platform.outbox where type='ParameterNotSet'`)).rows[0].n).toBe(1);
    expect((await w3.ctx.db.query(`select count(*)::int n from m8.sink`)).rows[0].n).toBe(0);
  });
});

describe('delivery (T-M8-004, T-M8-005)', () => {
  it('TC-M8-04: sent, retried with growing waits, then failed and visible', async () => {
    const c = await makeAccount(w.ctx, ['customer']);
    w.channels.setDown('push');
    await meal('k', c);
    expect((await deliveries())[0]).toMatchObject({ state: 'queued', attempts: 1 });
    await processDue(w.m8);
    expect((await deliveries())[0].attempts).toBe(1); // not due yet: wait is 5 minutes
    w.clock.advanceMinutes(5);
    await processDue(w.m8);
    expect((await deliveries())[0]).toMatchObject({ state: 'failed', attempts: 2 }); // limit is 2 in the test values
    expect(await handset(c)).toHaveLength(0);
  });

  it('TC-M8-04: fails then succeeds on retry', async () => {
    const c = await makeAccount(w.ctx, ['customer']);
    w.channels.failNext('push', 1);
    await meal('k', c);
    w.clock.advanceMinutes(5);
    await processDue(w.m8);
    expect((await deliveries())[0]).toMatchObject({ state: 'sent', attempts: 2 });
    expect(await handset(c)).toHaveLength(1);
  });

  it('delivered is shown only when the channel reports it', async () => {
    const c = await makeAccount(w.ctx, ['customer']);
    w.channels.reportDelivery('push');
    await meal('k', c);
    expect((await deliveries())[0].state).toBe('delivered');
  });

  it('TC-M8-04 / TC-M8-15: the second channel is used when the first is down; an urgent failure alerts operations', async () => {
    const cook = await makeAccount(w.ctx, ['cook']);
    w.channels.setDown('push');
    await requestNotice(w.m8, { module: 'M6' }, { type: 'ops_alert', audience: { account: cook }, data: { kind: 'x', reference: 'y' }, actionKey: 'k0' }).catch(() => {});
    // cooks are not an ops_alert audience; use a cook-facing notice through a role with two channels instead
    const fin = await makeAccount(w.ctx, ['finance']);
    w.channels.setDown('inbox');
    await requestNotice(w.m8, { module: 'M6' }, { type: 'ops_alert', audience: { account: fin }, data: { kind: 'x', reference: 'y' }, actionKey: 'k1', priority: 'urgent' });
    w.clock.advanceMinutes(5); await processDue(w.m8);
    expect((await deliveries())[0]).toMatchObject({ state: 'sent', channel: 'email' });
    expect((await handset(fin))[0].channel).toBe('email');

    const ops = await makeAccount(w.ctx, ['administrator']); // one channel only
    w.channels.setDown('inbox');
    await requestNotice(w.m8, { module: 'M6' }, { type: 'ops_alert', audience: { account: ops }, data: { kind: 'x', reference: 'y' }, actionKey: 'k2', priority: 'urgent' });
    w.clock.advanceMinutes(5); await processDue(w.m8);
    const row = (await w.ctx.db.query(`select state from m8.delivery where account_id=$1`, [ops])).rows[0];
    expect(row.state).toBe('failed');
    expect((await w.ctx.db.query(`select count(*)::int n from platform.outbox where type='UrgentNoticeNotDelivered'`)).rows[0].n).toBe(1);
  });

  it('TC-M8-15: a recipient with no contact detail for the channel fails at once, visibly', async () => {
    const fin = await makeAccount(w.ctx, ['finance']);
    await w.ctx.db.query(`update m1.account set email=null where id=$1`, [fin]);
    w.channels.setDown('inbox');
    await requestNotice(w.m8, { module: 'M6' }, { type: 'ops_alert', audience: { account: fin }, data: { kind: 'x', reference: 'y' }, actionKey: 'k', priority: 'urgent' });
    w.clock.advanceMinutes(5); await processDue(w.m8);
    expect((await deliveries())[0].state).toBe('failed');
    expect((await w.ctx.db.query(`select result from m8.attempt order by id desc limit 1`)).rows[0].result).toBe('failed:no_contact');
  });

  it('urgent notices go first when many are due', async () => {
    const [c1, c2] = [await makeAccount(w.ctx, ['customer']), await makeAccount(w.ctx, ['customer'])];
    const fin = await makeAccount(w.ctx, ['finance']);
    w.channels.setDown('push'); w.channels.setDown('inbox');
    await meal('n1', c1); await meal('n2', c2);
    await requestNotice(w.m8, { module: 'M6' }, { type: 'ops_alert', audience: { account: fin }, data: { kind: 'k', reference: 'r' }, actionKey: 'u', priority: 'urgent' });
    w.channels.setDown('push', false); w.channels.setDown('inbox', false);
    w.clock.advanceMinutes(5);
    await processDue(w.m8);
    const order = (await w.ctx.db.query(`select account_id from m8.sink order by id`)).rows.map((r) => r.account_id);
    expect(order[0]).toBe(fin);
  });

  it('TC-M8-08: recipient language if offered, otherwise the default', async () => {
    const c = await makeAccount(w.ctx, ['customer']);
    await w.ctx.db.query(`update m1.account set language='zz' where id=$1`, [c]);
    await meal('k', c);
    expect((await handset(c))[0].body).toBe('Your meal on Tue will come from Cook 2.');
  });

  it('TC-M8-20: an event already past is delivered with its time shown', async () => {
    const c = await makeAccount(w.ctx, ['customer']);
    await meal('k', c, { eventTime: new Date('2026-03-02T05:00:00Z') });
    expect((await handset(c))[0].body).toContain('(event at 2026-03-02T05:00:00.000Z)');
  });
});

describe('verification codes (T-M8-009) and the log (T-M8-010)', () => {
  it('TC-M8-09 / M8-BR-05: the code reaches the phone but is in no M8 record', async () => {
    const { accountId } = await accounts.selfRegister(w.ctx, { role: 'customer', phone: '+919876511111' });
    await signin.requestCode(w.ctx, '+919876511111');
    const code = await lastCode(w.ctx, accountId);
    expect((await handset(accountId))[0]).toMatchObject({ channel: 'sms' });
    for (const t of ['m8.notice_request', 'm8.delivery', 'm8.attempt', 'm1.sign_in_code']) {
      const rows = await w.ctx.db.query(`select row_to_json(x)::text as j from ${t} x`);
      for (const r of rows.rows) expect(r.j).not.toContain(code);
    }
    await signin.verifyCode(w.ctx, '+919876511111', code);
  });

  it('a failed code send does not reveal anything to the caller, and a new code can be requested', async () => {
    const { accountId } = await accounts.selfRegister(w.ctx, { role: 'customer', phone: '+919876522222' });
    w.channels.failNext('sms', 1);
    expect(await signin.requestCode(w.ctx, '+919876522222')).toEqual({ sent: true });
    expect(await handset(accountId)).toHaveLength(0);
    await signin.requestCode(w.ctx, '+919876522222');
    await signin.verifyCode(w.ctx, '+919876522222', await lastCode(w.ctx, accountId));
    const log = await w.ctx.db.query(`select state from m8.delivery order by created_at`);
    expect(log.rows.map((r) => r.state)).toEqual(['failed', 'sent']);
  });

  it('TC-M8-10 / TC-M8-12: operations read the log (no text, no codes); others are refused; records are append-only', async () => {
    const c = await makeAccount(w.ctx, ['customer']);
    const ops = await makeAccount(w.ctx, ['operations']);
    w.channels.failNext('push', 1);
    const r: any = await meal('k', c);
    w.clock.advanceMinutes(5); await processDue(w.m8);
    const log = await listDeliveryLog(w.m8, ops, { requestId: r.requestId });
    expect(log).toHaveLength(1);
    expect(log[0].attempt_log.map((a: any) => a.result)).toEqual(['failed:send_failed', 'sent']);
    expect(JSON.stringify(log)).not.toContain('Cook 2');
    await rejects(listDeliveryLog(w.m8, c, {}), 'not_authorised');
    await expect(w.ctx.db.query(`update m8.attempt set result='x'`)).rejects.toThrow(/append-only/);
    await expect(w.ctx.db.query(`delete from m8.attempt`)).rejects.toThrow(/append-only/);
  });
});
