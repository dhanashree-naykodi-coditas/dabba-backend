import { createHash } from 'node:crypto';
import type { Q } from '../platform/db.js';
import { accessRecord, changeRecord } from './audit.js';
import { checkAccess } from './access.js';
import { grantRole, ROLES, type Role } from './roles.js';
import { getParameter } from './parameters.js';
import { Refused, type Caller, type Ctx } from './context.js';

export const normPhone = (p?: string | null) => (p ? p.replace(/[^\d+]/g, '') : null);
export const normEmail = (e?: string | null) => (e ? e.trim().toLowerCase() : null);
/** Rate-limit key: a hash, so the attempt log holds no contact detail. */
export const subjectOf = (identifier: string) =>
  createHash('sha256').update(identifier.includes('@') ? normEmail(identifier)! : normPhone(identifier)!).digest('hex');

export interface NewAccount { phone?: string; email?: string; displayName?: string; language?: string }

async function insertAccount(q: Q, now: Date, a: NewAccount, createdBy: string | null) {
  if (!a.phone && !a.email) throw new Refused('identifier_required');
  try {
    const r = await q.query(
      `insert into m1.account(phone,email,display_name,language,created_by,created_at) values ($1,$2,$3,$4,$5,$6) returning id`,
      [normPhone(a.phone), normEmail(a.email), a.displayName ?? null, a.language ?? null, createdBy, now]);
    return r.rows[0].id as string;
  } catch (e: any) {
    if (e.code === '23505') throw new Refused('identifier_in_use'); // M1-EC-03
    throw e;
  }
}

/** Customers sign up on their own. Every other role is refused (AC-M1-16). */
export async function selfRegister(ctx: Ctx, a: NewAccount & { role: Role }) {
  const now = ctx.clock.now();
  if (a.role !== 'customer') {
    await accessRecord(ctx.db, now, 'refused_change', null, null, `self_registration:${a.role}`);
    throw new Refused('self_registration_not_allowed');
  }
  return ctx.db.tx(async (q) => {
    const id = await insertAccount(q, now, a, null);
    await grantRole(q, now, null, id, 'customer');
    return { accountId: id };
  });
}

/** Cook and rider accounts by operations; operations, lead, administrator and finance by an administrator. */
export async function createAccount(ctx: Ctx, actor: string, a: NewAccount & { role: Role }) {
  const now = ctx.clock.now();
  if (!ROLES.includes(a.role) || a.role === 'customer') throw new Refused('use_self_registration');
  const info = a.role === 'cook' ? 'account.cook' : a.role === 'rider' ? 'account.rider' : 'account.staff';
  const d = await checkAccess(ctx, actor, 'create', info);
  if (!d.allow) {
    await accessRecord(ctx.db, now, 'refused_change', actor, null, `create:${info}`);
    throw new Refused('not_authorised');
  }
  return ctx.db.tx(async (q) => {
    const id = await insertAccount(q, now, a, actor);
    await grantRole(q, now, actor, id, a.role);
    return { accountId: id };
  });
}

export async function deactivateAccount(ctx: Ctx, actor: string, accountId: string) {
  const now = ctx.clock.now();
  const d = await checkAccess(ctx, actor, 'deactivate', 'account');
  if (!d.allow) {
    await accessRecord(ctx.db, now, 'refused_change', actor, accountId, 'deactivate');
    throw new Refused('not_authorised');
  }
  await ctx.db.tx(async (q) => {
    await q.query(`update m1.account set status='deactivated' where id=$1 and status in ('invited','active')`, [accountId]);
    await q.query(`update m1.session set ended_at=$2 where account_id=$1 and ended_at is null`, [accountId, now]);
    await changeRecord(q, now, 'account_deactivated', actor, accountId, undefined, undefined);
  });
  return { done: true };
}

