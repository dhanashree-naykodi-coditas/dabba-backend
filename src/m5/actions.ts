import type { Q } from '../platform/db.js';
import { emit } from '../platform/events.js';
import { wallToUtc } from '../platform/time.js';
import { accessRecord } from '../m1/audit.js';
import { Refused } from '../m1/context.js';
import { getParameter } from '../m1/parameters.js';
import { alert, change, db, firstTime, need, now, type M5Ctx } from './core.js';

/** What a rider's phone sends with every action: a key made on the phone, the phone's time, and how far the phone's clock was from the platform's when last connected. */
export interface PhoneAction { actionKey: string; phoneTime: Date; clockDiffSeconds: number }
export type ActionResult = { status: 'received'; repeat: false; flags: string[] } | { status: 'received'; repeat: true; flags: string[] };

/** A parameter that may be unset: the action still goes through (a rider's action is never lost), and operations hears that the check could not be made. */
async function soft<T>(m5: M5Ctx, name: string): Promise<T | null> {
  try { return await need<T>(m5, name); } catch { return null; }
}

async function lateAfter(m5: M5Ctx, day: string): Promise<Date | null> {
  const [deadline, tz, late] = await Promise.all([soft<string>(m5, 'lunch.deadline'), soft<string>(m5, 'platform.time_zone'), soft<number>(m5, 'm5.late_minutes')]);
  if (deadline === null || tz === null || late === null) return null;
  return new Date(wallToUtc(day, deadline, tz).getTime() + late * 60000);
}

/**
 * The one door for rider actions (M5-FR-09, M5-NFR-02). The key makes a repeated or late send harmless: the platform applies it once.
 * The adjusted time (the phone's time corrected by the clock difference) is the one used for "late"; all three times are kept (M5-BR-02).
 */
async function act(m5: M5Ctx, rider: string, taskId: string, type: string, a: PhoneAction,
  apply: (q: Q, t: any, adjusted: Date, flags: string[]) => Promise<void>): Promise<ActionResult> {
  const at = now(m5);
  const t = (await db(m5).query(`select *, day::text as day from m5.task where id=$1`, [taskId])).rows[0];
  if (!t || t.rider_id !== rider) {
    const prev = t && (await db(m5).query(`select 1 from m5.action where action_key=$1 and rider_id=$2`, [a.actionKey, rider])).rows[0];
    if (prev) return { status: 'received', repeat: true, flags: [] }; // her action arrived before she was taken off the task: already applied
    await accessRecord(db(m5), at, 'refused_change', rider, taskId, `m5:${type}`);
    throw new Refused('not_authorised');
  }
  const adjusted = new Date(a.phoneTime.getTime() - a.clockDiffSeconds * 1000);
  const flags: string[] = [];
  const maxGap = await soft<number>(m5, 'm5.max_clock_gap_minutes');
  if (maxGap !== null && Math.abs(a.clockDiffSeconds) > maxGap * 60) flags.push('clock_gap');
  let repeat = false;
  await db(m5).tx(async (q) => {
    const ins = await q.query(
      `insert into m5.action(action_key,task_id,rider_id,type,phone_time,clock_diff_seconds,adjusted_time,received_at,result) values ($1,$2,$3,$4,$5,$6,$7,$8,'applied') on conflict do nothing returning 1`,
      [a.actionKey, taskId, rider, type, a.phoneTime, a.clockDiffSeconds, adjusted, at]);
    if (!ins.rows[0]) { repeat = true; return; }
    await apply(q, (await q.query(`select *, day::text as day from m5.task where id=$1 for update`, [taskId])).rows[0], adjusted, flags);
    if (flags.includes('clock_gap')) await change(q, at, taskId, 'clock_gap', String(rider), { max_minutes: maxGap }, { diff_seconds: a.clockDiffSeconds }, a.phoneTime);
  });
  if (!repeat && flags.includes('clock_gap')) await alert(m5, 'clock_gap', taskId, `clock:${a.actionKey}`);
  if (!repeat && flags.includes('order_gap')) await alert(m5, 'order_gap', taskId, `order:${a.actionKey}`);
  return { status: 'received', repeat, flags } as ActionResult;
}

const setState = async (q: Q, t: any, state: string, col: 'picked_up_at' | 'delivered_at' | null, adjusted: Date, rider: string, at: Date, phone: Date, flags: string[]) => {
  const merged = [...new Set([...t.flags, ...flags])];
  if (col) await q.query(`update m5.task set state=$2, ${col}=$3, flags=$4, updated_at=$5 where id=$1`, [t.id, state, adjusted, merged, at]);
  else await q.query(`update m5.task set state=$2, flags=$3, updated_at=$4 where id=$1`, [t.id, state, merged, at]);
  await change(q, at, t.id, state, rider, { state: t.state }, { state, at: adjusted }, phone);
};

