import type { Q } from '../platform/db.js';
import { emit } from '../platform/events.js';
import { cutoffInstant, wallToUtc } from '../platform/time.js';
import { Refused } from '../m1/context.js';
import { getParameter } from '../m1/parameters.js';
import { getCookDayView } from '../m3/views.js';
import { getCook, type M3Ctx } from '../m3/support.js';
import { requestNotice } from '../m8/notices.js';
import type { M8Ctx } from '../m8/context.js';
import { mealDayInfo, type MealInfo } from '../m2/views.js';
import { cutoffRule, type M2Ctx } from '../m2/support.js';

/** Has the rider collected this cook's meals for the day? Filled by M5 later; the default says not yet. */
export interface PickupView { collected(cookId: string, day: string): Promise<boolean> }
export const noPickups: PickupView = { collected: async () => false };

export interface M4Ctx { m2: M2Ctx; m3: M3Ctx; m8: M8Ctx; pickups: PickupView }
export const M4 = { module: 'M4' };
export const db = (m4: M4Ctx) => m4.m3.ctx.db;
export const now = (m4: M4Ctx) => m4.m3.ctx.clock.now();

export type Meal = Pick<MealInfo, 'mealDayId' | 'subscriptionId' | 'day' | 'customerId' | 'area' | 'needs'>;
export type Reason =
  | 'cook_not_active' | 'cook_unavailable' | 'no_capacity_set' | 'diet_mismatch' | 'allergen_conflict' | 'area_not_served' | 'not_opted_in' | 'at_capacity';

/** M4 never defaults an unset value: operations is told and the caller sees `parameter_not_set` (M4-FR-13). */
export async function need<T>(m4: M4Ctx, name: string): Promise<T> {
  const p = await getParameter(m4.m3.ctx, name);
  if (!p.set) {
    await alert(m4, 'parameter_not_set', name, `param:${name}:${now(m4).toISOString().slice(0, 13)}`);
    throw new Refused('parameter_not_set');
  }
  return p.value as T;
}

/** An operations alert: an event, and a notice to the operations role through M8. */
export async function alert(m4: M4Ctx, kind: string, reference: string, key: string) {
  await emit(db(m4), `alert:${key}`, 'OperationsAlert', { kind, reference, module: 'M4' }, now(m4));
  try { await requestNotice(m4.m8, { module: 'M4' }, { type: 'ops_alert', audience: { role: 'operations' }, data: { kind, reference }, actionKey: `alert:${key}` }); } catch { /* M8 alerts operations itself when it cannot deliver */ }
}

export async function loadMeal(m4: M4Ctx, by: { mealDayId: string } | { subscriptionId: string; day: string }) {
  return mealDayInfo(m4.m2, M4, by);
}
export const isActive = (state: string) => state === 'scheduled' || state === 'redirected';

/**
 * The one rule chain (M4-DEC-002): active, available, capacity set, diets declared, no allergen on her menu that day,
 * delivery area (suggestions and replacements), accepts replacements (replacements only), room left.
 * Returns the first failing reason, or the free places.
 */
export async function check(m4: M4Ctx, cookId: string, meal: Pick<Meal, 'day' | 'area' | 'needs'>, o: { replacement?: boolean; area?: boolean; skipCapacity?: boolean } = {}):
  Promise<{ ok: true; free: number; values: Record<string, unknown> } | { ok: false; reason: Reason }> {
  let v;
  try { v = await getCookDayView(m4.m3, M4, cookId, meal.day); } catch { return { ok: false, reason: 'cook_not_active' }; }
  if (v.unavailableReasons.some((r) => r.startsWith('status:') || r === 'account_inactive' || r === 'registration_invalid')) return { ok: false, reason: 'cook_not_active' };
  if (!v.available) return { ok: false, reason: 'cook_unavailable' };
  if (!v.capacity.set) return { ok: false, reason: 'no_capacity_set' };
  const terms = [...meal.needs.allergies, ...meal.needs.preferences];
  if (terms.some((t) => !v.diets.includes(t))) return { ok: false, reason: 'diet_mismatch' };
  const allergens: string[] = v.menuEntry?.allergens ?? [];
  if (meal.needs.allergies.some((a) => allergens.includes(a))) return { ok: false, reason: 'allergen_conflict' };
  if (o.area && !(meal.area && v.deliveryAreas.includes(meal.area))) return { ok: false, reason: 'area_not_served' };
  if (o.replacement && !v.acceptsReplacements) return { ok: false, reason: 'not_opted_in' };
  const load = (await db(m4).query(`select allocated, held from m4.cook_day where cook_id=$1 and day=$2`, [cookId, meal.day])).rows[0];
  const free = v.capacity.value - (load ? load.allocated + load.held : 0);
  if (!o.skipCapacity && free <= 0) return { ok: false, reason: 'at_capacity' };
  return { ok: true, free, values: { capacity: v.capacity.value, free, area: meal.area, terms } };
}

