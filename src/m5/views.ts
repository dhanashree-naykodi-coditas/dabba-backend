import { checkAccess } from '../m1/access.js';
import { accessRecord } from '../m1/audit.js';
import { recordPersonalDataView } from '../m1/accounts.js';
import { Refused } from '../m1/context.js';
import { businessDay } from '../platform/time.js';
import { db, need, now, type M5Ctx } from './core.js';
import { getRider } from './riders.js';

/** The pickup time of a cook is the start of her pickup window, when it reads HH:MM (the real windows are the client's, OQ-071). */
const windowStart = (w: string | null) => (w && /^\d\d:\d\d/.test(w) ? w.slice(0, 5) : null);

/**
 * A rider's assigned tasks for today, in order: replacements first, then by pickup window and kitchen (M5-FR-06). Each has the kitchen and cook name,
 * the customer's display name, the address, the handover instruction and a way to reach her through the platform. No allergies, no payment data, no phone number.
 * Her access to a task ends when its day ends (M5-NFR-05); another rider, a customer or a cook is refused.
 */
export async function getMyTasks(m5: M5Ctx, rider: string, day: string) {
  const r = await db(m5).query(`select status from m5.rider where account_id=$1`, [rider]);
  if (!r.rows[0] || r.rows[0].status !== 'active') {
    await accessRecord(db(m5), now(m5), 'refused_access', rider, null, 'm5:my_tasks');
    throw new Refused('not_authorised');
  }
  const tz = await need<string>(m5, 'platform.time_zone');
  if (day !== businessDay(now(m5), tz)) throw new Refused('day_ended');
  const rows = (await db(m5).query(
    `select t.id, t.state, t.replacement, t.customer_name, t.address_text, t.handover, t.reach_token, t.ready_at,
            c.display_name as cook_name, c.kitchen_area, c.pickup_details, c.pickup_window
     from m5.task t join m3.cook c on c.account_id=t.cook_id where t.rider_id=$1 and t.day=$2 and t.state in ('assigned','picked_up','not_delivered')
     order by t.replacement desc, c.pickup_window nulls last, c.kitchen_area, t.created_at, t.id`, [rider, day])).rows;
  return rows.map((t) => ({
    taskId: t.id as string, state: t.state as string, replacement: t.replacement as boolean,
    kitchen: { cookName: t.cook_name as string | null, area: t.kitchen_area as string | null, pickupDetails: t.pickup_details as string | null, pickupWindow: windowStart(t.pickup_window) },
    customerName: t.customer_name as string | null, address: t.address_text as string | null, handover: t.handover as string | null,
    contact: { method: 'via_platform', ref: t.reach_token as string }, ready: !!t.ready_at,
  }));
}

type Reader = { module: string } | { account: string };

/**
 * The delivery record per meal for M6, M7 and operations (M5-FR-13, M5-FR-24): who, when and what happened, read-only. M7 gets the outcome and whether the meal
 * was received; M6 and operations also get cook, rider, times, flags, boxes and the change history. A customer or any other module is refused. There is no pay figure.
 */
export async function getDeliveryRecord(m5: M5Ctx, reader: Reader, by: { mealDayId: string } | { day: string }) {
  let level: 'outcome' | 'full';
  if ('module' in reader) {
    if (reader.module === 'M7') level = 'outcome';
    else if (reader.module === 'M6') level = 'full';
    else throw new Refused('caller_not_allowed');
  } else {
    if (!(await checkAccess(m5.m3.ctx, reader.account, 'view', 'delivery_record')).allow) {
      await accessRecord(db(m5), now(m5), 'refused_access', reader.account, null, 'm5:delivery_record');
      throw new Refused('not_authorised');
    }
    level = 'full';
    await recordPersonalDataView(m5.m3.ctx, reader.account, 'm5:delivery_record').catch(() => undefined);
  }
  const rows = (await db(m5).query(
    `select t.*, t.day::text as day from m5.task t where ${'mealDayId' in by ? 't.meal_day_id=$1' : 't.day=$1'} order by t.created_at, t.id`, ['mealDayId' in by ? by.mealDayId : by.day])).rows;
  const out = [];
  for (const t of rows) {
    const base = { taskId: t.id as string, mealDayId: t.meal_day_id as string, purpose: t.purpose as string, outcome: t.state as string,
      received: t.state === 'delivered' || t.state === 'handed_over', deliveredAt: t.delivered_at as Date | null, pickedUp: t.picked_up_at != null };
    if (level === 'outcome') { out.push(base); continue; }
    const boxes = (await db(m5).query(`select type, rider_id, phone_time, received_at from m5.box_event where task_id=$1 order by id`, [t.id])).rows;
    const history = (await db(m5).query(`select at, kind, actor, phone_time, old_value, new_value from m5.change_record where task_id=$1 order by id`, [t.id])).rows;
    out.push({ ...base, cookId: t.cook_id as string, riderId: t.rider_id as string | null, readyAt: t.ready_at as Date | null, pickedUpAt: t.picked_up_at as Date | null,
      late: t.late as boolean, flags: t.flags as string[], failReason: t.fail_reason as string | null, replacement: t.replacement as boolean, boxes, history });
  }
  return out;
}

/** A rider's own state, for the app to show (and to refuse work while suspended). */
export async function myStatus(m5: M5Ctx, rider: string) { return (await getRider(m5, rider)).status; }
