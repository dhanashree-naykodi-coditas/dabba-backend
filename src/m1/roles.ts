import type { Q } from '../platform/db.js';
import { accessRecord, changeRecord } from './audit.js';
import { checkAccess } from './access.js';
import { Refused, type Caller, type Ctx } from './context.js';

export const ROLES = ['customer', 'cook', 'rider', 'operations', 'lead', 'administrator', 'finance'] as const;
export type Role = (typeof ROLES)[number];
/** Roles that sign in with a second step (M1-FR-015). */
export const STAFF_ROLES: Role[] = ['operations', 'lead', 'administrator', 'finance'];
export const OPS_INTERFACE_ROLES: Role[] = ['operations', 'lead', 'administrator'];

export async function rolesOf(q: Q, accountId: string, at: Date): Promise<Role[]> {
  const r = await q.query<{ role: Role }>(
    `select distinct ra.role from m1.role_assignment ra join m1.account a on a.id=ra.account_id
     where ra.account_id=$1 and a.status='active' and ra.from_at<=$2 and (ra.to_at is null or ra.to_at>$2)`,
    [accountId, at]);
  return r.rows.map((x) => x.role);
}

/** Internal grant (account creation and the seed). Idempotent. */
export async function grantRole(q: Q, at: Date, actor: string | null, accountId: string, role: Role) {
  const have = await q.query(
    `select 1 from m1.role_assignment where account_id=$1 and role=$2 and from_at<=$3 and (to_at is null or to_at>$3)`,
    [accountId, role, at]);
  if (have.rows.length) return false;
  await q.query(`insert into m1.role_assignment(account_id,role,assigned_by,from_at) values ($1,$2,$3,$4)`, [accountId, role, actor, at]);
  await changeRecord(q, at, 'role_assigned', actor, accountId, undefined, { role });
  return true;
}

async function requireAdmin(ctx: Ctx, actor: string, action: string, ref: string) {
  const d = await checkAccess(ctx, actor, action, 'role');
  if (!d.allow) {
    await accessRecord(ctx.db, ctx.clock.now(), 'refused_change', actor, ref, `${action}:${d.reason}`);
    throw new Refused('not_authorised');
  }
}

export async function assignRole(ctx: Ctx, actor: string, accountId: string, role: Role) {
  const now = ctx.clock.now();
  await requireAdmin(ctx, actor, 'assign', accountId);
  if (!ROLES.includes(role)) throw new Refused('unknown_role');
  if (actor === accountId) {
    await accessRecord(ctx.db, now, 'separation_refused', actor, accountId, 'self_role_assignment');
    throw new Refused('self_assignment');
  }
  const acc = await ctx.db.query(`select status from m1.account where id=$1`, [accountId]);
  if (!acc.rows[0] || ['closed', 'anonymised'].includes(acc.rows[0].status)) throw new Refused('no_such_account');
  await ctx.db.tx((q) => grantRole(q, now, actor, accountId, role));
  return { done: true };
}

export async function removeRole(ctx: Ctx, actor: string, accountId: string, role: Role) {
  const now = ctx.clock.now();
  await requireAdmin(ctx, actor, 'remove', accountId);
  return ctx.db.tx(async (q) => {
    if (role === 'lead') {
      const n = await q.query(
        `select count(*)::int n from m1.role_assignment ra join m1.account a on a.id=ra.account_id
         where ra.role='lead' and a.status='active' and ra.from_at<=$1 and (ra.to_at is null or ra.to_at>$1)`, [now]);
      if (n.rows[0].n <= 1) throw new Refused('last_lead'); // M1-EC-05
    }
    const r = await q.query(
      `update m1.role_assignment set to_at=$3 where account_id=$1 and role=$2 and from_at<=$3 and (to_at is null or to_at>$3)`,
      [accountId, role, now]);
    if (r.rowCount) await changeRecord(q, now, 'role_removed', actor, accountId, { role }, undefined);
    return { done: true };
  });
}

const LIST_CALLERS = ['M6', 'M8'];
export async function listAccountsWithRole(ctx: Ctx, caller: Caller, role: Role) {
  if (!LIST_CALLERS.includes(caller.module)) throw new Refused('caller_not_allowed');
  const now = ctx.clock.now();
  const r = await ctx.db.query<{ account_id: string }>(
    `select distinct ra.account_id from m1.role_assignment ra join m1.account a on a.id=ra.account_id
     where ra.role=$1 and a.status='active' and ra.from_at<=$2 and (ra.to_at is null or ra.to_at>$2)`, [role, now]);
  return r.rows.map((x) => x.account_id);
}

/** Separation of duties works on the account, not the role (M1-FR-017). */
export async function checkSeparation(ctx: Ctx, a: { requester: string; decider: string; kind: string }) {
  if (a.requester === a.decider) {
    await accessRecord(ctx.db, ctx.clock.now(), 'separation_refused', a.decider, null, a.kind);
    return { allowed: false as const, reason: 'same_account' };
  }
  return { allowed: true as const };
}
