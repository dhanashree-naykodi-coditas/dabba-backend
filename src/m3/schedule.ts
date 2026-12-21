import { Refused } from '../m1/context.js';
import { getParameter } from '../m1/parameters.js';
import { emit } from '../platform/events.js';
import { addDays, cutoffInstant, weekdayIndex, wallToUtc } from '../platform/time.js';
import { authoriseCook, param, record, requireOps, timeZone, today, type M3Ctx } from './support.js';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;

/**
 * Capacity per weekday from a start day (M3-FR-03, M3-FR-20). The cook is refused after the change deadline of the start day;
 * operations may enter it for her (recorded). A cut below the meals already allocated goes to M4 and operations.
 * No capacity set means nothing is allocated (M3-BR-03): there is no default.
 */
export async function setCapacity(m3: M3Ctx, actor: string, cookId: string, a: { value: number; effectiveFrom: string; weekdays?: number[] }) {
  const { onBehalf } = await authoriseCook(m3, actor, cookId);
  if (!isInt(a.value) || !DAY.test(a.effectiveFrom)) throw new Refused('invalid_value');
  const weekdays = a.weekdays ?? [0, 1, 2, 3, 4, 5, 6];
  if (!weekdays.length || weekdays.some((w) => !Number.isInteger(w) || w < 0 || w > 6)) throw new Refused('invalid_value');
  const tz = await timeZone(m3);
  const now = m3.ctx.clock.now();
  if (a.effectiveFrom < (await today(m3))) throw new Refused('start_in_past');
  if (!onBehalf) {
    const deadline = await param<{ time: string; days_before: number }>(m3, 'm3.capacity_change_deadline');
    if (cutoffInstant(a.effectiveFrom, deadline, tz) <= now) throw new Refused('after_deadline');
  }
  const changed: number[] = [];
  await m3.ctx.db.tx(async (q) => {
    for (const w of weekdays) {
      const last = (await q.query(
        `select value from m3.capacity where cook_id=$1 and weekday=$2 and effective_from=$3 order by id desc limit 1`, [cookId, w, a.effectiveFrom])).rows[0];
      if (last && last.value === a.value) continue; // same request twice: nothing new
      const prior = (await q.query(
        `select value from m3.capacity where cook_id=$1 and weekday=$2 and effective_from<=$3 order by effective_from desc, id desc limit 1`, [cookId, w, a.effectiveFrom])).rows[0];
      await q.query(`insert into m3.capacity(cook_id,weekday,value,effective_from,set_by,on_behalf,set_at) values ($1,$2,$3,$4,$5,$6,$7)`,
        [cookId, w, a.value, a.effectiveFrom, actor, onBehalf, now]);
      await record(q, now, cookId, 'capacity', actor, onBehalf, prior ? { weekday: w, value: prior.value } : null, { weekday: w, value: a.value, effective_from: a.effectiveFrom });
      changed.push(w);
    }
  });
  // M3-FR-20: below what is already allocated on the start day
  if (changed.includes(weekdayIndex(a.effectiveFrom))) {
    const allocated = await m3.allocations.allocated(cookId, a.effectiveFrom);
    if (a.value < allocated) {
      const key = `capacity-reduced:${cookId}:${a.effectiveFrom}:${a.value}`;
      await emit(m3.ctx.db, key, 'CapacityReduced', { cookId, day: a.effectiveFrom, capacity: a.value, allocated }, now); // to M4 (M4-FR-15)
      await emit(m3.ctx.db, `${key}:alert`, 'CapacityReducedAlert', { cookId, day: a.effectiveFrom }, now); // to M6
    }
  }
  return { changedWeekdays: changed };
}

