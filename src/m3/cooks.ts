import { createAccount } from '../m1/accounts.js';
import { Refused } from '../m1/context.js';
import { emit } from '../platform/events.js';
import { authoriseCook, getCook, param, record, requireOps, type M3Ctx } from './support.js';

/** Operations invites a cook: an M1 account (cook role) and an M3 profile with status "invited" (M3-FR-14). */
export async function inviteCook(m3: M3Ctx, actor: string, a: { phone?: string; email?: string; displayName?: string }) {
  const { ctx } = m3;
  const { accountId } = await createAccount(ctx, actor, { role: 'cook', ...a });
  const now = ctx.clock.now();
  await ctx.db.tx(async (q) => {
    await q.query(`insert into m3.cook(account_id,display_name,created_at) values ($1,$2,$3)`, [accountId, a.displayName ?? null, now]);
    await q.query(`insert into m3.status_history(cook_id,status,reason,changed_by,at) values ($1,'invited','invited',$2,$3)`, [accountId, actor, now]);
    await record(q, now, accountId, 'cook_invited', actor, true, undefined, { status: 'invited' });
  });
  return { cookId: accountId };
}

/** The cook sets up her own profile (also while invited); operations may do it with her (pickup window). */
export async function updateProfile(m3: M3Ctx, actor: string, cookId: string,
  f: { displayName?: string; kitchenArea?: string; pickupDetails?: string; pickupWindow?: string }) {
  const { onBehalf, cook } = await authoriseCook(m3, actor, cookId, { allowInvited: true });
  const now = m3.ctx.clock.now();
  const next = {
    display_name: f.displayName ?? cook.display_name, kitchen_area: f.kitchenArea ?? cook.kitchen_area,
    pickup_details: f.pickupDetails ?? cook.pickup_details, pickup_window: f.pickupWindow ?? cook.pickup_window,
  };
  await m3.ctx.db.tx(async (q) => {
    await q.query(`update m3.cook set display_name=$2,kitchen_area=$3,pickup_details=$4,pickup_window=$5 where account_id=$1`,
      [cookId, next.display_name, next.kitchen_area, next.pickup_details, next.pickup_window]);
    await record(q, now, cookId, 'profile', actor, onBehalf,
      { display_name: cook.display_name, kitchen_area: cook.kitchen_area, pickup_details: cook.pickup_details, pickup_window: cook.pickup_window }, next);
  });
}

/** The check (a call or a visit) is recorded: who, when, what kind (M3-FR-14). */
export async function recordCookCheck(m3: M3Ctx, actor: string, cookId: string, kind: string) {
  await requireOps(m3, actor, 'check', 'cook', cookId);
  await getCook(m3, cookId);
  const now = m3.ctx.clock.now();
  await m3.ctx.db.tx(async (q) => {
    await q.query(`insert into m3.cook_check(cook_id,kind,checked_by,checked_at) values ($1,$2,$3,$4)`, [cookId, kind, actor, now]);
    await record(q, now, cookId, 'check_recorded', actor, true, undefined, { kind });
  });
}

/** Food-safety registration number (M3-FR-26). Not legal advice; the rules are for an adviser (OQ-105). */
export async function recordRegistration(m3: M3Ctx, actor: string, cookId: string, number: string) {
  await requireOps(m3, actor, 'check', 'cook', cookId);
  const cook = await getCook(m3, cookId);
  if (!number.trim()) throw new Refused('number_required');
  const now = m3.ctx.clock.now();
  await m3.ctx.db.tx(async (q) => {
    await q.query(`update m3.cook set registration_number=$2, registration_state='valid' where account_id=$1`, [cookId, number.trim()]);
    await record(q, now, cookId, 'registration', actor, true, { number: cook.registration_number, state: cook.registration_state }, { number: number.trim(), state: 'valid' });
  });
}
/** An invalid number makes her unavailable until corrected (see views.ts). */
export async function markRegistrationInvalid(m3: M3Ctx, actor: string, cookId: string, reason: string) {
  await requireOps(m3, actor, 'check', 'cook', cookId);
  const cook = await getCook(m3, cookId);
  const now = m3.ctx.clock.now();
  await m3.ctx.db.tx(async (q) => {
    await q.query(`update m3.cook set registration_state='invalid' where account_id=$1`, [cookId]);
    await record(q, now, cookId, 'registration_invalid', actor, true, { state: cook.registration_state }, { state: 'invalid' }, reason);
    await emit(q, `cook-status:${cookId}:registration-invalid:${now.getTime()}`, 'CookStatusChanged', { cookId, registration: 'invalid' }, now);
  });
}

/**
 * Status changes (M3-FR-08, M3-FR-14, M3-FR-26). A reason is required.
 * activate (invited): operations, needs a recorded check and a valid registration number.
 * suspend: any operations user, at once. reinstate (suspended to active) and remove (left): the lead or an administrator.
 */
