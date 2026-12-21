import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { accounts, authorize, compliance, parameters, signin } from '../src/m1/index.js';
import { emit, handleOnce, isNewer } from '../src/platform/events.js';
import { closeDb, freshWorld, lastCode, makeAccount, rejects, setSignInTestValues, setTestValue, signInAs, type World } from './helpers.js';

let w: World;
beforeEach(async () => { w = await freshWorld(); await setSignInTestValues(w.ctx); });
afterAll(closeDb);

describe('accounts', () => {
  it('TC-M1-14 / AC-M1-11: a second account with the same phone or email is refused', async () => {
    await accounts.selfRegister(w.ctx, { role: 'customer', phone: '+91 98765 43210', email: 'A@Example.test' });
    await rejects(accounts.selfRegister(w.ctx, { role: 'customer', phone: '+919876543210', email: 'b@example.test' }), 'identifier_in_use');
    await rejects(accounts.selfRegister(w.ctx, { role: 'customer', phone: '+919000000000', email: 'a@example.TEST' }), 'identifier_in_use');
    expect(await accounts.findCustomerByIdentifier(w.ctx, { module: 'M2' }, { phone: '+919876543210' })).toBe(true);
    expect(await accounts.findCustomerByIdentifier(w.ctx, { module: 'M2' }, { phone: '+910000000000' })).toBe(false);
    await rejects(accounts.findCustomerByIdentifier(w.ctx, { module: 'M5' }, { phone: '+919876543210' }), 'caller_not_allowed');
  });

  it('TC-M1-23 / AC-M1-16: self-registration only for customers; authorised creation of the others', async () => {
    for (const role of ['cook', 'rider', 'operations'] as const) {
      await rejects(accounts.selfRegister(w.ctx, { role, phone: '+911111111111' }), 'self_registration_not_allowed');
    }
    const ops = await makeAccount(w.ctx, ['operations']);
    const admin = await makeAccount(w.ctx, ['administrator']);
    const cook = await accounts.createAccount(w.ctx, ops, { role: 'cook', phone: '+912222222221' });
    await accounts.createAccount(w.ctx, ops, { role: 'rider', phone: '+912222222222' });
    await accounts.createAccount(w.ctx, admin, { role: 'operations', phone: '+912222222223' });
    expect(cook.accountId).toBeTruthy();
    await rejects(accounts.createAccount(w.ctx, ops, { role: 'operations', phone: '+912222222224' }), 'not_authorised'); // only an administrator
    const cust = await makeAccount(w.ctx, ['customer']);
    await rejects(accounts.createAccount(w.ctx, cust, { role: 'cook', phone: '+912222222225' }), 'not_authorised');
  });

  it('TC-M1-22 / AC-M1-15: an operations view of personal data is recorded with no content', async () => {
    const ops = await makeAccount(w.ctx, ['operations']);
    const cust = await makeAccount(w.ctx, ['customer']);
    await accounts.recordPersonalDataView(w.ctx, ops, cust);
    const r = await w.ctx.db.query(`select actor, record_ref, detail from m1.access_record where kind='personal_data_view'`);
    expect(r.rows).toEqual([{ actor: ops, record_ref: cust, detail: 'view' }]);
    await rejects(accounts.recordPersonalDataView(w.ctx, cust, cust), 'not_authorised');
  });
});