/** A cook sets her own price from a start day. No limit on the amount (D-017). Earlier prices stay readable. */
export async function setPrice(m3: M3Ctx, actor: string, cookId: string, a: { minor: number; currency: string; effectiveFrom: string }) {
  const { onBehalf } = await authoriseCook(m3, actor, cookId);
  if (!isInt(a.minor) || !/^[A-Z]{3}$/.test(a.currency) || !DAY.test(a.effectiveFrom)) throw new Refused('invalid_value');
  const cur = await getParameter(m3.ctx, 'platform.currency');
  if (cur.set && cur.value !== a.currency) throw new Refused('wrong_currency');
  // The price in force on the day of a meal applies to it (M3-BR-02), so a start day in the past is refused.
  // "Not earlier than the next plan period" (M3-FR-22) needs the plan period from M2 and is not final (X-1): not enforced yet.
  if (a.effectiveFrom < (await today(m3))) throw new Refused('start_in_past');
  const now = m3.ctx.clock.now();
  await m3.ctx.db.tx(async (q) => {
    const last = (await q.query(`select amount_minor, currency from m3.price where cook_id=$1 and effective_from=$2 order by id desc limit 1`, [cookId, a.effectiveFrom])).rows[0];
    if (last && Number(last.amount_minor) === a.minor && last.currency === a.currency) return;
    const prior = (await q.query(`select amount_minor, currency from m3.price where cook_id=$1 and effective_from<=$2 order by effective_from desc, id desc limit 1`, [cookId, a.effectiveFrom])).rows[0];
    await q.query(`insert into m3.price(cook_id,amount_minor,currency,effective_from,set_by,on_behalf,set_at) values ($1,$2,$3,$4,$5,$6,$7)`,
      [cookId, a.minor, a.currency, a.effectiveFrom, actor, onBehalf, now]);
    await record(q, now, cookId, 'price', actor, onBehalf, prior ? { minor: Number(prior.amount_minor), currency: prior.currency } : null, { minor: a.minor, currency: a.currency, effective_from: a.effectiveFrom });
  });
}

/**
 * "I cannot cook" for a day or a period (M3-FR-05, M3-FR-21). Never refused for short notice (a sick cook must be able to report);
 * a short notice is flagged and operations is alerted. The notice is only measured when the time zone and the notice period are set.
 */
export async function markUnavailable(m3: M3Ctx, actor: string, cookId: string, a: { from: string; to: string; reason?: string }) {
  const { onBehalf } = await authoriseCook(m3, actor, cookId);
  if (!DAY.test(a.from) || !DAY.test(a.to) || a.to < a.from) throw new Refused('invalid_value');
  const now = m3.ctx.clock.now();
  const [tz, hours] = await Promise.all([getParameter(m3.ctx, 'platform.time_zone'), getParameter(m3.ctx, 'm3.unavailable_notice_hours')]);
  let notice: number | null = null;
  if (tz.set) notice = Math.floor((wallToUtc(a.from, '00:00', tz.value as string).getTime() - now.getTime()) / 60000);
  const short = notice !== null && hours.set && notice < (hours.value as number) * 60;
  return m3.ctx.db.tx(async (q) => {
    const ins = await q.query(
      `insert into m3.availability(cook_id,from_day,to_day,reason,reported_by,on_behalf,notice_minutes,short_notice,reported_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict (cook_id,from_day,to_day) do nothing returning id`,
      [cookId, a.from, a.to, a.reason ?? null, actor, onBehalf, notice, short, now]);
    if (!ins.rows[0]) return { repeat: true }; // same report twice: one record, one notice
    const id = ins.rows[0].id;
    await record(q, now, cookId, 'unavailable', actor, onBehalf, undefined, { from: a.from, to: a.to, short_notice: short });
    await emit(q, `availability:${id}`, 'CookAvailabilityChanged', { cookId, from: a.from, to: a.to }, now); // to M4 (replace) and M8 (notify)
    if (short) await emit(q, `short-notice:${id}`, 'ShortNoticeUnavailability', { cookId, from: a.from, to: a.to }, now); // to M6
    return { repeat: false, shortNotice: short };
  });
}

/** Operations list: cooks with short-notice reports, most first. The reason text is for operations only. */
export async function listShortNoticeCases(m3: M3Ctx, actor: string) {
  await requireOps(m3, actor, 'view', 'cook_review');
  return (await m3.ctx.db.query(
    `select cook_id, count(*)::int as cases, max(reported_at) as last_reported from m3.availability where short_notice group by cook_id order by cases desc, cook_id`)).rows;
}

export { addDays };
