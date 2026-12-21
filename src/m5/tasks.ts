import { checkAccess } from '../m1/access.js';
import { accessRecord } from '../m1/audit.js';
import { Refused } from '../m1/context.js';
import { allocationOf } from '../m4/views.js';
import { deliveryInfo } from '../m2/views.js';
import { readyMarkFor } from '../m3/views.js';
import { change, db, now, alert, tellRider, M5, LIVE_STATES, type M5Ctx } from './core.js';
import { getRider } from './riders.js';

type Purpose = 'regular' | 'wrong_meal';

/**
 * Make the delivery task for one meal match the facts now (M5-FR-01, M5-FR-11, M5-FR-19, M5-BR-01).
 * It reads M4's allocation, M2's address and M3's kitchen as they are, never the order events arrived in, so repeats and
 * wrong order change nothing. A task exists only for a meal M4 allocated and M2 still lists; otherwise it is cancelled.
 */
export async function syncTask(m5: M5Ctx, mealDayId: string, purpose: Purpose = 'regular') {
  const alloc = await allocationOf(m5.m4, M5, mealDayId, purpose);
  const info = await deliveryInfo(m5.m2, M5, { mealDayId });
  const wanted = !!alloc && alloc.state === 'planned' && !!alloc.cookId && !!info && (purpose === 'wrong_meal' || info.state === 'scheduled' || info.state === 'redirected');
  const at = now(m5);
  const existing = (await db(m5).query(`select *, day::text as day from m5.task where meal_day_id=$1 and purpose=$2`, [mealDayId, purpose])).rows[0];
  const ready = await readyMarkFor(m5.m3, M5, mealDayId);
  if (!wanted) {
    if (!existing || ['delivered', 'handed_over', 'cancelled', 'not_delivered', 'returned'].includes(existing.state)) return { task: existing?.id ?? null, action: 'none' as const };
    await db(m5).tx(async (q) => {
      await q.query(`update m5.task set state='cancelled', updated_at=$2 where id=$1`, [existing.id, at]);
      await change(q, at, existing.id, 'cancelled', 'system', { state: existing.state }, { state: 'cancelled' });
    });
    await tellRider(m5, existing.rider_id, existing.day, null, `task-cancelled:${existing.id}:${at.getTime()}`); // M5-EC-12
    if (existing.state === 'picked_up') await alert(m5, 'cancelled_after_pickup', existing.id, `cancel-pickup:${existing.id}`);
    return { task: existing.id as string, action: 'cancelled' as const };
  }
  const cookId = alloc!.cookId!;
  const ownKey = (id: string) => `via-platform:${id}`; // the rider reaches the customer through the platform; no number is shown (M5-FR-06)
  if (!existing) {
    const id = await db(m5).tx(async (q) => {
      const r = await q.query(
        `insert into m5.task(meal_day_id,purpose,subscription_id,customer_id,customer_name,day,cook_id,address_text,address_area,handover,replacement,ready_at,created_at,updated_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$13) on conflict (meal_day_id,purpose) do nothing returning id`,
        [mealDayId, purpose, info!.subscriptionId, info!.customerId, info!.customerName, info!.day, cookId, info!.addressText, info!.area, info!.handover, purpose === 'wrong_meal', ready, at]);
      if (!r.rows[0]) return null;
      await q.query(`update m5.task set reach_token=$2 where id=$1`, [r.rows[0].id, ownKey(r.rows[0].id)]);
      await change(q, at, r.rows[0].id, 'created', 'system', undefined, { cookId, address: info!.addressText, replacement: purpose === 'wrong_meal' });
      return r.rows[0].id as string;
    });
    return { task: id, action: id ? ('created' as const) : ('none' as const) };
  }
  // update: kitchen, address, handover; a cancelled task whose meal is back (a pause that ended) is reopened
  const diffs: Record<string, [unknown, unknown]> = {};
  if (existing.cook_id !== cookId) diffs.cook = [existing.cook_id, cookId];
  if (existing.address_text !== info!.addressText || existing.handover !== info!.handover || existing.address_area !== info!.area) diffs.address = [existing.address_text, info!.addressText];
  const reopened = existing.state === 'cancelled';
  const readyChanged = ready && (!existing.ready_at || new Date(existing.ready_at).getTime() !== ready.getTime());
  if (!Object.keys(diffs).length && !reopened && !readyChanged) return { task: existing.id as string, action: 'none' as const };
  if (['delivered', 'handed_over', 'not_delivered', 'returned'].includes(existing.state)) return { task: existing.id as string, action: 'none' as const };
  const rider = reopened ? null : existing.rider_id;
  await db(m5).tx(async (q) => {
    await q.query(
      `update m5.task set cook_id=$2, address_text=$3, address_area=$4, handover=$5, ready_at=coalesce($6, ready_at), state=$7, rider_id=$8, updated_at=$9 where id=$1`,
      [existing.id, cookId, info!.addressText, info!.area, info!.handover, ready, reopened ? 'open' : existing.state, rider, at]);
    for (const [k, [o, n]] of Object.entries(diffs)) await change(q, at, existing.id, k === 'cook' ? 'kitchen_changed' : 'address_changed', 'system', { [k]: o }, { [k]: n });
    if (reopened) await change(q, at, existing.id, 'reopened', 'system', { state: 'cancelled' }, { state: 'open' });
    if (readyChanged) await change(q, at, existing.id, 'ready', 'system', { ready: existing.ready_at }, { ready });
  });
  if (diffs.cook) {
    await tellRider(m5, existing.rider_id, existing.day, 'kitchen', `task-kitchen:${existing.id}:${cookId}`);
    if (existing.state === 'picked_up') await alert(m5, 'meal_moved_after_pickup', existing.id, `moved-pickup:${existing.id}:${cookId}`); // M5-EC-04
  }
  if (diffs.address) await tellRider(m5, existing.rider_id, existing.day, 'address', `task-address:${existing.id}:${info!.addressText}:${info!.handover}`);
  return { task: existing.id as string, action: 'updated' as const };
}

