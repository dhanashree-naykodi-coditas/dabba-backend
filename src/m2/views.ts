import { checkAccess } from '../m1/access.js';
import { Refused, type Caller } from '../m1/context.js';
import { getParameter } from '../m1/parameters.js';
import { emit } from '../platform/events.js';
import { cutoffInstant } from '../platform/time.js';
import type { CustomerView } from '../m3/support.js';
import { dietOn } from './profile.js';
import { cutoffRule, db, getSub, isParty, now, param, refuse, today, type M2Ctx } from './support.js';

type Reader = { module: string } | { account: string };

/**
 * GetMealList (M2-FR-10, AC-M2-08): the meals needed on one day. Skipped, paused and skipped-by-exception days are left out.
 * M4 sees everything; M5 sees no dietary information. An account sees each field only as the M1 role table allows
 * (a rider never sees allergies); a withheld field is recorded as refused. Nobody edits it.
 */
export async function getMealList(m2: M2Ctx, reader: Reader, day: string) {
  const rows = (await db(m2).query(
    `select d.subscription_id, d.cook_id, d.state, s.payer_id, coalesce(a.id, da.id) as addr_id, coalesce(a.label, da.label) as label, coalesce(a.text, da.text) as text, coalesce(a.area, da.area) as area
     from m2.meal_day d join m2.subscription s on s.id=d.subscription_id
     left join m2.address a on a.id=d.address_id left join m2.address da on da.id=s.default_address_id
     where d.day=$1 and d.state in ('scheduled','redirected') and s.state='active' order by d.subscription_id`, [day])).rows;
  const ctx = m2.m3.ctx;
  if ('module' in reader && !['M4', 'M5'].includes(reader.module)) throw new Refused('caller_not_allowed');
  const out = [];
  for (const r of rows) {
    const members = (await db(m2).query(`select account_id from m2.member where subscription_id=$1 order by account_id`, [r.subscription_id])).rows.map((m) => m.account_id as string);
    let withAddress = true, withDiet = true;
    if ('module' in reader) withDiet = reader.module === 'M4';
    else {
      withAddress = (await checkAccess(ctx, reader.account, 'view', 'customer.address', r.payer_id)).allow;
      withDiet = (await checkAccess(ctx, reader.account, 'view', 'customer.allergies', r.payer_id)).allow;
      if (!withDiet) await refuse(m2, reader.account, r.subscription_id, 'meal_list_diet').catch(() => {});
    }
    const diets = withDiet ? await Promise.all([r.payer_id, ...members].map(async (id: string) => ({ accountId: id, ...(await dietOn(m2, id, day)) }))) : undefined;
    out.push({
      subscriptionId: r.subscription_id as string, customerId: r.payer_id as string, cookId: r.cook_id as string, state: r.state as string,
      address: withAddress ? { label: r.label as string, text: r.text as string, area: r.area as string | null } : undefined, diets,
    });
  }
  return out;
}

async function view(m2: M2Ctx, id: string) {
  const sub = await getSub(m2, id);
  const periods = (await db(m2).query(`select id, plan_name, cook_id, period_start::text, period_end::text, state from m2.plan_period where subscription_id=$1 order by period_start`, [id])).rows;
  const { cutoff, tz } = await cutoffRule(m2);
  const t = now(m2);
  const days = (await db(m2).query(`select day::text, state, cook_id, address_id from m2.meal_day where subscription_id=$1 and day>=$2 order by day limit 90`, [id, await today(m2.m3)])).rows;
  return {
    subscriptionId: sub.id, kind: sub.kind, state: sub.state, paymentProblem: sub.payment_problem, periods,
    upcoming: days.map((d) => {
      const c = cutoff && tz ? cutoffInstant(d.day, cutoff, tz) : null;
      return { day: d.day as string, state: d.state as string, cookId: d.cook_id as string, cutoff: c ? c.toISOString() : null, changeable: c ? t < c : null }; // M2-NFR-06
    }),
    cutoffSet: !!(cutoff && tz),
  };
}

/** GetSubscriptionView (M2-FR-12): the payer or a member only. */
export async function getSubscriptionView(m2: M2Ctx, viewer: string, subscriptionId: string) {
  const sub = await getSub(m2, subscriptionId);
  if (!(await isParty(m2, viewer, sub))) return refuse(m2, viewer, subscriptionId, 'view_subscription');
  return view(m2, subscriptionId);
}
export async function listMySubscriptions(m2: M2Ctx, viewer: string) {
  const ids = (await db(m2).query(
    `select s.id from m2.subscription s where s.payer_id=$1 or exists (select 1 from m2.member m where m.subscription_id=s.id and m.account_id=$1) order by s.created_at, s.id`, [viewer])).rows;
  return Promise.all(ids.map((r) => view(m2, r.id)));
}