describe('sign-in', () => {
  it('a customer signs up, receives a code in the sink, and signs in; no second step', async () => {
    const { accountId } = await accounts.selfRegister(w.ctx, { role: 'customer', phone: '+919876500001' });
    await signin.requestCode(w.ctx, '+919876500001');
    const s = await signin.verifyCode(w.ctx, '+919876500001', await lastCode(w.ctx, accountId));
    expect(s.secondStepRequired).toBe(false);
    expect((await authorize(w.ctx, s.token, 'open', 'interface:customer')).allow).toBe(true);
    expect((await w.ctx.db.query(`select status from m1.account where id=$1`, [accountId])).rows[0].status).toBe('active');
  });

  it('a code stored in the database is hashed, expires, and works once', async () => {
    const { accountId } = await accounts.selfRegister(w.ctx, { role: 'customer', phone: '+919876500002' });
    await signin.requestCode(w.ctx, '+919876500002');
    const code = await lastCode(w.ctx, accountId);
    const row = (await w.ctx.db.query(`select code_hash from m1.sign_in_code`)).rows[0];
    expect(row.code_hash).not.toContain(code);
    await signin.verifyCode(w.ctx, '+919876500002', code);
    await rejects(signin.verifyCode(w.ctx, '+919876500002', code), 'invalid_code');
    await signin.requestCode(w.ctx, '+919876500002');
    const c2 = await lastCode(w.ctx, accountId);
    w.clock.advanceMinutes(11);
    await rejects(signin.verifyCode(w.ctx, '+919876500002', c2), 'invalid_code');
  });

  it('requesting a code for an unknown number looks the same (no enumeration)', async () => {
    expect(await signin.requestCode(w.ctx, '+910000000001')).toEqual({ sent: true });
    expect((await w.ctx.db.query(`select count(*)::int n from m8.sink`)).rows[0].n).toBe(0);
  });

  it('TC-M1-24 / AC-M1-17: operations need the second step; an idle session ends', async () => {
    const ops = await makeAccount(w.ctx, ['operations']);
    const token = await signInAs(w.ctx, ops);
    expect((await authorize(w.ctx, token, 'open', 'interface:operations')).allow).toBe(true);
    w.clock.advanceMinutes(29);
    expect((await authorize(w.ctx, token, 'open', 'interface:operations')).allow).toBe(true);
    w.clock.advanceMinutes(31);
    expect((await authorize(w.ctx, token, 'open', 'interface:operations')).allow).toBe(false);
  });

  it('a wrong second-step code is refused', async () => {
    const ops = await makeAccount(w.ctx, ['operations']);
    const a = (await w.ctx.db.query(`select phone from m1.account where id=$1`, [ops])).rows[0];
    await signin.requestCode(w.ctx, a.phone);
    const s = await signin.verifyCode(w.ctx, a.phone, await lastCode(w.ctx, ops));
    const p = (await signin.authenticate(w.ctx, s.token))!;
    await signin.requestSecondStep(w.ctx, p);
    await rejects(signin.completeSecondStep(w.ctx, p, '000000'), 'invalid_code');
  });

  it('TC-M1-25 / AC-M1-18: requests and failures are limited, then allowed again after the window', async () => {
    const { accountId } = await accounts.selfRegister(w.ctx, { role: 'customer', phone: '+919876500003' });
    for (let i = 0; i < 3; i++) await signin.requestCode(w.ctx, '+919876500003');
    await rejects(signin.requestCode(w.ctx, '+919876500003'), 'too_many_requests');
    for (let i = 0; i < 3; i++) await rejects(signin.verifyCode(w.ctx, '+919876500003', '999999'), 'invalid_code');
    await rejects(signin.verifyCode(w.ctx, '+919876500003', await lastCode(w.ctx, accountId)), 'blocked');
    w.clock.advanceMinutes(16);
    await signin.requestCode(w.ctx, '+919876500003');
    await signin.verifyCode(w.ctx, '+919876500003', await lastCode(w.ctx, accountId));
  });

  it('TC-M1-25: a deactivated account is denied at the next request', async () => {
    const admin = await makeAccount(w.ctx, ['administrator']);
    const cust = await makeAccount(w.ctx, ['customer']);
    const token = await signInAs(w.ctx, cust);
    expect((await authorize(w.ctx, token, 'open', 'interface:customer')).allow).toBe(true);
    await accounts.deactivateAccount(w.ctx, admin, cust);
    expect((await authorize(w.ctx, token, 'open', 'interface:customer')).allow).toBe(false);
    await rejects(accounts.deactivateAccount(w.ctx, cust, admin), 'not_authorised');
  });

  it('a forged or missing token is denied', async () => {
    const cust = await makeAccount(w.ctx, ['customer']);
    const token = await signInAs(w.ctx, cust);
    expect((await authorize(w.ctx, token.slice(0, -2) + 'aa', 'open', 'interface:customer')).allow).toBe(false);
    expect((await authorize(w.ctx, 'garbage', 'open', 'interface:customer')).allow).toBe(false);
  });

  it('with a sign-in limit not set, sign-in is refused (no hidden default)', async () => {
    const w2 = await freshWorld();
    await accounts.selfRegister(w2.ctx, { role: 'customer', phone: '+919876500004' });
    await rejects(signin.requestCode(w2.ctx, '+919876500004'), 'parameter_not_set');
  });

  it('fixed test code works only through the local config', async () => {
    const ctx = { ...w.ctx, config: { ...w.ctx.config, fixedTestCode: '123456' } };
    const { accountId } = await accounts.selfRegister(ctx, { role: 'customer', phone: '+919876500005' });
    await signin.requestCode(ctx, '+919876500005');
    expect(await lastCode(ctx, accountId)).toBe('123456');
    const { loadConfig } = await import('../src/platform/config.js');
    expect(() => loadConfig({})).toThrow(/DABBA_ENV/);
    expect(() => loadConfig({ DABBA_ENV: 'production' })).toThrow(/DABBA_ENV/);
  });
});

