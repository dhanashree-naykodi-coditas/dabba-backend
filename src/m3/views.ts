import { checkAccess } from '../m1/access.js';
import { recordPersonalDataView } from '../m1/accounts.js';
import { Refused, type Caller } from '../m1/context.js';
import { rolesOf } from '../m1/roles.js';
import { addDays, weekdayIndex } from '../platform/time.js';
import { getCook, type M3Ctx } from './support.js';

const READERS = ['M2', 'M4', 'M5', 'M7'];

async function menuFor(m3: M3Ctx, cookId: string, day: string) {
  return (await m3.ctx.db.query(
    `select week_start, version, entries from m3.menu where cook_id=$1 and week_start<=$2 and week_start>$3 order by week_start desc, version desc limit 1`,
    [cookId, day, addDays(day, -7)])).rows[0] as { week_start: string; version: number; entries: any[] } | undefined;
}

/**
 * GetCookDayView (M3-FR-09): one read-only view per cook and day for M2, M4, M5 and M7.
 * Anything not set says so ("not set"); no value is guessed (M3-BR-03). A suspended or left cook, an inactive account
 * and an invalid registration make her unavailable for every day (M3-BR-04, M3-FR-26).
 */
export async function getCookDayView(m3: M3Ctx, caller: Caller, cookId: string, day: string) {
  if (!READERS.includes(caller.module)) throw new Refused('caller_not_allowed');
  const { ctx } = m3;
  const cook = await getCook(m3, cookId);
  const db = ctx.db;
  const reasons: string[] = [];
  if (cook.status !== 'active') reasons.push(`status:${cook.status}`);
  if (!(await rolesOf(db, cookId, ctx.clock.now())).includes('cook')) reasons.push('account_inactive'); // deactivated in M1 = left
  if (cook.registration_state === 'invalid') reasons.push('registration_invalid');
  const away = (await db.query(`select 1 from m3.availability where cook_id=$1 and from_day<=$2 and to_day>=$2 limit 1`, [cookId, day])).rows.length > 0;
  if (away) reasons.push('unavailable');

  const cap = (await db.query(`select value from m3.capacity where cook_id=$1 and weekday=$2 and effective_from<=$3 order by effective_from desc, id desc limit 1`, [cookId, weekdayIndex(day), day])).rows[0];
  const price = (await db.query(`select amount_minor, currency from m3.price where cook_id=$1 and effective_from<=$2 order by effective_from desc, id desc limit 1`, [cookId, day])).rows[0];
  const diets = (await db.query(`select diets from m3.diet_declaration where cook_id=$1 order by id desc limit 1`, [cookId])).rows[0];
  const menu = await menuFor(m3, cookId, day);
  return {
    cookId, day, available: reasons.length === 0, unavailableReasons: reasons, status: cook.status,
    capacity: cap ? { set: true as const, value: cap.value as number } : { set: false as const },
    price: price ? { set: true as const, minor: Number(price.amount_minor), currency: price.currency as string } : { set: false as const },
    menuEntry: menu?.entries.find((e) => e.day === day) ?? null,
    diets: diets ? (diets.diets as string[]) : [], dietsDeclared: !!diets,
    acceptsReplacements: cook.accepts_replacements, deliveryAreas: cook.delivery_areas,
    rating: null, // held (OQ-013)
  };
}

/**
 * GetCookPublicView (M3-FR-07, M3-FR-23): name, kitchen area, registration number, published menu with allergens and diet tags.
 * Never the phone, pickup details or exact kitchen address. Ratings are not shown until the ratings decision.
 */
export async function getCookPublicView(m3: M3Ctx, viewer: string, cookId: string, day: string) {
  const d = await checkAccess(m3.ctx, viewer, 'view', 'cook.public');
  const cook = await getCook(m3, cookId).catch(() => null);
  if (!d.allow || !cook || cook.status !== 'active') throw new Refused('not_available'); // same answer for "no such cook"
  const menu = await menuFor(m3, cookId, day);
  return {
    cookId, name: cook.display_name, area: cook.kitchen_area, registrationNumber: cook.registration_number,
    menu: menu ? menu.entries : null, menuStatus: menu ? 'published' : 'menu not yet published',
  };
}

/** Operations see everything M3 holds about a cook (REQ-026); each view is recorded without content (M1-FR-014). */
export async function getCookForOperations(m3: M3Ctx, actor: string, cookId: string) {
  const d = await checkAccess(m3.ctx, actor, 'view', 'cook.profile');
  if (!d.allow) throw new Refused('not_authorised');
  const cook = await getCook(m3, cookId);
  await recordPersonalDataView(m3.ctx, actor, `cook:${cookId}`);
  const checks = (await m3.ctx.db.query(`select kind, checked_by, checked_at from m3.cook_check where cook_id=$1 order by id`, [cookId])).rows;
  const history = (await m3.ctx.db.query(`select status, reason, changed_by, at from m3.status_history where cook_id=$1 order by id`, [cookId])).rows;
  return { ...cook, checks, statusHistory: history };
}

/** Suggestion rule (M3-BR-05): only cooks who declared every diet the customer needs. */
export async function cooksDeclaring(m3: M3Ctx, caller: Caller, needed: string[]) {
  if (!READERS.includes(caller.module)) throw new Refused('caller_not_allowed');
  const r = await m3.ctx.db.query(
    `select c.account_id from m3.cook c join lateral
       (select diets from m3.diet_declaration d where d.cook_id=c.account_id order by id desc limit 1) x on true
     where c.status='active' and x.diets @> $1::text[] order by c.account_id`, [needed]);
  return r.rows.map((x) => x.account_id as string);
}