/** M3 asks which customers with a restriction have this cook's meal on a day, so only they get the allergen notice (M3-FR-17). */
export const customerView = (m2: M2Ctx): CustomerView => ({
  async customersWithRestriction(cookId, day, terms) {
    const rows = (await db(m2).query(
      `select s.id, s.payer_id from m2.meal_day d join m2.subscription s on s.id=d.subscription_id where d.day=$1 and d.cook_id=$2 and d.state in ('scheduled','redirected')`, [day, cookId])).rows;
    const out = new Set<string>();
    for (const r of rows) {
      const members = (await db(m2).query(`select account_id from m2.member where subscription_id=$1`, [r.id])).rows.map((m) => m.account_id as string);
      for (const id of [r.payer_id as string, ...members]) {
        const d = await dietOn(m2, id, day);
        if ([...d.allergies, ...d.preferences].some((x) => terms.includes(x))) out.add(id);
      }
    }
    return [...out];
  },
});

/** A customer reports a delivered meal with up to the photo limit (M2-FR-25). M6 owns the case. */
export async function reportMeal(m2: M2Ctx, actor: string, subscriptionId: string, a: { day: string; text?: string; photoRefs?: string[]; key: string }) {
  const sub = await getSub(m2, subscriptionId);
  if (!(await isParty(m2, actor, sub))) return refuse(m2, actor, subscriptionId, 'report');
  const limit = await param<number>(m2.m3, 'm2.report_photo_limit');
  const photos = a.photoRefs ?? [];
  if (photos.length > limit) throw new Refused('too_many_photos');
  const md = (await db(m2).query(`select state from m2.meal_day where subscription_id=$1 and day=$2`, [sub.id, a.day])).rows[0];
  if (!md || !['scheduled', 'redirected'].includes(md.state) || a.day > (await today(m2.m3))) throw new Refused('meal_not_delivered');
  const t = now(m2);
  return db(m2).tx(async (q) => {
    const dup = (await q.query(`select id from m2.report where subscription_id=$1 and day=$2 and reporter=$3 and text is not distinct from $4 and photo_refs=$5::text[]`, [sub.id, a.day, actor, a.text ?? null, photos])).rows[0];
    if (dup) return { repeat: true, reportId: dup.id as string };
    const id = (await q.query(`insert into m2.report(subscription_id,day,reporter,text,photo_refs,at) values ($1,$2,$3,$4,$5,$6) returning id`, [sub.id, a.day, actor, a.text ?? null, photos, t])).rows[0].id as string;
    await emit(q, `report:${id}`, 'MealReported', { subscriptionId: sub.id, day: a.day, reportId: id }, t); // to M6
    return { repeat: false, reportId: id };
  });
}
export { getParameter };

/**
 * What M4 needs to place one meal: who, when, the subscribed cook, the area of the address that day and the diets of everyone eating it.
 * Read-only; M4 only. Never a phone number or the address text.
 */
export async function mealDayInfo(m2: M2Ctx, caller: Caller, by: { mealDayId: string } | { subscriptionId: string; day: string }) {
  if (caller.module !== 'M4' && caller.module !== 'M6' && caller.module !== 'M7') throw new Refused('caller_not_allowed');
  const r = (await db(m2).query(
    `select d.id, d.subscription_id, d.day::text as day, d.state, d.cook_id, s.payer_id, coalesce(a.area, da.area) as area
     from m2.meal_day d join m2.subscription s on s.id=d.subscription_id
     left join m2.address a on a.id=d.address_id left join m2.address da on da.id=s.default_address_id
     where ${'mealDayId' in by ? 'd.id=$1' : 'd.subscription_id=$1 and d.day=$2'}`, 'mealDayId' in by ? [by.mealDayId] : [by.subscriptionId, by.day])).rows[0];
  if (!r) return null;
  const members = (await db(m2).query(`select account_id from m2.member where subscription_id=$1`, [r.subscription_id])).rows.map((m) => m.account_id as string);
  const allergies = new Set<string>(), preferences = new Set<string>();
  for (const id of [r.payer_id as string, ...members]) {
    const d = await dietOn(m2, id, r.day);
    d.allergies.forEach((x) => allergies.add(x)); d.preferences.forEach((x) => preferences.add(x));
  }
  return {
    mealDayId: r.id as string, subscriptionId: r.subscription_id as string, day: r.day as string, state: r.state as string, cookId: r.cook_id as string,
    customerId: r.payer_id as string, area: (r.area as string | null) ?? null, needs: { allergies: [...allergies].sort(), preferences: [...preferences].sort() },
  };
}
export type MealInfo = NonNullable<Awaited<ReturnType<typeof mealDayInfo>>>;