/** A rider marks a meal picked up at the kitchen (M5-FR-04). Her own task only; a missing ready mark never blocks it (M5-BR-04). */
export function markPickedUp(m5: M5Ctx, rider: string, taskId: string, a: PhoneAction) {
  return act(m5, rider, taskId, 'picked_up', a, async (q, t, adjusted, flags) => {
    if (t.state !== 'assigned') { if (['picked_up', 'delivered', 'handed_over'].includes(t.state)) return; throw new Refused('task_not_pickable'); }
    await setState(q, t, 'picked_up', 'picked_up_at', adjusted, rider, now(m5), a.phoneTime, flags);
  });
}

/**
 * Delivered, or handed over at reception when direct delivery is not possible (M5-FR-05). A handover needs a photo reference (M5-FR-21).
 * A "delivered" that arrives before "picked up" is applied and the gap is flagged for operations (M5-EC-08). M7 is told the meal was received (M5-BR-03).
 */
export function markDelivered(m5: M5Ctx, rider: string, taskId: string, a: PhoneAction & { kind: 'delivered' | 'at_reception'; photo?: string }) {
  if (a.kind === 'at_reception' && !a.photo?.trim()) return Promise.reject(new Refused('photo_required'));
  return act(m5, rider, taskId, a.kind === 'delivered' ? 'delivered' : 'handed_over', a, async (q, t, adjusted, flags) => {
    if (['delivered', 'handed_over'].includes(t.state)) return;
    if (!['assigned', 'picked_up', 'not_delivered'].includes(t.state)) throw new Refused('task_not_deliverable');
    const at = now(m5);
    if (t.state !== 'picked_up' && t.state !== 'not_delivered') flags.push('order_gap');
    const limit = await lateAfter(m5, t.day as string);
    const isLate = limit !== null && adjusted.getTime() > limit.getTime();
    if (isLate) flags.push('late');
    const state = a.kind === 'delivered' ? 'delivered' : 'handed_over';
    await q.query(`update m5.task set late=$2 where id=$1`, [t.id, isLate]);
    await setState(q, t, state, 'delivered_at', adjusted, rider, at, a.phoneTime, flags);
    if (a.photo) await change(q, at, t.id, 'reception_photo', rider, undefined, { photo: a.photo }, a.phoneTime);
    await emit(q, `delivered:${t.id}`, 'MealDelivered', { taskId: t.id, mealDayId: t.meal_day_id, outcome: state, received: true, at: adjusted.toISOString() }, at); // to M7 and M6
    if (isLate && (await firstTime(q, t.id, 'late', at))) await emit(q, `late:${t.id}`, 'DeliveryLate', { taskId: t.id, mealDayId: t.meal_day_id, delivered: true }, at); // to M6 and M8
  }).then(async (r) => {
    if (!r.repeat && r.flags.includes('late')) await alert(m5, 'late_delivery', taskId, `late:${taskId}`);
    return r;
  });
}

/** The reason must be on the client's list (M5-FR-12, M5-FR-20); the list has no default. Operations and M6 are told; M5 records and charges nothing. */
export async function markNotDelivered(m5: M5Ctx, rider: string, taskId: string, a: PhoneAction & { reason: string }) {
  const list = await need<string[]>(m5, 'm5.failed_delivery_reasons');
  if (!list.includes(a.reason)) throw new Refused('invalid_reason');
  const r = await act(m5, rider, taskId, 'not_delivered', a, async (q, t, adjusted, flags) => {
    if (!['assigned', 'picked_up'].includes(t.state)) { if (t.state === 'not_delivered') return; throw new Refused('task_not_deliverable'); }
    const at = now(m5);
    await q.query(`update m5.task set fail_reason=$2 where id=$1`, [t.id, a.reason]);
    await setState(q, t, 'not_delivered', null, adjusted, rider, at, a.phoneTime, flags);
    await emit(q, `failed:${t.id}:${a.actionKey}`, 'DeliveryFailed', { taskId: t.id, mealDayId: t.meal_day_id, reason: a.reason, received: false }, at); // to M6 and M7
  });
  if (!r.repeat) await alert(m5, 'could_not_deliver', `${taskId}:${a.reason}`, `failed:${a.actionKey}`);
  return r;
}

/** A failed meal is held for a same-day redelivery attempt, then returned to the kitchen (M5-FR-20). */
export function markReturned(m5: M5Ctx, rider: string, taskId: string, a: PhoneAction) {
  return act(m5, rider, taskId, 'returned', a, async (q, t, adjusted, flags) => {
    if (t.state === 'returned') return;
    if (t.state !== 'not_delivered') throw new Refused('task_not_returnable');
    await setState(q, t, 'returned', null, adjusted, rider, now(m5), a.phoneTime, flags);
  });
}

/**
 * Steel-box events: sent with a meal, collected from the customer, returned to the kitchen (M5-FR-10, M5-FR-22). Counts only, no per-box code.
 * A customer over the limit raises an alert; with the limit not set no default is used and operations is told.
 */