/** Active cooks, for suggestions (read-only; callers M2 and M4). */
export async function listActiveCooks(m3: M3Ctx, caller: Caller) {
  if (!READERS.includes(caller.module)) throw new Refused('caller_not_allowed');
  return (await m3.ctx.db.query(`select account_id, delivery_areas from m3.cook where status='active' order by account_id`)).rows
    .map((r) => ({ cookId: r.account_id as string, deliveryAreas: r.delivery_areas as string[] }));
}

/** The shared fixed list of allergens and diets (M3-BR-06), read by M2 for customer profiles. */
export async function listDietaryTerms(m3: M3Ctx, caller: Caller) {
  if (!READERS.includes(caller.module)) throw new Refused('caller_not_allowed');
  return (await m3.ctx.db.query(`select term, kind from m3.dietary_term order by term`)).rows as { term: string; kind: 'allergen' | 'diet' }[];
}

/** The cook's ready mark for a meal, for M5 (M3-FR-25, BR-017). */
export async function readyMarkFor(m3: M3Ctx, caller: Caller, mealRef: string) {
  if (caller.module !== 'M5' && caller.module !== 'M6') throw new Refused('caller_not_allowed');
  const r = (await m3.ctx.db.query(`select marked_at from m3.ready_mark where meal_ref=$1`, [mealRef])).rows[0];
  return r ? (r.marked_at as Date) : null;
}

/** The cook's food-safety registration number, for the receipt (M7-FR-29). Read-only. */
export async function registrationFor(m3: M3Ctx, caller: Caller, cookId: string) {
  if (caller.module !== 'M7') throw new Refused('caller_not_allowed');
  return ((await getCook(m3, cookId)).registration_number as string | null) ?? null;
}

/**
 * Everything a cook sees and edits about herself on one screen: profile, diets, capacity and price in force today, her recent menus,
 * unavailable days and the shared allergen and diet list. Her own data only (M3-FR-23); anything not set says so.
 */
export async function getOwnOverview(m3: M3Ctx, actor: string, day: string) {
  if (!(await checkAccess(m3.ctx, actor, 'manage', 'cook.own', actor)).allow) throw new Refused('not_authorised');
  const db = m3.ctx.db;
  const cook = await getCook(m3, actor);
  const capacity = [];
  for (let w = 0; w < 7; w++) {
    const c = (await db.query(`select value from m3.capacity where cook_id=$1 and weekday=$2 and effective_from<=$3 order by effective_from desc, id desc limit 1`, [actor, w, day])).rows[0];
    capacity.push(c ? (c.value as number) : null);
  }
  const price = (await db.query(`select amount_minor, currency, effective_from::text from m3.price where cook_id=$1 and effective_from<=$2 order by effective_from desc, id desc limit 1`, [actor, day])).rows[0];
  const diets = (await db.query(`select diets from m3.diet_declaration where cook_id=$1 order by id desc limit 1`, [actor])).rows[0];
  const menus = (await db.query(
    `select distinct on (week_start) week_start::text, version, entries from m3.menu where cook_id=$1 order by week_start desc, version desc limit 4`, [actor])).rows;
  const away = (await db.query(`select from_day::text, to_day::text, reason from m3.availability where cook_id=$1 and to_day>=$2 order by from_day`, [actor, day])).rows;
  return {
    cookId: actor, status: cook.status, name: cook.display_name, kitchenArea: cook.kitchen_area, pickupDetails: cook.pickup_details, pickupWindow: cook.pickup_window,
    registrationNumber: cook.registration_number, acceptsReplacements: cook.accepts_replacements, deliveryAreas: cook.delivery_areas,
    diets: diets ? (diets.diets as string[]) : null, capacityByWeekday: capacity, // Monday first; null means not set
    price: price ? { minor: Number(price.amount_minor), currency: price.currency as string, from: price.effective_from as string } : null,
    menus: menus.map((m) => ({ weekStart: m.week_start as string, version: m.version as number, entries: m.entries as any[] })), unavailable: away,
    terms: (await db.query(`select term, kind from m3.dietary_term order by term`)).rows as { term: string; kind: 'allergen' | 'diet' }[],
  };
}

/** Operations: every cook with her status, registration and areas, so cooks can be checked, activated, suspended and given areas (M3-FR-17..19). */
export async function listCooksForOps(m3: M3Ctx, actor: string) {
  if (!(await checkAccess(m3.ctx, actor, 'view', 'cook_review')).allow) throw new Refused('not_authorised');
  const db = m3.ctx.db;
  const rows = (await db.query(
    `select c.account_id, c.display_name, c.status, c.kitchen_area, c.registration_number, c.registration_state, c.delivery_areas, a.phone,
            exists(select 1 from m3.cook_check k where k.cook_id=c.account_id) as checked
     from m3.cook c join m1.account a on a.id=c.account_id order by c.display_name nulls last, c.account_id`)).rows;
  await recordPersonalDataView(m3.ctx, actor, 'm3:cook_list').catch(() => undefined);
  return rows.map((r) => ({ cookId: r.account_id as string, name: r.display_name as string | null, status: r.status as string, kitchenArea: r.kitchen_area as string | null,
    registrationNumber: r.registration_number as string | null, registrationState: r.registration_state as string | null, deliveryAreas: r.delivery_areas as string[], phone: r.phone as string | null, checked: r.checked as boolean }));
}
