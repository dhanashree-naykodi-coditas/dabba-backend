import { emit } from '../platform/events.js';
import { checkAccess } from '../m1/access.js';
import { accessRecord } from '../m1/audit.js';
import { Refused, type Caller } from '../m1/context.js';
import { requestNotice } from '../m8/notices.js';
import { listActiveCooks } from '../m3/views.js';
import { getCook } from '../m3/support.js';
import { alert, check, db, dayCutoff, isActive, latestReplacement, loadMeal, M4, now, place, remove, unfulfilled, type M4Ctx, type Meal, type Reason } from './core.js';

const monthOf = (day: string) => day.slice(0, 7);

/** Replacement meals this cook took in the month (M4-FR-06: fewest first). */
async function replacementsInMonth(m4: M4Ctx, cookId: string, day: string) {
  return (await db(m4).query(`select count(*)::int as n from m4.allocation where cook_id=$1 and state='planned' and kind in ('replacement','manual') and to_char(day,'YYYY-MM')=$2`, [cookId, monthOf(day)])).rows[0].n as number;
}

async function told(m4: M4Ctx, meal: Meal, from: string | null, to: string, decisionId: number) {
  await emit(db(m4), `reassigned:${decisionId}`, 'MealReassigned', { mealDayId: meal.mealDayId, day: meal.day, from, to, customerId: meal.customerId }, now(m4)); // to M5 (pickup), M7 (cook that cooked)
  const name = (await getCook(m4.m3, to)).display_name ?? 'your new cook';
  try {
    await requestNotice(m4.m8, { module: 'M4' }, { type: 'meal_moved', audience: { account: meal.customerId }, data: { day: meal.day, new_cook: name }, actionKey: `moved:${decisionId}` }); // customer, once
    await requestNotice(m4.m8, { module: 'M4' }, { type: 'cook_new_meal', audience: { account: to }, data: { day: meal.day }, actionKey: `newmeal:${decisionId}` }); // the new cook
  } catch { /* the allocation stands; M8 retries and alerts */ }
}

/** The best eligible replacement: area match (her own kitchen area first), then most free capacity, then fewest replacement meals this month. */
async function pickReplacement(m4: M4Ctx, meal: Meal, exclude: string[] = []) {
  const ranked: { cookId: string; free: number; local: number; replacements: number; values: Record<string, unknown> }[] = [];
  for (const c of await listActiveCooks(m4.m3, M4)) {
    if (exclude.includes(c.cookId)) continue;
    const r = await check(m4, c.cookId, meal, { replacement: true, area: true });
    if (!r.ok) continue;
    const cook = await getCook(m4.m3, c.cookId);
    ranked.push({ cookId: c.cookId, free: r.free, local: cook.kitchen_area === meal.area ? 0 : 1, replacements: await replacementsInMonth(m4, c.cookId, meal.day), values: r.values });
  }
  return ranked.sort((a, b) => a.local - b.local || b.free - a.free || a.replacements - b.replacements || a.cookId.localeCompare(b.cookId));
}

/** Try the candidates in order; a place taken by someone else a moment ago just moves on to the next. */
async function placeFirst(m4: M4Ctx, meal: Meal, purpose: 'regular' | 'wrong_meal', rule: string, exclude: string[] = []) {
  for (const c of await pickReplacement(m4, meal, exclude)) {
    const p = await place(m4, meal, c.cookId, { rule, by: 'system', kind: 'replacement', purpose, values: c.values });
    if (p.ok) return { cookId: c.cookId, placed: p };
  }
  return null;
}

/**
 * A meal that needs a (new) cook: move it by the replacement rule until the latest time; after that, or when nobody qualifies, it is Unfulfilled.
 * Reads the meal's current state first: a skipped meal is never allocated (M4-EC-04).
 */