/** Meals expected on a day (scheduled and redirected), for the capacity shortfall view (M4-FR-21). */
export async function expectedMeals(m2: M2Ctx, caller: Caller, day: string) {
  if (caller.module !== 'M4') throw new Refused('caller_not_allowed');
  return (await db(m2).query(`select count(*)::int as n from m2.meal_day d join m2.subscription s on s.id=d.subscription_id where d.day=$1 and d.state in ('scheduled','redirected') and s.state='active'`, [day])).rows[0].n as number;
}

/** Where and how to hand over one meal, for M5's delivery task (including a redirect). No phone number: the rider reaches her through the platform. M5 only. */
export async function deliveryInfo(m2: M2Ctx, caller: Caller, by: { mealDayId: string } | { subscriptionId: string; day: string }) {
  if (caller.module !== 'M5') throw new Refused('caller_not_allowed');
  const r = (await db(m2).query(
    `select d.id, d.subscription_id, d.day::text as day, d.state, s.payer_id, acc.display_name,
            coalesce(a.text, da.text) as text, coalesce(a.area, da.area) as area, coalesce(a.handover, da.handover) as handover
     from m2.meal_day d join m2.subscription s on s.id=d.subscription_id join m1.account acc on acc.id=s.payer_id
     left join m2.address a on a.id=d.address_id left join m2.address da on da.id=s.default_address_id
     where ${'mealDayId' in by ? 'd.id=$1' : 'd.subscription_id=$1 and d.day=$2'}`, 'mealDayId' in by ? [by.mealDayId] : [by.subscriptionId, by.day])).rows[0];
  if (!r) return null;
  return { mealDayId: r.id as string, subscriptionId: r.subscription_id as string, day: r.day as string, state: r.state as string, customerId: r.payer_id as string,
    customerName: (r.display_name as string | null) ?? null, addressText: (r.text as string | null) ?? null, area: (r.area as string | null) ?? null, handover: (r.handover as string | null) ?? null };
}

/** For M7: the plan period an advance pays for (plan, cook, dates, state), by subscription and optional period. Read-only; M7 only. */
export async function paymentBasis(m2: M2Ctx, caller: Caller, subscriptionId: string, periodId?: string) {
  if (caller.module !== 'M7') throw new Refused('caller_not_allowed');
  const r = (await db(m2).query(
    `select p.id, p.plan_name, p.cook_id, p.period_start::text as period_start, p.period_end::text as period_end, p.state, s.payer_id
     from m2.plan_period p join m2.subscription s on s.id=p.subscription_id
     where p.subscription_id=$1 and ($2::uuid is null or p.id=$2) order by (p.state='awaiting_advance') desc, p.period_start limit 1`, [subscriptionId, periodId ?? null])).rows[0];
  if (!r) return null;
  return { subscriptionId, periodId: r.id as string, planName: r.plan_name as string, cookId: r.cook_id as string, periodStart: r.period_start as string, periodEnd: r.period_end as string, state: r.state as string, customerId: r.payer_id as string };
}

/** For M7: what one meal day is worth in its plan period: the plan, the day's place among the period's meal days and the customer. Read-only; M7 only. */
export async function chargeBasis(m2: M2Ctx, caller: Caller, mealDayId: string) {
  if (caller.module !== 'M7') throw new Refused('caller_not_allowed');
  const r = (await db(m2).query(
    `select d.id, d.subscription_id, d.day::text as day, d.state, d.cook_id, d.period_id, p.plan_name, s.payer_id,
       (select count(*)::int from m2.meal_day x where x.period_id=d.period_id and x.day < d.day) as ordinal,
       (select count(*)::int from m2.meal_day x where x.period_id=d.period_id) as total
     from m2.meal_day d join m2.plan_period p on p.id=d.period_id join m2.subscription s on s.id=d.subscription_id where d.id=$1`, [mealDayId])).rows[0];
  if (!r) return null;
  return { mealDayId, subscriptionId: r.subscription_id as string, customerId: r.payer_id as string, day: r.day as string, state: r.state as string, cookId: r.cook_id as string,
    planName: r.plan_name as string, ordinal: r.ordinal as number, total: r.total as number };
}
