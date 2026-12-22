import { createAccount } from '../m1/accounts.js';
import { checkAccess } from '../m1/access.js';
import { accessRecord } from '../m1/audit.js';
import { Refused } from '../m1/context.js';
import { change, db, now, alert, tellRider, type M5Ctx } from './core.js';

export async function getRider(m5: M5Ctx, riderId: string) {
  const r = (await db(m5).query(`select * from m5.rider where account_id=$1`, [riderId])).rows[0];
  if (!r) throw new Refused('no_such_rider');
  return r as { account_id: string; display_name: string | null; status: 'invited' | 'active' | 'suspended' | 'left' };
}

async function requireOps(m5: M5Ctx, actor: string, action: string, info: string, ref: string) {
  if (!(await checkAccess(m5.m3.ctx, actor, action, info)).allow) {
    await accessRecord(db(m5), now(m5), 'refused_change', actor, ref, `m5:${action}:${info}`);
    throw new Refused('not_authorised');
  }
}

/** Operations invites a rider: an M1 account (rider role) and a profile with status "invited" (M5-FR-14). */
export async function inviteRider(m5: M5Ctx, actor: string, a: { phone?: string; email?: string; displayName?: string }) {
  const { accountId } = await createAccount(m5.m3.ctx, actor, { role: 'rider', ...a });
  const at = now(m5);
  await db(m5).tx(async (q) => {
    await q.query(`insert into m5.rider(account_id,display_name,created_at) values ($1,$2,$3)`, [accountId, a.displayName ?? null, at]);
    await q.query(`insert into m5.rider_status_history(rider_id,status,reason,changed_by,at) values ($1,'invited','invited',$2,$3)`, [accountId, actor, at]);
  });
  return { riderId: accountId };
}

/** The check is the client's way; M5 records who did it and when (AC-M5-14). */
export async function recordRiderCheck(m5: M5Ctx, actor: string, riderId: string, kind: string) {
  await requireOps(m5, actor, 'check', 'rider', riderId);
  await getRider(m5, riderId);
  await db(m5).query(`insert into m5.rider_check(rider_id,kind,checked_by,checked_at) values ($1,$2,$3,$4)`, [riderId, kind, actor, now(m5)]);
}

/**
 * Activate, suspend, reinstate or remove, each with a reason. Any operations user may suspend at once; the lead or an administrator
 * reinstates or removes (DEC-023, same model as cooks). Suspending or removing sends her open tasks back to unassigned and alerts operations (M5-EC-05).
 */
export async function setRiderStatus(m5: M5Ctx, actor: string, riderId: string, status: 'active' | 'suspended' | 'left', reason: string) {
  if (!reason?.trim()) throw new Refused('reason_required');
  const rider = await getRider(m5, riderId);
  if (rider.status === status) return { done: true, released: 0 };
  const action = status === 'suspended' ? 'suspend' : status === 'left' ? 'remove' : rider.status === 'invited' ? 'activate' : 'reinstate';
  if (status === 'suspended' && rider.status !== 'active') throw new Refused('bad_transition');
  if (status === 'active' && !['invited', 'suspended'].includes(rider.status)) throw new Refused('bad_transition');
  if (rider.status === 'left') throw new Refused('bad_transition');
  await requireOps(m5, actor, action, 'rider', riderId);
  if (status === 'active' && rider.status === 'invited') {
    const checked = (await db(m5).query(`select 1 from m5.rider_check where rider_id=$1 limit 1`, [riderId])).rows.length > 0;
    if (!checked) throw new Refused('check_required');
  }
  const at = now(m5);
  const released: { id: string; day: string }[] = [];
  await db(m5).tx(async (q) => {
    await q.query(`update m5.rider set status=$2 where account_id=$1`, [riderId, status]);
    await q.query(`insert into m5.rider_status_history(rider_id,status,reason,changed_by,at) values ($1,$2,$3,$4,$5)`, [riderId, status, reason, actor, at]);
    if (status !== 'active') {
      const open = (await q.query(`update m5.task set rider_id=null, state='open', updated_at=$2 where rider_id=$1 and state='assigned' returning id, day::text as day`, [riderId, at])).rows;
      for (const t of open) { await change(q, at, t.id, 'rider_released', actor, { rider: riderId }, { rider: null }); released.push(t); }
    }
  });
  if (released.length) await alert(m5, 'rider_tasks_unassigned', `${riderId}:${released.length}`, `rider-out:${riderId}:${at.getTime()}`);
  for (const t of released) await tellRider(m5, riderId, t.day, null, `rider-out:${t.id}:${at.getTime()}`);
  return { done: true, released: released.length };
}

/** Operations: every rider with status and whether a check is recorded. */
export async function listRiders(m5: M5Ctx, actor: string) {
  await requireOps(m5, actor, 'check', 'rider', 'list');
  const rows = (await db(m5).query(
    `select r.account_id, r.display_name, r.status, a.phone, exists(select 1 from m5.rider_check k where k.rider_id=r.account_id) as checked
     from m5.rider r join m1.account a on a.id=r.account_id order by r.display_name nulls last, r.account_id`)).rows;
  return rows.map((r) => ({ riderId: r.account_id as string, name: r.display_name as string | null, status: r.status as string, phone: r.phone as string | null, checked: r.checked as boolean }));
}
