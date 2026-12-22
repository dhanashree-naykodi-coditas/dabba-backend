import { Refused } from '../m1/context.js';
import { chargeBasis, mealDayInfo } from '../m2/views.js';
import { getCookDayView } from '../m3/views.js';
import { getAllocation } from '../m4/views.js';
import { getDeliveryRecord } from '../m5/views.js';
import { balanceOf, db, financeAlert, M7, mealPrice, now, planPrice, post, record, reverse, tell, type M7Ctx } from './core.js';

/** The meal's money row: created the first time any event or instruction mentions the meal day. */
export async function ensureMeal(m7: M7Ctx, mealDayId: string) {
  const have = (await db(m7).query(`select *, day::text as day from m7.meal where meal_day_id=$1`, [mealDayId])).rows[0];
  if (have) return have;
  const b = await chargeBasis(m7.m2, M7, mealDayId);
  if (!b) throw new Refused('no_such_meal_day');
  const price = mealPrice(await planPrice(m7, b.planName), b.ordinal, b.total);
  const at = now(m7);
  await db(m7).query(`insert into m7.meal(meal_day_id,subscription_id,customer_id,day,charge_amount,state,updated_at) values ($1,$2,$3,$4,$5,'pending',$6) on conflict do nothing`,
    [mealDayId, b.subscriptionId, b.customerId, b.day, price, at]);
  return (await db(m7).query(`select *, day::text as day from m7.meal where meal_day_id=$1`, [mealDayId])).rows[0];
}
const setState = async (m7: M7Ctx, mealDayId: string, state: string, remedy?: string) =>
  db(m7).query(`update m7.meal set state=$2, remedy=coalesce($3, remedy), updated_at=$4 where meal_day_id=$1`, [mealDayId, state, remedy ?? null, now(m7)]);

/** The customer is charged for a meal received, once per meal day however many times the event comes or whichever meal (original or replacement) arrives first (M7-FR-03, M7-BR-05). */
export async function chargeMeal(m7: M7Ctx, mealDayId: string) {
  const m = await ensureMeal(m7, mealDayId);
  if (m.state !== 'pending') return { charged: false, state: m.state as string };
  await post(m7, { postKey: `charge:${mealDayId}`, kind: 'charge', accountType: 'customer', accountId: m.customer_id, amount: -Number(m.charge_amount), mealDayId, source: 'meal_received', createdBy: 'M7:meals', belongsTo: m.day.slice(0, 7) });
  await setState(m7, mealDayId, 'charged');
  if ((await balanceOf(m7, 'customer', m.customer_id)) < 0) { // delivered meals are charged anyway; finance is told (M7-EC-01)
    await financeAlert(m7, 'negative_balance', m.customer_id, `negative:${m.customer_id}:${m.day}`);
  }
  return { charged: true, state: 'charged' };
}

/** The meal draws nothing and the customer keeps its value in her balance: if it was charged the charge is reversed, if not it never will be (M7-FR-05). */
export async function notCharge(m7: M7Ctx, mealDayId: string, remedy: string) {
  const m = await ensureMeal(m7, mealDayId);
  if (m.state === 'not_charged') return { changed: false };
  if (m.state === 'charged') {
    const c = (await db(m7).query(`select id from m7.entry where post_key=$1`, [`charge:${mealDayId}`])).rows[0];
    await reverse(m7, Number(c.id), `not_charged:${remedy}`, 'M7:meals');
  }
  await setState(m7, mealDayId, 'not_charged', remedy);
  return { changed: true };
}

/**
 * The cook earns for a meal she cooked and handed over, at her price in force on the meal day, whether or not the customer received it (M7-FR-08).
 * A replacement's cook earns for hers. The platform's share is the difference and is never typed in (M7-FR-26). If her price is not set, the earning waits.
 */