export async function setCookStatus(m3: M3Ctx, actor: string, cookId: string, status: 'active' | 'suspended' | 'left', reason: string) {
  if (!reason?.trim()) throw new Refused('reason_required');
  const cook = await getCook(m3, cookId);
  if (cook.status === status) return { done: true };
  const action = status === 'suspended' ? 'suspend' : status === 'left' ? 'remove' : cook.status === 'invited' ? 'activate' : 'reinstate';
  if (status === 'suspended' && cook.status !== 'active') throw new Refused('bad_transition');
  if (status === 'active' && !['invited', 'suspended'].includes(cook.status)) throw new Refused('bad_transition');
  await requireOps(m3, actor, action, 'cook', cookId);
  if (status === 'active') {
    const checked = (await m3.ctx.db.query(`select 1 from m3.cook_check where cook_id=$1 limit 1`, [cookId])).rows.length > 0;
    if (cook.status === 'invited' && !checked) throw new Refused('check_required'); // AC-M3-12
    if (!cook.registration_number || cook.registration_state !== 'valid') throw new Refused('registration_required'); // AC-M3-25
  }
  const now = m3.ctx.clock.now();
  await m3.ctx.db.tx(async (q) => {
    await q.query(`update m3.cook set status=$2 where account_id=$1`, [cookId, status]);
    await q.query(`insert into m3.status_history(cook_id,status,reason,changed_by,at) values ($1,$2,$3,$4,$5)`, [cookId, status, reason, actor, now]);
    await record(q, now, cookId, 'status', actor, true, { status: cook.status }, { status }, reason);
    await emit(q, `cook-status:${cookId}:${status}:${now.getTime()}`, 'CookStatusChanged', { cookId, status }, now); // to M4, M8, M2
  });
  return { done: true };
}

/** Delivery areas are assigned by operations only, from the list kept in M1 (M3-FR-19). */
export async function assignDeliveryAreas(m3: M3Ctx, actor: string, cookId: string, areas: string[]) {
  await requireOps(m3, actor, 'assign', 'delivery_areas', cookId);
  const cook = await getCook(m3, cookId);
  const known = await param<string[]>(m3, 'platform.delivery_areas');
  if (areas.some((a) => !known.includes(a))) throw new Refused('unknown_area');
  const now = m3.ctx.clock.now();
  await m3.ctx.db.tx(async (q) => {
    await q.query(`update m3.cook set delivery_areas=$2 where account_id=$1`, [cookId, areas]);
    await record(q, now, cookId, 'delivery_areas', actor, true, cook.delivery_areas, areas);
  });
}

/** A yes or no, once, in her profile (M3-FR-18). */
export async function setAcceptsReplacements(m3: M3Ctx, actor: string, cookId: string, accepts: boolean) {
  const { onBehalf, cook } = await authoriseCook(m3, actor, cookId);
  const now = m3.ctx.clock.now();
  await m3.ctx.db.tx(async (q) => {
    await q.query(`update m3.cook set accepts_replacements=$2 where account_id=$1`, [cookId, accepts]);
    await record(q, now, cookId, 'accepts_replacements', actor, onBehalf, cook.accepts_replacements, accepts);
  });
}

/** Operations extends the shared list of allergens and diets (M3-BR-06). */
export async function addDietaryTerm(m3: M3Ctx, actor: string, term: string, kind: 'allergen' | 'diet') {
  await requireOps(m3, actor, 'edit', 'dietary_list');
  await m3.ctx.db.query(`insert into m3.dietary_term(term,kind) values ($1,$2) on conflict do nothing`, [term, kind]);
}

/** Diets and allergen exclusions she can serve, from the shared list; history kept (M3-FR-06). */
export async function declareDiets(m3: M3Ctx, actor: string, cookId: string, diets: string[]) {
  const { onBehalf } = await authoriseCook(m3, actor, cookId);
  const known = (await m3.ctx.db.query(`select term from m3.dietary_term`)).rows.map((r) => r.term as string);
  if (diets.some((d) => !known.includes(d))) throw new Refused('unknown_term');
  const now = m3.ctx.clock.now();
  const sorted = [...new Set(diets)].sort();
  await m3.ctx.db.tx(async (q) => {
    const prev = (await q.query(`select diets from m3.diet_declaration where cook_id=$1 order by id desc limit 1`, [cookId])).rows[0];
    await q.query(`insert into m3.diet_declaration(cook_id,diets,declared_at) values ($1,$2,$3)`, [cookId, sorted, now]);
    await record(q, now, cookId, 'diets', actor, onBehalf, prev ? prev.diets : [], sorted);
  });
}

/**
 * One meal, one mark, system time (M3-FR-25, BR-017). There is no time argument, so nothing can be backdated,
 * and no group operation. A repeat for the same meal returns the first mark.
 */
export async function markReady(m3: M3Ctx, actor: string, cookId: string, mealRef: string) {
  await authoriseCook(m3, actor, cookId);
  const now = m3.ctx.clock.now();
  return m3.ctx.db.tx(async (q) => {
    const ins = await q.query(`insert into m3.ready_mark(meal_ref,cook_id,marked_at) values ($1,$2,$3) on conflict (meal_ref) do nothing returning marked_at`, [mealRef, cookId, now]);
    if (!ins.rows[0]) {
      const ex = (await q.query(`select cook_id, marked_at from m3.ready_mark where meal_ref=$1`, [mealRef])).rows[0];
      if (ex.cook_id !== cookId) throw new Refused('not_your_meal');
      return { markedAt: ex.marked_at as Date, repeat: true };
    }
    await emit(q, `ready:${mealRef}`, 'MealReady', { mealRef, cookId }, now); // to M5 and M6
    return { markedAt: ins.rows[0].marked_at as Date, repeat: false };
  });
}