export async function reassign(m4: M4Ctx, mealDayId: string, why: string, purpose: 'regular' | 'wrong_meal' = 'regular') {
  const meal = await loadMeal(m4, { mealDayId });
  if (!meal) throw new Refused('no_such_meal_day');
  if (!isActive(meal.state)) { await remove(m4, meal, 'meal_not_needed'); return { outcome: 'removed' as const }; }
  const cur = (await db(m4).query(`select state, cook_id from m4.allocation where meal_day_id=$1 and purpose=$2`, [mealDayId, purpose])).rows[0];
  const latest = await latestReplacement(m4, meal.day);
  if (now(m4) > latest) { await unfulfilled(m4, meal, `${why}:too_late`, { purpose }); return { outcome: 'unfulfilled' as const }; }
  const found = await placeFirst(m4, meal, purpose, `replacement:${why}`, cur?.cook_id ? [cur.cook_id] : []);
  if (!found) { await unfulfilled(m4, meal, `${why}:no_eligible_cook`, { purpose }); return { outcome: 'unfulfilled' as const }; }
  await told(m4, meal, found.placed.previous, found.cookId, found.placed.decisionId);
  return { outcome: 'moved' as const, cookId: found.cookId };
}

/**
 * Allocate a meal day (M4-FR-01): the subscribed cook if she passes the chain, otherwise it goes through replacement.
 * With a hold key the held place becomes the allocation.
 */
export async function allocateMeal(m4: M4Ctx, mealDayId: string, o: { holdKey?: string; by?: string } = {}) {
  const meal = await loadMeal(m4, { mealDayId });
  if (!meal) throw new Refused('no_such_meal_day');
  if (!isActive(meal.state)) return { outcome: 'removed' as const };
  const cur = (await db(m4).query(`select state, cook_id from m4.allocation where meal_day_id=$1 and purpose='regular'`, [mealDayId])).rows[0];
  if (cur?.state === 'planned' && cur.cook_id === meal.cookId) return { outcome: 'allocated' as const, cookId: meal.cookId };
  const r = await check(m4, meal.cookId, meal, { skipCapacity: !!o.holdKey }); // a held place is already counted
  if (r.ok) {
    const p = await place(m4, meal, meal.cookId, { rule: 'subscribed_cook', by: o.by ?? 'system', kind: 'subscribed', holdKey: o.holdKey, values: r.values });
    if (p.ok) {
      if (p.previous && p.previous !== meal.cookId) await told(m4, meal, p.previous, meal.cookId, p.decisionId);
      return { outcome: 'allocated' as const, cookId: meal.cookId };
    }
  }
  const reason: Reason | 'at_capacity' = r.ok ? 'at_capacity' : r.reason;
  if (reason === 'no_capacity_set') await alert(m4, 'cook_without_capacity', meal.cookId, `nocap:${meal.cookId}:${meal.day}`); // M4-EC-05
  return reassign(m4, mealDayId, `subscribed_cook_${reason}`);
}

/** Every future meal of a cook in a date range is moved or marked Unfulfilled, in date order (M4-EC-01, AC-M4-15). */
export async function reassignCook(m4: M4Ctx, cookId: string, range: { from?: string; to?: string } = {}) {
  const today = now(m4).toISOString().slice(0, 10);
  const rows = (await db(m4).query(
    `select meal_day_id, purpose from m4.allocation where cook_id=$1 and state='planned' and day>=$2 and day>=$3 and day<=$4 order by day, id`,
    [cookId, range.from ?? '0001-01-01', range.from && range.from > today ? range.from : today, range.to ?? '9999-12-31'])).rows;
  const out: Awaited<ReturnType<typeof reassign>>[] = [];
  for (const r of rows) out.push(await reassign(m4, r.meal_day_id, 'cook_unavailable', r.purpose));
  return out;
}

/**
 * M6 asks for a replacement for a wrong meal (M4-FR-20). Same rule as a cook who cannot cook; the original cook is not preferred.
 * Answers with the new allocation or "none found". M5 gets an urgent task.
 */
