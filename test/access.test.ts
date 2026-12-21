import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { access, accounts, authorize, roles } from '../src/m1/index.js';
import { closeDb, freshWorld, makeAccount, rejects, setSignInTestValues, signInAs, type World } from './helpers.js';

let w: World;
beforeEach(async () => { w = await freshWorld(); await setSignInTestValues(w.ctx); });
afterAll(closeDb);

const can = async (id: string, action: string, info: string, subject?: string) => (await access.checkAccess(w.ctx, id, action, info, subject)).allow;

describe('access decision', () => {
  it('TC-M1-01/02: interfaces are separate per role', async () => {
    const [cust, cook, rider, ops] = await Promise.all([makeAccount(w.ctx, ['customer']), makeAccount(w.ctx, ['cook']), makeAccount(w.ctx, ['rider']), makeAccount(w.ctx, ['operations'])]);
    for (const id of [cust, cook, rider]) {
      expect(await can(id, 'open', 'interface:operations')).toBe(false);
      expect(await can(id, 'create', 'account.staff')).toBe(false);
    }
    expect(await can(ops, 'open', 'interface:operations')).toBe(true);
    expect(await can(cust, 'open', 'interface:customer')).toBe(true);
    expect(await can(cust, 'open', 'interface:cook')).toBe(false);
    expect(await can(cook, 'open', 'interface:rider')).toBe(false);
    expect(await can(rider, 'open', 'interface:customer')).toBe(false);
  });

  it('TC-M1-03: only operations sees customer and cook information', async () => {
    const [ops, cust, cook, rider] = await Promise.all([makeAccount(w.ctx, ['operations']), makeAccount(w.ctx, ['customer']), makeAccount(w.ctx, ['cook']), makeAccount(w.ctx, ['rider'])]);
    for (const info of ['customer.contact', 'customer.address', 'customer.allergies', 'cook.contact', 'cook.address']) {
      expect(await can(ops, 'view', info, cust)).toBe(true);
      for (const id of [cust, cook, rider]) expect(await can(id, 'view', info, cust)).toBe(false);
    }
  });

  it('TC-M1-04: a denial is identical for an existing and a non-existing record', async () => {
    const cust = await makeAccount(w.ctx, ['customer']);
    const other = await makeAccount(w.ctx, ['customer']);
    const a = await access.checkAccess(w.ctx, cust, 'view', 'account', other);
    const b = await access.checkAccess(w.ctx, cust, 'view', 'account', '11111111-1111-1111-1111-111111111111');
    expect(a).toEqual(b);
    expect(a.allow).toBe(false);
    expect((await access.checkAccess(w.ctx, cust, 'view', 'something.unlisted')).allow).toBe(false);
  });

  it('TC-M1-05: cook sees allergies of an assigned customer, not phone or address, nor other customers', async () => {
    const cook = await makeAccount(w.ctx, ['cook']);
    const mine = await makeAccount(w.ctx, ['customer']);
    const other = await makeAccount(w.ctx, ['customer']);
    w.assigned.add(`${cook}|${mine}|customer.allergies`);
    w.assigned.add(`${cook}|${mine}|customer.display_name`);
    expect(await can(cook, 'view', 'customer.allergies', mine)).toBe(true);
    expect(await can(cook, 'view', 'customer.contact', mine)).toBe(false);
    expect(await can(cook, 'view', 'customer.address', mine)).toBe(false);
    expect(await can(cook, 'view', 'customer.allergies', other)).toBe(false);
  });

  it('rider sees the address of an assigned task but never allergies', async () => {
    const rider = await makeAccount(w.ctx, ['rider']);
    const c = await makeAccount(w.ctx, ['customer']);
    w.assigned.add(`${rider}|${c}|customer.address`);
    w.assigned.add(`${rider}|${c}|customer.allergies`);
    expect(await can(rider, 'view', 'customer.address', c)).toBe(true);
    expect(await can(rider, 'view', 'customer.allergies', c)).toBe(false);
  });

  it('TC-M1-06: no one reads another person\'s account', async () => {
    for (const role of ['customer', 'cook', 'rider'] as const) {
      const a = await makeAccount(w.ctx, [role]);
      const b = await makeAccount(w.ctx, [role]);
      expect(await can(a, 'view', 'account', a)).toBe(true);
      expect(await can(a, 'view', 'account', b)).toBe(false);
    }
  });

  it('TC-M1-07: role changes take effect at the next request, also within a session', async () => {
    const admin = await makeAccount(w.ctx, ['administrator']);
    const user = await makeAccount(w.ctx, ['customer']);
    expect(await can(user, 'open', 'interface:operations')).toBe(false);
    await roles.assignRole(w.ctx, admin, user, 'operations');
    expect(await can(user, 'open', 'interface:operations')).toBe(true);
    await roles.removeRole(w.ctx, admin, user, 'operations');
    expect(await can(user, 'open', 'interface:operations')).toBe(false);
  });

  it('TC-M1-08: if the role cannot be determined the request is denied', async () => {
    const id = await makeAccount(w.ctx, ['operations']);
    const broken = { ...w.ctx, db: { ...w.ctx.db, query: async () => { throw new Error('db down'); } } } as any;
    expect((await access.checkAccess(broken, id, 'open', 'interface:operations')).allow).toBe(false);
    expect((await access.checkAccess(w.ctx, '22222222-2222-2222-2222-222222222222', 'open', 'interface:operations')).allow).toBe(false);
  });

  it('TC-M1-18/27: a person with two roles gets what each role allows, and no more', async () => {
    const id = await makeAccount(w.ctx, ['customer', 'operations']);
    expect(await can(id, 'open', 'interface:customer')).toBe(true);
    expect(await can(id, 'open', 'interface:operations')).toBe(true);
    expect(await can(id, 'open', 'interface:cook')).toBe(false);
  });

  it('TC-M1-12: lead holders are exactly those assigned; the last lead cannot be removed', async () => {
    const admin = await makeAccount(w.ctx, ['administrator']);
    const [l1, l2] = [await makeAccount(w.ctx, ['operations']), await makeAccount(w.ctx, ['operations'])];
    await roles.assignRole(w.ctx, admin, l1, 'lead');
    await roles.assignRole(w.ctx, admin, l2, 'lead');
    expect((await roles.listAccountsWithRole(w.ctx, { module: 'M6' }, 'lead')).sort()).toEqual([l1, l2].sort());
    await roles.removeRole(w.ctx, admin, l1, 'lead');
    await rejects(roles.removeRole(w.ctx, admin, l2, 'lead'), 'last_lead');
    await rejects(roles.listAccountsWithRole(w.ctx, { module: 'M2' }, 'lead'), 'caller_not_allowed');
  });

  it('TC-M1-21/27: nobody assigns a role to themselves; separation works on the account', async () => {
    const admin = await makeAccount(w.ctx, ['administrator', 'operations']);
    await rejects(roles.assignRole(w.ctx, admin, admin, 'lead'), 'self_assignment');
    expect((await roles.checkSeparation(w.ctx, { requester: admin, decider: admin, kind: 'approve' })).allowed).toBe(false);
    const other = await makeAccount(w.ctx, ['administrator']);
    expect((await roles.checkSeparation(w.ctx, { requester: admin, decider: other, kind: 'approve' })).allowed).toBe(true);
    const r = await w.ctx.db.query(`select count(*)::int n from m1.access_record where kind='separation_refused'`);
    expect(r.rows[0].n).toBe(2);
  });

  it('TC-M1-17: AssignRole twice gives one assignment', async () => {
    const admin = await makeAccount(w.ctx, ['administrator']);
    const u = await makeAccount(w.ctx, ['operations']);
    await roles.assignRole(w.ctx, admin, u, 'lead');
    await roles.assignRole(w.ctx, admin, u, 'lead');
    const n = await w.ctx.db.query(`select count(*)::int n from m1.role_assignment where account_id=$1 and role='lead'`, [u]);
    expect(n.rows[0].n).toBe(1);
  });

  it('TC-M1-26: only M8 reads contact details; others are refused and recorded; missing detail is reported', async () => {
    const id = await makeAccount(w.ctx, ['customer']);
    await w.ctx.db.query(`update m1.account set phone=null where id=$1`, [id]);
    const d = await accounts.getContactDetails(w.ctx, { module: 'M8' }, id);
    expect(d.phone).toBeNull();
    expect(d.missing).toEqual(['phone']);
    expect(Object.keys(d).sort()).toEqual(['email', 'language', 'missing', 'phone']);
    await rejects(accounts.getContactDetails(w.ctx, { module: 'M6' }, id), 'caller_not_allowed');
    const ops = await makeAccount(w.ctx, ['operations']);
    await rejects(accounts.getContactDetails(w.ctx, { module: 'ops-app' }, ops), 'caller_not_allowed');
    const r = await w.ctx.db.query(`select count(*)::int n from m1.access_record where kind='refused_contact_read'`);
    expect(r.rows[0].n).toBe(2);
  });

  it('authorize: staff roles count only after the second step', async () => {
    const ops = await makeAccount(w.ctx, ['operations']);
    const a = (await w.ctx.db.query(`select phone from m1.account where id=$1`, [ops])).rows[0];
    const { signin } = await import('../src/m1/index.js');
    await signin.requestCode(w.ctx, a.phone);
    const { lastCode } = await import('./helpers.js');
    const s = await signin.verifyCode(w.ctx, a.phone, await lastCode(w.ctx, ops));
    expect(s.secondStepRequired).toBe(true);
    expect((await authorize(w.ctx, s.token, 'open', 'interface:operations')).allow).toBe(false);
    const token = await signInAs(w.ctx, ops);
    expect((await authorize(w.ctx, token, 'open', 'interface:operations')).allow).toBe(true);
  });
});