/** Lock cook-day rows in a fixed order, so two moves at once can never wait on each other. */
export async function lockDays(q: Q, rows: { cookId: string; day: string }[]) {
  const uniq = [...new Map(rows.map((r) => [`${r.cookId}|${r.day}`, r])).values()].sort((a, b) => (a.cookId + a.day).localeCompare(b.cookId + b.day));
  const out = new Map<string, { allocated: number; held: number }>();
  for (const r of uniq) {
    await q.query(`insert into m4.cook_day(cook_id, day) values ($1,$2) on conflict do nothing`, [r.cookId, r.day]);
    const l = (await q.query(`select allocated, held from m4.cook_day where cook_id=$1 and day=$2 for update`, [r.cookId, r.day])).rows[0];
    out.set(`${r.cookId}|${r.day}`, l);
  }
  return out;
}
const decision = (q: Q, at: Date, meal: { mealDayId: string; day: string }, allocationId: string | null, cookId: string | null, previous: string | null, rule: string, values: unknown, by: string) =>
  q.query(`insert into m4.decision(at,meal_day_id,allocation_id,day,cook_id,previous_cook_id,rule,values,decided_by) values ($1,$2,$3,$4,$5,$6,$7,$8,$9) returning id`,
    [at, meal.mealDayId, allocationId, meal.day, cookId, previous, rule, JSON.stringify(values), by]);

export interface Placed { ok: true; previous: string | null; decisionId: number; allocationId: string }
/**
 * Put a meal with a cook: take her place and write the allocation and its decision in one step under the row lock (M4-FR-02).
 * `holdKey` converts a held place instead of taking a new one. Refuses when she is full.
 */
export async function place(m4: M4Ctx, meal: Meal, cookId: string, o: { rule: string; by: string; kind: 'subscribed' | 'replacement' | 'manual'; purpose?: 'regular' | 'wrong_meal'; holdKey?: string; values?: unknown }):
  Promise<Placed | { ok: false; reason: 'at_capacity' }> {
  const purpose = o.purpose ?? 'regular';
  const at = now(m4);
  const cap = await getCookDayView(m4.m3, M4, cookId, meal.day).then((v) => (v.capacity.set ? v.capacity.value : 0)).catch(() => 0);
  return db(m4).tx(async (q) => {
    const cur = (await q.query(`select id, cook_id, state from m4.allocation where meal_day_id=$1 and purpose=$2 for update`, [meal.mealDayId, purpose])).rows[0];
    const prev = cur?.state === 'planned' ? (cur.cook_id as string) : null;
    const locks = [{ cookId, day: meal.day }, ...(prev && prev !== cookId ? [{ cookId: prev, day: meal.day }] : [])];
    const load = await lockDays(q, locks);
    if (cur?.state === 'planned' && prev === cookId) return { ok: true as const, previous: prev, decisionId: 0, allocationId: cur.id as string }; // already there: nothing changes
    const hold = o.holdKey ? (await q.query(`select state from m4.hold_day where key=$1 and day=$2 and cook_id=$3 for update`, [o.holdKey, meal.day, cookId])).rows[0] : null;
    const l = load.get(`${cookId}|${meal.day}`)!;
    if (hold?.state === 'held') {
      await q.query(`update m4.hold_day set state='converted' where key=$1 and day=$2`, [o.holdKey, meal.day]);
      await q.query(`update m4.cook_day set held=held-1, allocated=allocated+1 where cook_id=$1 and day=$2`, [cookId, meal.day]);
    } else {
      if (l.allocated + l.held >= cap) return { ok: false as const, reason: 'at_capacity' as const };
      await q.query(`update m4.cook_day set allocated=allocated+1 where cook_id=$1 and day=$2`, [cookId, meal.day]);
    }
    if (prev && prev !== cookId) await q.query(`update m4.cook_day set allocated=allocated-1 where cook_id=$1 and day=$2`, [prev, meal.day]);
    const row = (await q.query(
      `insert into m4.allocation(meal_day_id,purpose,subscription_id,customer_id,day,cook_id,kind,state,reason,decided_by,decided_at) values ($1,$2,$3,$4,$5,$6,$7,'planned',$8,$9,$10)
       on conflict (meal_day_id, purpose) do update set cook_id=$6, kind=$7, state='planned', reason=$8, decided_by=$9, decided_at=$10 returning id`,
      [meal.mealDayId, purpose, meal.subscriptionId, meal.customerId, meal.day, cookId, o.kind, o.rule, o.by, at])).rows[0];
    const d = await decision(q, at, meal, row.id, cookId, prev, o.rule, o.values ?? {}, o.by);
    await emit(q, `allocated:${d.rows[0].id}`, 'MealAllocated', { mealDayId: meal.mealDayId, purpose, cookId, day: meal.day }, at); // to M5 (delivery task)
    return { ok: true as const, previous: prev, decisionId: d.rows[0].id as number, allocationId: row.id as string };
  });
}