export async function earnForMeal(m7: M7Ctx, mealDayId: string, purpose: string) {
  const m = await ensureMeal(m7, mealDayId);
  const have = (await db(m7).query(`select 1 from m7.earning where meal_day_id=$1 and purpose=$2`, [mealDayId, purpose])).rows.length > 0;
  if (have) return { earned: false };
  const alloc = (await getAllocation(m7.m4, M7, m.day)).find((a) => a.mealDayId === mealDayId && a.purpose === purpose);
  if (!alloc?.cookId) throw new Refused('no_cook_for_meal');
  const cookId = alloc.cookId as string;
  const view = await getCookDayView(m7.m3, M7, cookId, m.day);
  if (!view.price.set) { await financeAlert(m7, 'cook_price_not_set', cookId, `cook-price:${cookId}:${m.day}`); throw new Refused('cook_price_not_set'); }
  const amount = view.price.minor;
  const e = await post(m7, { postKey: `earn:${mealDayId}:${purpose}`, kind: 'earning', accountType: 'cook', accountId: cookId, amount, mealDayId, purpose, source: 'meal_handed_over', createdBy: 'M7:meals', belongsTo: m.day.slice(0, 7) });
  await db(m7).query(`insert into m7.earning(meal_day_id,purpose,cook_id,day,amount,entry_id) values ($1,$2,$3,$4,$5,$6) on conflict do nothing`, [mealDayId, purpose, cookId, m.day, amount, e.id]);
  if (amount > Number(m.charge_amount)) { // the cook's price is above the plan's share of the day: the platform bears the difference, shown, and finance is told once a day (M7-FR-28)
    await financeAlert(m7, 'negative_platform_share', m.day, `neg-share:${m.day}`, { alsoOperations: true });
  }
  return { earned: true, amount };
}

/** Amounts of a meal day: charge, earning, and the platform's share as their difference (AC-M7-25). */
export async function mealAmounts(m7: M7Ctx, mealDayId: string) {
  const m = await ensureMeal(m7, mealDayId);
  const e = (await db(m7).query(`select coalesce(sum(amount),0)::bigint as a from m7.earning where meal_day_id=$1 and purpose='regular'`, [mealDayId])).rows[0];
  const charge = Number(m.charge_amount), earning = Number(e.a);
  return { mealDayId, state: m.state as string, charge, earning, platformShare: charge - earning };
}

const TYPES = ['MealDelivered', 'DeliveryFailed', 'MealDayChanged', 'MealUnfulfilled'];

async function onEvent(m7: M7Ctx, type: string, p: any) {
  if (type === 'MealDelivered') {
    const rec = (await getDeliveryRecord(m7.m5, M7, { mealDayId: p.mealDayId })).find((t) => t.taskId === p.taskId);
    if (!rec) throw new Refused('no_delivery_record');
    await chargeMeal(m7, p.mealDayId);
    await earnForMeal(m7, p.mealDayId, rec.purpose);
  } else if (type === 'DeliveryFailed') {
    const rec = (await getDeliveryRecord(m7.m5, M7, { mealDayId: p.mealDayId })).find((t) => t.taskId === p.taskId) as any;
    if (rec?.pickedUp) await earnForMeal(m7, p.mealDayId, rec.purpose); // she cooked it and handed it over; the cost of the failure follows the decision (M7-FR-08)
  } else if (type === 'MealDayChanged') {
    // The meal is not drawn if it was skipped, paused or skipped by exception before its cutoff; a redirect keeps it charged (M7-FR-04).
    const meal = await mealDayInfo(m7.m2, M7, { subscriptionId: p.subscriptionId, day: p.day });
    if (!meal) return;
    const m = await ensureMeal(m7, meal.mealDayId);
    if (['skipped', 'paused', 'skipped_by_exception'].includes(p.state)) { if (m.state === 'pending') await setState(m7, meal.mealDayId, 'skipped'); }
    else if (p.state === 'scheduled' && m.state === 'skipped') await setState(m7, meal.mealDayId, 'pending');
  } else if (type === 'MealUnfulfilled') {
    if (p.purpose && p.purpose !== 'regular') return;
    await notCharge(m7, p.mealDayId, 'unfulfilled');
  }
}

/** Handle the events from M2, M4 and M5, each once. A handler that cannot finish (a price is not set, M2 cannot answer) leaves its event waiting (M7-NFR-03). */
export async function consume(m7: M7Ctx) {
  const rows = (await db(m7).query(
    `select o.key, o.type, o.payload from platform.outbox o
     where o.type = any($1) and not exists (select 1 from platform.handled_event h where h.receiver='M7' and h.key=o.key) order by o.created_at, o.key`, [TYPES])).rows;
  let handled = 0, waiting = 0;
  for (const r of rows) {
    try {
      await onEvent(m7, r.type, r.payload);
      await db(m7).query(`insert into platform.handled_event(receiver,key,handled_at) values ('M7',$1,$2) on conflict do nothing`, [r.key, now(m7)]);
      handled++;
    } catch { waiting++; }
  }
  return { handled, waiting };
}
void record; void tell;