const CONTACT_READERS = ['M8'];
/** Only M8 may call this (AC-M1-19). Others are refused and the refusal recorded. */
export async function getContactDetails(ctx: Ctx, caller: Caller, accountId: string) {
  if (!CONTACT_READERS.includes(caller.module)) {
    await accessRecord(ctx.db, ctx.clock.now(), 'refused_contact_read', null, accountId, `caller:${caller.module}`);
    throw new Refused('caller_not_allowed');
  }
  const a = (await ctx.db.query(`select phone,email,language from m1.account where id=$1`, [accountId])).rows[0];
  if (!a) throw new Refused('no_such_account');
  const missing = (['phone', 'email', 'language'] as const).filter((k) => !a[k]);
  return { phone: a.phone as string | null, email: a.email as string | null, language: a.language as string | null, missing };
}

const FIND_CALLERS = ['M2', 'signup'];
/** Yes or no only, never a profile. */
export async function findCustomerByIdentifier(ctx: Ctx, caller: Caller, id: { phone?: string; email?: string }) {
  if (!FIND_CALLERS.includes(caller.module)) throw new Refused('caller_not_allowed');
  const r = await ctx.db.query(
    `select 1 from m1.account a join m1.role_assignment ra on ra.account_id=a.id and ra.role='customer'
     where a.phone=$1 or a.email=$2 limit 1`, [normPhone(id.phone), normEmail(id.email)]);
  return r.rows.length > 0;
}

export async function recordPersonalDataView(ctx: Ctx, actor: string, recordRef: string) {
  const d = await checkAccess(ctx, actor, 'record', 'personal_data_view');
  if (!d.allow) throw new Refused('not_authorised');
  await accessRecord(ctx.db, ctx.clock.now(), 'personal_data_view', actor, recordRef, 'view');
}

/** Closing needs a fresh code (signin.requestPurposeCode / verifyPurposeCode). Data stays until the retention period ends. */
export async function closeAccount(ctx: Ctx, accountId: string) {
  const now = ctx.clock.now();
  await ctx.db.tx(async (q) => {
    await q.query(`update m1.account set status='closed', closed_at=$2 where id=$1 and status in ('invited','active','deactivated')`, [accountId, now]);
    await q.query(`update m1.session set ended_at=$2 where account_id=$1 and ended_at is null`, [accountId, now]);
    await q.query(`update m1.role_assignment set to_at=$2 where account_id=$1 and to_at is null`, [accountId, now]);
    await changeRecord(q, now, 'account_closed', accountId, accountId, undefined, undefined);
  });
}

/** M1-FR-019: after the retention period, personal fields go; the row and its id stay as the anonymous key. */
export async function anonymiseDue(ctx: Ctx) {
  const now = ctx.clock.now();
  const p = await getParameter(ctx, 'm1.retention_days', now);
  if (!p.set) return { anonymised: 0 };
  const r = await ctx.db.query(
    `update m1.account set phone=null,email=null,display_name=null,language=null,status='anonymised',anonymised_at=$1
     where status='closed' and closed_at + make_interval(days => $2::int) <= $1 returning id`, [now, p.value as number]);
  for (const row of r.rows) await changeRecord(ctx.db, now, 'account_anonymised', null, row.id, undefined, undefined);
  return { anonymised: r.rows.length };
}

const IDENTITY_READERS = ['M2'];
/** For the one-trial rule (BR-007): whether phone and email are verified, and one-way hashes to compare. Never the contact itself. */
export async function getVerifiedIdentity(ctx: Ctx, caller: Caller, accountId: string) {
  if (!IDENTITY_READERS.includes(caller.module)) throw new Refused('caller_not_allowed');
  const a = (await ctx.db.query(`select phone,email,status,email_verified_at from m1.account where id=$1`, [accountId])).rows[0];
  if (!a) throw new Refused('no_such_account');
  const h = (s: string | null) => (s ? createHash('sha256').update(s).digest('hex') : null);
  return { phoneVerified: a.status === 'active' && !!a.phone, emailVerified: !!a.email_verified_at, phoneHash: h(a.phone), emailHash: h(a.email) };
}