/** Take a meal out of the plan (skip, pause, exception): the place is free again (M4-FR-09). Never undone by a reassignment run. */
export async function remove(m4: M4Ctx, meal: { mealDayId: string; day: string }, rule: string, by = 'system') {
  const at = now(m4);
  return db(m4).tx(async (q) => {
    const rows = (await q.query(`select id, cook_id, state from m4.allocation where meal_day_id=$1 and state<>'removed' for update`, [meal.mealDayId])).rows;
    let n = 0;
    for (const cur of rows) {
      if (cur.state === 'planned') {
        await lockDays(q, [{ cookId: cur.cook_id, day: meal.day }]);
        await q.query(`update m4.cook_day set allocated=allocated-1 where cook_id=$1 and day=$2`, [cur.cook_id, meal.day]);
      }
      await q.query(`update m4.allocation set state='removed', reason=$2, decided_by=$3, decided_at=$4 where id=$1`, [cur.id, rule, by, at]);
      await decision(q, at, meal, cur.id, null, cur.state === 'planned' ? cur.cook_id : null, rule, {}, by);
      n++;
    }
    return n;
  });
}

/** Nobody qualifies: the meal is Unfulfilled, never forced on an ineligible cook (M4-BR-04). M7, M6, M8 and operations are told. */
export async function unfulfilled(m4: M4Ctx, meal: Meal, why: string, o: { purpose?: 'regular' | 'wrong_meal'; by?: string } = {}) {
  const at = now(m4); const purpose = o.purpose ?? 'regular'; const by = o.by ?? 'system';
  const out = await db(m4).tx(async (q) => {
    const cur = (await q.query(`select id, cook_id, state from m4.allocation where meal_day_id=$1 and purpose=$2 for update`, [meal.mealDayId, purpose])).rows[0];
    if (cur?.state === 'unfulfilled') return null; // already so
    const prev = cur?.state === 'planned' ? (cur.cook_id as string) : null;
    if (prev) { await lockDays(q, [{ cookId: prev, day: meal.day }]); await q.query(`update m4.cook_day set allocated=allocated-1 where cook_id=$1 and day=$2`, [prev, meal.day]); }
    const row = (await q.query(
      `insert into m4.allocation(meal_day_id,purpose,subscription_id,customer_id,day,cook_id,kind,state,reason,decided_by,decided_at) values ($1,$2,$3,$4,$5,null,null,'unfulfilled',$6,$7,$8)
       on conflict (meal_day_id, purpose) do update set cook_id=null, kind=null, state='unfulfilled', reason=$6, decided_by=$7, decided_at=$8 returning id`,
      [meal.mealDayId, purpose, meal.subscriptionId, meal.customerId, meal.day, why, by, at])).rows[0];
    const d = await decision(q, at, meal, row.id, null, prev, `unfulfilled:${why}`, {}, by);
    const id = d.rows[0].id as number;
    await emit(q, `unfulfilled:${id}`, 'MealUnfulfilled', { mealDayId: meal.mealDayId, subscriptionId: meal.subscriptionId, day: meal.day, reason: why, purpose }, at); // to M7 (not charged), M6 (credit)
    return id;
  });
  if (out === null) return false;
  try { await requestNotice(m4.m8, { module: 'M4' }, { type: 'meal_unfulfilled', audience: { account: meal.customerId }, data: { day: meal.day }, actionKey: `unfulfilled:${out}` }); } catch { /* the decision stands */ }
  await alert(m4, 'meal_unfulfilled', meal.mealDayId, `unfulfilled:${out}`);
  return true;
}

/** Latest moment a replacement can still be attempted for a day (M4-FR-06). Unset: no default, operations alerted. */
export async function latestReplacement(m4: M4Ctx, day: string) {
  const t = await need<string>(m4, 'm4.replacement_latest_time');
  const { tz } = await cutoffRule(m4.m2);
  if (!tz) { await alert(m4, 'parameter_not_set', 'platform.time_zone', `param:tz:${now(m4).toISOString().slice(0, 13)}`); throw new Refused('parameter_not_set'); }
  return wallToUtc(day, t, tz);
}
export async function dayCutoff(m4: M4Ctx, day: string) {
  const { cutoff, tz } = await cutoffRule(m4.m2);
  if (!cutoff || !tz) throw new Refused('parameter_not_set');
  return cutoffInstant(day, cutoff, tz);
}
export { getCook };