describe('closure, consent, incidents, events', () => {
  it('TC-M1-29 / AC-M1-22: records stay during retention; personal data is anonymised after', async () => {
    await setTestValue(w.ctx, 'm1.retention_days', 30);
    const cust = await makeAccount(w.ctx, ['customer']);
    await signin.requestPurposeCode(w.ctx, cust, 'close_account');
    expect(await signin.verifyPurposeCode(w.ctx, cust, 'close_account', await lastCode(w.ctx, cust))).toBe(true);
    await accounts.closeAccount(w.ctx, cust);
    w.clock.advanceMinutes(60 * 24 * 29);
    expect((await accounts.anonymiseDue(w.ctx)).anonymised).toBe(0);
    expect((await w.ctx.db.query(`select phone from m1.account where id=$1`, [cust])).rows[0].phone).not.toBeNull();
    w.clock.advanceMinutes(60 * 24 * 2);
    expect((await accounts.anonymiseDue(w.ctx)).anonymised).toBe(1);
    const row = (await w.ctx.db.query(`select phone,email,display_name,status from m1.account where id=$1`, [cust])).rows[0];
    expect(row).toEqual({ phone: null, email: null, display_name: null, status: 'anonymised' });
    expect((await authorize(w.ctx, 'x.y', 'open', 'interface:customer')).allow).toBe(false);
  });

  it('retention not set: nothing is anonymised', async () => {
    const cust = await makeAccount(w.ctx, ['customer']);
    await accounts.closeAccount(w.ctx, cust);
    w.clock.advanceMinutes(60 * 24 * 4000);
    expect((await accounts.anonymiseDue(w.ctx)).anonymised).toBe(0);
  });

  it('TC-M1-32 / AC-M1-25: consent version and time are recorded; withdrawal stops the processing', async () => {
    const cust = await makeAccount(w.ctx, ['customer']);
    await compliance.giveConsent(w.ctx, cust, 'marketing', 'v1');
    expect(await compliance.hasConsent(w.ctx, cust, 'marketing')).toBe(true);
    await compliance.withdrawConsent(w.ctx, cust, 'marketing');
    expect(await compliance.hasConsent(w.ctx, cust, 'marketing')).toBe(false);
    const rows = await w.ctx.db.query(`select kind, text_version from m1.consent_record order by id`);
    expect(rows.rows).toEqual([{ kind: 'given', text_version: 'v1' }, { kind: 'withdrawn', text_version: 'v1' }]);
  });

  it('TC-M1-33 / AC-M1-26: a breach alerts administrators and requests a notice per affected account', async () => {
    const admin = await makeAccount(w.ctx, ['administrator']);
    const [c1, c2] = [await makeAccount(w.ctx, ['customer']), await makeAccount(w.ctx, ['customer'])];
    await compliance.recordIncident(w.ctx, admin, { what: 'test', foundAt: w.clock.now(), affected: [c1, c2] });
    const ev = await w.ctx.db.query(`select type, count(*)::int n from platform.outbox group by type order by type`);
    expect(ev.rows).toEqual([{ type: 'AdministratorAlert', n: 1 }, { type: 'EssentialNoticeRequested', n: 2 }]);
    await rejects(compliance.recordIncident(w.ctx, c1, { what: 'x', foundAt: w.clock.now(), affected: [] }), 'not_authorised');
  });

  it('TC-M1-31 / AC-M1-24: a repeated event changes nothing; reversed order ends in the same state', async () => {
    const at = w.clock.now();
    let applied = 0;
    expect(await handleOnce(w.ctx.db, 'M8', 'evt-1', at, async () => { applied++; })).toBe(true);
    expect(await handleOnce(w.ctx.db, 'M8', 'evt-1', at, async () => { applied++; })).toBe(false);
    expect(applied).toBe(1);
    await emit(w.ctx.db, 'evt-1', 'X', {}, at); await emit(w.ctx.db, 'evt-1', 'X', {}, at);
    expect((await w.ctx.db.query(`select count(*)::int n from platform.outbox where key='evt-1'`)).rows[0].n).toBe(1);
    const run = (events: number[]) => { let state: number | null = null; for (const e of events) if (isNewer(state, e)) state = e; return state; };
    expect(run([1, 2])).toBe(run([2, 1]));
  });
});