export async function recordBoxEvent(m5: M5Ctx, rider: string, taskId: string, type: 'sent' | 'collected' | 'returned', a: PhoneAction) {
  const r = await act(m5, rider, taskId, `box_${type}`, a, async (q, t) => {
    await q.query(`insert into m5.box_event(action_key,task_id,customer_id,cook_id,type,rider_id,phone_time,received_at) values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [a.actionKey, t.id, t.customer_id, t.cook_id, type, rider, a.phoneTime, now(m5)]);
    await change(q, now(m5), t.id, `box_${type}`, rider, undefined, { type }, a.phoneTime);
  });
  if (!r.repeat && type === 'sent') {
    const t = (await db(m5).query(`select customer_id from m5.task where id=$1`, [taskId])).rows[0];
    const limit = await soft<number>(m5, 'm5.steel_boxes_per_customer');
    if (limit !== null && (await customerBoxCount(m5, t.customer_id)) > limit) await alert(m5, 'box_limit', t.customer_id, `boxes:${t.customer_id}:${a.actionKey}`);
  }
  return r;
}

/** Boxes at a customer: sent minus collected. At a cook's side: sent minus returned. */
export async function customerBoxCount(m5: M5Ctx, customerId: string) {
  const r = (await db(m5).query(`select count(*) filter (where type='sent')::int as s, count(*) filter (where type='collected')::int as c from m5.box_event where customer_id=$1`, [customerId])).rows[0];
  return r.s - r.c;
}

/** Who still holds boxes, per customer or per cook (operations only). */
export async function outstandingBoxes(m5: M5Ctx, by: 'customer' | 'cook') {
  const col = by === 'customer' ? 'customer_id' : 'cook_id';
  const out = by === 'customer' ? 'collected' : 'returned';
  const rows = (await db(m5).query(
    `select ${col} as who, (count(*) filter (where type='sent') - count(*) filter (where type='${out}'))::int as n from m5.box_event group by ${col} having count(*) filter (where type='sent') - count(*) filter (where type='${out}') > 0 order by who`)).rows;
  return rows.map((r) => ({ id: r.who as string, outstanding: r.n as number }));
}

/**
 * The clock watcher (M5-FR-07, M5-FR-08, M5-FR-23). For one business day: tasks still not delivered after the lunch deadline plus the late minutes are flagged late once;
 * early warnings go out for a meal not ready or not picked up, and for tasks with no rider, before the lunch deadline. M5 keeps no alert state: it sends the events.
 * A value that is not set gets no default; operations is told and that check is skipped.
 */
export async function runClockWatch(m5: M5Ctx, day: string) {
  const at = now(m5);
  const out = { late: 0, notReady: 0, notPickedUp: 0, unassigned: 0 };
  const [deadline, tz] = await Promise.all([soft<string>(m5, 'lunch.deadline'), soft<string>(m5, 'platform.time_zone')]);
  if (deadline === null || tz === null) return out;
  const D = wallToUtc(day, deadline, tz);
  const warn = await soft<number>(m5, 'm5.early_warning_minutes');
  const assignBy = await soft<number>(m5, 'm5.rider_assignment_lead_minutes');
  const limit = await lateAfter(m5, day);
  const live = (await db(m5).query(`select id, meal_day_id, state, ready_at, rider_id from m5.task where day=$1 and state in ('open','assigned','picked_up','not_delivered')`, [day])).rows;
  if (limit !== null && at.getTime() > limit.getTime()) {
    for (const t of live) {
      await db(m5).tx(async (q) => {
        if (!(await firstTime(q, t.id, 'late', at))) return;
        await q.query(`update m5.task set late=true where id=$1`, [t.id]);
        await emit(q, `late:${t.id}`, 'DeliveryLate', { taskId: t.id, mealDayId: t.meal_day_id, delivered: false }, at);
        out.late++;
      });
    }
    if (out.late) await alert(m5, 'meals_late', `${day}:${out.late}`, `late:${day}:${at.getTime()}`);
  }
  if (warn !== null && at.getTime() >= D.getTime() - warn * 60000 && at.getTime() < D.getTime()) {
    for (const t of live) {
      const reason = t.state === 'picked_up' ? null : !t.ready_at && t.state !== 'not_delivered' ? 'not_ready' : 'not_picked_up';
      if (!reason || t.state === 'not_delivered') continue;
      await db(m5).tx(async (q) => {
        if (!(await firstTime(q, t.id, `risk:${reason}`, at))) return;
        await emit(q, `risk:${t.id}:${reason}`, 'EarlyWarning', { taskId: t.id, mealDayId: t.meal_day_id, reason }, at); // to M6 and M8
        reason === 'not_ready' ? out.notReady++ : out.notPickedUp++;
      });
    }
  }
  if (assignBy !== null && at.getTime() >= D.getTime() - assignBy * 60000) {
    const open = live.filter((t) => t.state === 'open');
    if (open.length) { out.unassigned = open.length; await alert(m5, 'tasks_unassigned', `${day}:${open.length}`, `unassigned:${day}:${open.length}`); }
  }
  return out;
}
void getParameter;