export async function requestReplacementAllocation(m4: M4Ctx, caller: Caller, a: { mealDayId: string; reason: string }) {
  if (caller.module !== 'M6') throw new Refused('caller_not_allowed');
  const meal = await loadMeal(m4, { mealDayId: a.mealDayId });
  if (!meal) throw new Refused('no_such_meal_day');
  const again = (await db(m4).query(`select cook_id, state from m4.allocation where meal_day_id=$1 and purpose='wrong_meal'`, [a.mealDayId])).rows[0];
  if (again?.state === 'planned') return { found: true as const, cookId: again.cook_id as string, repeat: true };
  const found = await placeFirst(m4, meal, 'wrong_meal', `wrong_meal:${a.reason}`);
  if (!found) return { found: false as const };
  await emit(db(m4), `urgent-replacement:${found.placed.decisionId}`, 'UrgentReplacementTask', { mealDayId: meal.mealDayId, day: meal.day, cookId: found.cookId }, now(m4)); // to M5
  return { found: true as const, cookId: found.cookId, repeat: false };
}

/** Operations assigns by hand when automatic allocation found nobody. Every automatic filter applies; there is no override (M4-FR-25). */
export async function manualReplacement(m4: M4Ctx, operator: string, a: { mealDayId: string; cookId: string; reason: string }) {
  const ctx = m4.m3.ctx;
  if (!(await checkAccess(ctx, operator, 'assign', 'allocation')).allow) {
    await accessRecord(db(m4), now(m4), 'refused_change', operator, a.mealDayId, 'm4:assign:allocation');
    throw new Refused('not_authorised');
  }
  if (!a.reason?.trim()) throw new Refused('reason_required');
  const meal = await loadMeal(m4, { mealDayId: a.mealDayId });
  if (!meal) throw new Refused('no_such_meal_day');
  if (!isActive(meal.state)) throw new Refused('meal_not_needed');
  if (now(m4) > (await latestReplacement(m4, meal.day))) throw new Refused('too_late');
  const r = await check(m4, a.cookId, meal, { replacement: true, area: true });
  if (!r.ok) throw new Refused(r.reason);
  const p = await place(m4, meal, a.cookId, { rule: `manual:${a.reason}`, by: operator, kind: 'manual', values: r.values });
  if (!p.ok) throw new Refused('at_capacity');
  await told(m4, meal, p.previous, a.cookId, p.decisionId);
  return { cookId: a.cookId };
}

/**
 * Add a meal after the plan was made (M4-FR-24). A direct add is refused once the cutoff has passed or the rider collected;
 * an approved exception or a replacement is still accepted.
 */
export async function addMeal(m4: M4Ctx, caller: Caller, a: { mealDayId: string; reason: 'new' | 'exception' | 'replacement' }) {
  if (caller.module !== 'M2' && caller.module !== 'M6') throw new Refused('caller_not_allowed');
  const meal = await loadMeal(m4, { mealDayId: a.mealDayId });
  if (!meal) throw new Refused('no_such_meal_day');
  if (a.reason === 'new') {
    if (now(m4) >= (await dayCutoff(m4, meal.day))) throw new Refused('list_sealed');
    if (await m4.pickups.collected(meal.cookId, meal.day)) throw new Refused('list_sealed');
  }
  return allocateMeal(m4, a.mealDayId, { by: `add:${a.reason}` });
}

/** M2 reported the meal day's state: bring the allocation in line with what M2 holds now, not with the order the events came (M4-FR-14). */
export async function syncMeal(m4: M4Ctx, mealDayId: string) {
  const meal = await loadMeal(m4, { mealDayId });
  if (!meal) return;
  if (!isActive(meal.state)) { await remove(m4, meal, `meal_${meal.state}`); return; }
  const cur = (await db(m4).query(`select state from m4.allocation where meal_day_id=$1 and purpose='regular'`, [mealDayId])).rows[0];
  if (!cur || cur.state === 'removed') await allocateMeal(m4, mealDayId); // a pause that ended: the meal is needed again
}