/** Operations only; a customer or any other role is refused and the refusal is recorded. */
async function requireOps(m5: M5Ctx, actor: string, action: string, info: string, ref: string) {
  if (!(await checkAccess(m5.m3.ctx, actor, action, info)).allow) {
    await accessRecord(db(m5), now(m5), 'refused_change', actor, ref, `m5:${action}:${info}`);
    throw new Refused('not_authorised');
  }
}

/**
 * Unassigned tasks for a day, grouped by the cook's kitchen and the customer's delivery area, as a suggestion only (M5-FR-03, DEC-027).
 * Nothing is assigned until an operations user confirms.
 */
export async function suggestRunGroups(m5: M5Ctx, actor: string, day: string) {
  await requireOps(m5, actor, 'assign', 'delivery', day);
  const rows = (await db(m5).query(
    `select t.id, t.cook_id, coalesce(c.kitchen_area,'') as kitchen, coalesce(t.address_area,'') as area, t.replacement
     from m5.task t left join m3.cook c on c.account_id=t.cook_id where t.day=$1 and t.state='open' order by t.replacement desc, kitchen, area, t.created_at, t.id`, [day])).rows;
  const groups = new Map<string, { kitchen: string; area: string; taskIds: string[] }>();
  for (const r of rows) {
    const k = `${r.kitchen}|${r.area}`;
    if (!groups.has(k)) groups.set(k, { kitchen: r.kitchen, area: r.area, taskIds: [] });
    groups.get(k)!.taskIds.push(r.id);
  }
  return [...groups.values()];
}

/** Operations assigns tasks (one task or a confirmed group) to one active rider. A task already picked up keeps its rider (M5-FR-03). */
export async function assignRider(m5: M5Ctx, actor: string, taskIds: string[], riderId: string) {
  await requireOps(m5, actor, 'assign', 'delivery', riderId);
  const rider = await getRider(m5, riderId);
  if (rider.status !== 'active') throw new Refused('rider_not_active');
  const at = now(m5);
  const done: string[] = [];
  await db(m5).tx(async (q) => {
    for (const id of taskIds) {
      const t = (await q.query(`select id, state, rider_id, day::text as day from m5.task where id=$1 for update`, [id])).rows[0];
      if (!t) throw new Refused('no_such_task');
      if (!['open', 'assigned'].includes(t.state)) throw new Refused('task_not_assignable');
      if (t.rider_id === riderId) continue;
      await q.query(`update m5.task set rider_id=$2, state='assigned', updated_at=$3 where id=$1`, [id, riderId, at]);
      await change(q, at, id, 'assigned', actor, { rider: t.rider_id }, { rider: riderId });
      done.push(id);
    }
  });
  for (const id of done) {
    const t = (await db(m5).query(`select day::text as day from m5.task where id=$1`, [id])).rows[0];
    await tellRider(m5, riderId, t.day, 'assigned', `task-assigned:${id}:${riderId}`);
  }
  return { assigned: done.length };
}

const TYPES = ['MealAllocated', 'MealReassigned', 'MealUnfulfilled', 'MealDayChanged', 'UrgentReplacementTask', 'MealReady'];

async function handle(m5: M5Ctx, type: string, p: any) {
  if (type === 'MealDayChanged') {
    const info = await deliveryInfo(m5.m2, M5, { subscriptionId: p.subscriptionId, day: p.day });
    if (info) await syncTask(m5, info.mealDayId, 'regular');
  } else if (type === 'UrgentReplacementTask') {
    await syncTask(m5, p.mealDayId, 'wrong_meal');
  } else if (type === 'MealReady') {
    await syncTask(m5, p.mealRef, 'regular'); // the mark is evidence only; it never blocks pickup (M5-BR-04)
  } else {
    await syncTask(m5, p.mealDayId, p.purpose === 'wrong_meal' ? 'wrong_meal' : 'regular');
  }
}

/** Handle the events from M2, M3 and M4, each once. A handler that cannot finish leaves its event waiting. */
export async function consume(m5: M5Ctx) {
  const rows = (await db(m5).query(
    `select o.key, o.type, o.payload from platform.outbox o
     where o.type = any($1) and not exists (select 1 from platform.handled_event h where h.receiver='M5' and h.key=o.key) order by o.created_at, o.key`, [TYPES])).rows;
  let handled = 0, waiting = 0;
  for (const r of rows) {
    try {
      await handle(m5, r.type, r.payload);
      await db(m5).query(`insert into platform.handled_event(receiver,key,handled_at) values ('M5',$1,$2) on conflict do nothing`, [r.key, now(m5)]);
      handled++;
    } catch { waiting++; }
  }
  return { handled, waiting };
}

/** Has the rider collected this cook's meals for the day? M4 asks this before it seals a list (M4-FR-22). */
export async function collected(m5: M5Ctx, cookId: string, day: string) {
  return (await db(m5).query(`select 1 from m5.task where cook_id=$1 and day=$2 and state in ('picked_up','delivered','handed_over','not_delivered') limit 1`, [cookId, day])).rows.length > 0;
}
void LIVE_STATES;
