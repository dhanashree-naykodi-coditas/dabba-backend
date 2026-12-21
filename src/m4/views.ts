import { checkAccess } from '../m1/access.js';
import { accessRecord } from '../m1/audit.js';
import { recordPersonalDataView } from '../m1/accounts.js';
import { Refused } from '../m1/context.js';
import { emit } from '../platform/events.js';
import { getCookDayView, listActiveCooks } from '../m3/views.js';
import { expectedMeals } from '../m2/views.js';
import { M4, alert, db, loadMeal, now, type M4Ctx } from './core.js';
import type { AllocationView } from '../m3/support.js';

/**
 * The cook's own day (M4-FR-10): how many meals and each meal's dietary information, never the customer's phone or address.
 * Another cook, a customer or a rider is refused (and it is recorded).
 */
export async function getCookDay(m4: M4Ctx, viewer: string, cookId: string, day: string) {
  const ctx = m4.m3.ctx;
  if (!(await checkAccess(ctx, viewer, 'view', 'cook_day_list', cookId)).allow) {
    await accessRecord(db(m4), now(m4), 'refused_access', viewer, cookId, 'm4:cook_day_list');
    throw new Refused('not_authorised');
  }
  const rows = (await db(m4).query(`select meal_day_id, purpose from m4.allocation where cook_id=$1 and day=$2 and state='planned' order by decided_at, id`, [cookId, day])).rows;
  const meals = [];
  for (const r of rows) {
    const m = await loadMeal(m4, { mealDayId: r.meal_day_id });
    if (m) meals.push({ mealDayId: m.mealDayId, replacement: r.purpose === 'wrong_meal', allergies: m.needs.allergies, preferences: m.needs.preferences });
  }
  return { cookId, day, count: meals.length, meals };
}

type Reader = { module: string } | { account: string };

/**
 * The allocation of a day for M5, M6, M7 and operations (M4-FR-11). M5 sees meal, cook and state; M6 and M7 also the reason;
 * operations and M6 also the history. Read-only; a customer or any other module is refused.
 */
export async function getAllocation(m4: M4Ctx, reader: Reader, day: string, cookId?: string) {
  let level: 'basic' | 'reason' | 'full';
  if ('module' in reader) {
    if (reader.module === 'M5') level = 'basic';
    else if (reader.module === 'M7') level = 'reason';
    else if (reader.module === 'M6') level = 'full';
    else throw new Refused('caller_not_allowed');
  } else {
    if (!(await checkAccess(m4.m3.ctx, reader.account, 'view', 'allocation')).allow) {
      await accessRecord(db(m4), now(m4), 'refused_access', reader.account, null, 'm4:view_allocation');
      throw new Refused('not_authorised');
    }
    level = 'full';
  }
  const rows = (await db(m4).query(
    `select id, meal_day_id, purpose, cook_id, kind, state, reason from m4.allocation where day=$1 and ($2::uuid is null or cook_id=$2) order by meal_day_id, purpose`, [day, cookId ?? null])).rows;
  const out = [];
  for (const r of rows) {
    const e: Record<string, unknown> = { mealDayId: r.meal_day_id, purpose: r.purpose, cookId: r.cook_id, state: r.state };
    if (level !== 'basic') { e.reason = r.reason; e.kind = r.kind; }
    if (level === 'full') e.history = (await db(m4).query(`select at, cook_id, previous_cook_id, rule, values, decided_by from m4.decision where meal_day_id=$1 order by id`, [r.meal_day_id])).rows;
    out.push(e);
  }
  if ('account' in reader) await recordPersonalDataView(m4.m3.ctx, reader.account, `allocation:${day}`).catch(() => {});
  return out;
}

/**
 * Total declared capacity of the working day against meals expected (M4-FR-21). A shortfall raises an alert and an event to M6.
 * No meals-per-cook figure is used as a target.
 */
export async function capacityShortfall(m4: M4Ctx, operator: string, day: string) {
  if (!(await checkAccess(m4.m3.ctx, operator, 'view', 'allocation')).allow) throw new Refused('not_authorised');
  let capacity = 0;
  for (const c of await listActiveCooks(m4.m3, M4)) {
    const v = await getCookDayView(m4.m3, M4, c.cookId, day);
    if (v.available && v.capacity.set) capacity += v.capacity.value;
  }
  const expected = await expectedMeals(m4.m2, M4, day);
  const short = Math.max(0, expected - capacity);
  if (short > 0) {
    await emit(db(m4), `shortfall:${day}:${expected}:${capacity}`, 'CapacityShortfall', { day, expected, capacity }, now(m4)); // to M6
    await alert(m4, 'capacity_shortfall', day, `shortfall:${day}:${expected}:${capacity}`);
  }
  return { day, capacity, expected, short };
}

/** What M3 needs from M4: meals allocated to a cook on a day (M3-FR-20). */
export const allocationView = (m4: M4Ctx): AllocationView => ({
  async allocated(cookId, day) {
    const r = (await db(m4).query(`select allocated from m4.cook_day where cook_id=$1 and day=$2`, [cookId, day])).rows[0];
    return r ? (r.allocated as number) : 0;
  },
});

/** One meal's allocation as M5 needs it to build or cancel a delivery task (M5-FR-01). Read-only; M5 only. */
export async function allocationOf(m4: M4Ctx, caller: { module: string }, mealDayId: string, purpose: 'regular' | 'wrong_meal' = 'regular') {
  if (caller.module !== 'M5') throw new Refused('caller_not_allowed');
  const r = (await db(m4).query(`select cook_id, state, day::text as day from m4.allocation where meal_day_id=$1 and purpose=$2`, [mealDayId, purpose])).rows[0];
  return r ? { cookId: (r.cook_id as string | null), state: r.state as string, day: r.day as string } : null;
}
