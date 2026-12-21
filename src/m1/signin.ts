import { createHash, createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { rolesOf, STAFF_ROLES } from './roles.js';
import { getParameter } from './parameters.js';
import { normEmail, normPhone, subjectOf } from './accounts.js';
import { Refused, type Ctx } from './context.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const safeEq = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

/** Limits come from the registry. If one is not set, sign-in is refused: no hidden defaults (M1-FR-012). */
async function num(ctx: Ctx, name: string): Promise<number> {
  const p = await getParameter(ctx, name);
  if (!p.set) throw new Refused('parameter_not_set');
  return p.value as number;
}

async function countAttempts(ctx: Ctx, subject: string, kind: string) {
  const windowMin = await num(ctx, 'm1.block_window_minutes');
  const since = new Date(ctx.clock.now().getTime() - windowMin * 60000);
  const r = await ctx.db.query(`select count(*)::int n from m1.auth_attempt where subject_hash=$1 and kind=$2 and at>$3`, [subject, kind, since]);
  return r.rows[0].n as number;
}
const note = (ctx: Ctx, subject: string, kind: string) =>
  ctx.db.query(`insert into m1.auth_attempt(subject_hash,kind,at) values ($1,$2,$3)`, [subject, kind, ctx.clock.now()]);

async function findByIdentifier(ctx: Ctx, identifier: string) {
  const r = await ctx.db.query(`select id, phone, email, status from m1.account where phone=$1 or email=$2`,
    [normPhone(identifier), normEmail(identifier)]);
  return r.rows[0] as { id: string; phone: string | null; email: string | null; status: string } | undefined;
}

async function issueCode(ctx: Ctx, acct: { id: string; phone: string | null; email: string | null }, purpose: string) {
  const now = ctx.clock.now();
  // A fixed code is honoured only when the environment is 'local' (config also refuses any other environment).
  const code = ctx.config.env === 'local' && ctx.config.fixedTestCode ? ctx.config.fixedTestCode : String(randomInt(0, 1000000)).padStart(6, '0');
  const expiry = await num(ctx, 'm1.code_expiry_minutes');
  // A new code replaces the old one (M8-EC-12).
  await ctx.db.query(`update m1.sign_in_code set used_at=$3 where account_id=$1 and purpose=$2 and used_at is null`, [acct.id, purpose, now]);
  const id = (await ctx.db.query(
    `insert into m1.sign_in_code(account_id,purpose,code_hash,expires_at,created_at) values ($1,$2,'pending',$3,$4) returning id`,
    [acct.id, purpose, new Date(now.getTime() + expiry * 60000), now])).rows[0].id as string;
  await ctx.db.query(`update m1.sign_in_code set code_hash=$2 where id=$1`, [id, sha(id + code)]);
  await ctx.sink.sendVerificationCode({
    accountId: acct.id, channel: acct.phone ? 'sms' : 'email', to: (acct.phone ?? acct.email)!, purpose, code, at: now,
  });
}

async function checkCode(ctx: Ctx, accountId: string, purpose: string, code: string) {
  const now = ctx.clock.now();
  const row = (await ctx.db.query(
    `select id, code_hash from m1.sign_in_code where account_id=$1 and purpose=$2 and used_at is null and expires_at>$3
     order by created_at desc limit 1`, [accountId, purpose, now])).rows[0];
  if (!row || !safeEq(row.code_hash, sha(row.id + code))) return false;
  await ctx.db.query(`update m1.sign_in_code set used_at=$2 where id=$1`, [row.id, now]);
  return true;
}

/** Same answer whether or not the account exists (no enumeration). Rate limited (AC-M1-18). */
export async function requestCode(ctx: Ctx, identifier: string) {
  const subject = subjectOf(identifier);
  const limit = await num(ctx, 'm1.code_request_limit');
  if ((await countAttempts(ctx, subject, 'code_request')) >= limit) throw new Refused('too_many_requests');
  await note(ctx, subject, 'code_request');
  const acct = await findByIdentifier(ctx, identifier);
  if (acct && ['invited', 'active'].includes(acct.status)) await issueCode(ctx, acct, 'sign_in');
  return { sent: true };
}

const sign = (ctx: Ctx, id: string) => createHmac('sha256', ctx.config.sessionSecret).update(id).digest('hex');

export async function verifyCode(ctx: Ctx, identifier: string, code: string) {
  const now = ctx.clock.now();
  const subject = subjectOf(identifier);
  const limit = await num(ctx, 'm1.failed_attempt_limit');
  if ((await countAttempts(ctx, subject, 'failed_signin')) >= limit) throw new Refused('blocked');
  const acct = await findByIdentifier(ctx, identifier);
  if (!acct || !['invited', 'active'].includes(acct.status) || !(await checkCode(ctx, acct.id, 'sign_in', code))) {
    await note(ctx, subject, 'failed_signin');
    throw new Refused('invalid_code');
  }
  if (acct.status === 'invited') await ctx.db.query(`update m1.account set status='active' where id=$1`, [acct.id]);
  const staff = (await rolesOf(ctx.db, acct.id, now)).some((r) => STAFF_ROLES.includes(r));
  const sid = (await ctx.db.query(
    `insert into m1.session(account_id,created_at,last_seen_at,second_step_done) values ($1,$2,$2,$3) returning id`,
    [acct.id, now, !staff])).rows[0].id as string;
  return { token: `${sid}.${sign(ctx, sid)}`, secondStepRequired: staff, accountId: acct.id };
}

export interface Principal { accountId: string; sessionId: string; secondStepDone: boolean }

/** Called on every request. Ends the session on deactivation (AC-M1-18) and, for staff, on idle (AC-M1-17). */
export async function authenticate(ctx: Ctx, token: string): Promise<Principal | null> {
  try {
    const [sid, sig] = token.split('.');
    if (!sid || !sig || !safeEq(sign(ctx, sid), sig)) return null;
    const s = (await ctx.db.query(
      `select s.*, a.status from m1.session s join m1.account a on a.id=s.account_id where s.id=$1`, [sid])).rows[0];
    if (!s || s.ended_at || s.status !== 'active') return null;
    const now = ctx.clock.now();
    if ((await rolesOf(ctx.db, s.account_id, now)).some((r) => STAFF_ROLES.includes(r))) {
      const idle = await num(ctx, 'm1.ops_idle_minutes');
      if (now.getTime() - new Date(s.last_seen_at).getTime() > idle * 60000) {
        await ctx.db.query(`update m1.session set ended_at=$2 where id=$1`, [sid, now]);
        return null;
      }
    }
    await ctx.db.query(`update m1.session set last_seen_at=$2 where id=$1`, [sid, now]);
    return { accountId: s.account_id, sessionId: sid, secondStepDone: s.second_step_done };
  } catch { return null; }
}

export async function requestSecondStep(ctx: Ctx, p: Principal) {
  const a = (await ctx.db.query(`select id, phone, email from m1.account where id=$1`, [p.accountId])).rows[0];
  await issueCode(ctx, a, 'second_step');
}
export async function completeSecondStep(ctx: Ctx, p: Principal, code: string) {
  const subject = sha(`second-step:${p.accountId}`); // per-account key, hashed
  const limit = await num(ctx, 'm1.failed_attempt_limit');
  if ((await countAttempts(ctx, subject, 'failed_signin')) >= limit) throw new Refused('blocked');
  if (!(await checkCode(ctx, p.accountId, 'second_step', code))) {
    await note(ctx, subject, 'failed_signin');
    throw new Refused('invalid_code');
  }
  await ctx.db.query(`update m1.session set second_step_done=true where id=$1`, [p.sessionId]);
}

export async function signOut(ctx: Ctx, p: Principal) {
  await ctx.db.query(`update m1.session set ended_at=$2 where id=$1`, [p.sessionId, ctx.clock.now()]);
}

/** Closing an account needs a fresh code (M1-FR-019 design). */
export async function requestPurposeCode(ctx: Ctx, accountId: string, purpose: string) {
  const a = (await ctx.db.query(`select id, phone, email from m1.account where id=$1`, [accountId])).rows[0];
  await issueCode(ctx, a, purpose);
}
export const verifyPurposeCode = (ctx: Ctx, accountId: string, purpose: string, code: string) => checkCode(ctx, accountId, purpose, code);

/** M1-FR-015: the customer's email is verified with a code sent to it. */
export async function requestEmailVerification(ctx: Ctx, accountId: string) {
  const a = (await ctx.db.query(`select id, email from m1.account where id=$1`, [accountId])).rows[0];
  if (!a?.email) throw new Refused('no_email');
  await issueCode(ctx, { id: a.id, phone: null, email: a.email }, 'verify_email');
}
export async function confirmEmail(ctx: Ctx, accountId: string, code: string) {
  const subject = sha(`verify-email:${accountId}`);
  const limit = await num(ctx, 'm1.failed_attempt_limit');
  if ((await countAttempts(ctx, subject, 'failed_signin')) >= limit) throw new Refused('blocked');
  if (!(await checkCode(ctx, accountId, 'verify_email', code))) { await note(ctx, subject, 'failed_signin'); throw new Refused('invalid_code'); }
  await ctx.db.query(`update m1.account set email_verified_at=$2 where id=$1`, [accountId, ctx.clock.now()]);
}
