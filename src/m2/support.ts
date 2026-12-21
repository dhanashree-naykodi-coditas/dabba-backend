import { checkAccess } from '../m1/access.js';
import { accessRecord } from '../m1/audit.js';
import { Refused } from '../m1/context.js';
import { getParameter } from '../m1/parameters.js';
import { addDays, cutoffInstant, weekdayIndex, WEEKDAY_NAMES } from '../platform/time.js';
import { param, timeZone, today, type M3Ctx } from '../m3/support.js';
import type { M8Ctx } from '../m8/context.js';
import { listActiveCooks, cooksDeclaring } from '../m3/views.js';

/** What M2 needs from M4 (suggestions and room). M4 replaces the local stand-in later. */
export interface M4Port {
  suggest(a: { customerId: string; needed: string[]; area: string | null; day: string }): Promise<string[]>;
  reserveRoom(a: { cookId: string; days: string[]; key: string }): Promise<{ ok: true } | { ok: false; day: string }>;
  releaseRoom(key: string): Promise<void>;
  /** The advance is paid: the hold becomes the allocation of each meal day (and an existing allocation moves to the cook named here). */
  confirmRoom(a: { key: string; mealDays: { mealDayId: string; subscriptionId: string; day: string; cookId: string }[] }): Promise<void>;
}

/** Local stand-in: suggests active cooks that declare the needed diets and serve the area; always has room. */
export class LocalM4 implements M4Port {
  constructor(private m3: M3Ctx) {}
  async suggest(a: { needed: string[]; area: string | null }) {
    const active = await listActiveCooks(this.m3, { module: 'M2' });
    const declaring = a.needed.length ? new Set(await cooksDeclaring(this.m3, { module: 'M2' }, a.needed)) : null;
    return active.filter((c) => (!declaring || declaring.has(c.cookId)) && (!a.area || c.deliveryAreas.includes(a.area))).map((c) => c.cookId);
  }
  async reserveRoom() { return { ok: true as const }; }
  async releaseRoom() {}
  async confirmRoom(_a: Parameters<M4Port['confirmRoom']>[0]) {}
}

export interface M2Ctx { m3: M3Ctx; m8: M8Ctx; m4: M4Port }
export const mealDaysOf = async (m2: M2Ctx, where: string, params: unknown[]) =>
  (await m2.m3.ctx.db.query(`select id, subscription_id, day::text, cook_id from m2.meal_day where ${where} order by day`, params)).rows
    .map((r) => ({ mealDayId: r.id as string, subscriptionId: r.subscription_id as string, day: r.day as string, cookId: r.cook_id as string }));
export const db = (m2: M2Ctx) => m2.m3.ctx.db;
export const now = (m2: M2Ctx) => m2.m3.ctx.clock.now();
export { param, timeZone, today };

export async function getSub(m2: M2Ctx, id: string) {
  const s = (await db(m2).query(`select * from m2.subscription where id=$1`, [id])).rows[0];
  if (!s) throw new Refused('no_such_subscription');
  return s as { id: string; payer_id: string; kind: 'paid' | 'trial'; default_address_id: string | null; state: string; payment_problem: boolean };
}
export async function isPayer(m2: M2Ctx, actor: string, sub: { payer_id: string }) { return sub.payer_id === actor; }
/** The payer, or a member she named (M2-FR-22). */
export async function canAct(m2: M2Ctx, actor: string, sub: { id: string; payer_id: string }) {
  if (sub.payer_id === actor) return true;
  return (await db(m2).query(`select 1 from m2.member where subscription_id=$1 and account_id=$2 and may_act`, [sub.id, actor])).rows.length > 0;
}
export async function isParty(m2: M2Ctx, actor: string, sub: { id: string; payer_id: string }) {
  if (sub.payer_id === actor) return true;
  return (await db(m2).query(`select 1 from m2.member where subscription_id=$1 and account_id=$2`, [sub.id, actor])).rows.length > 0;
}
export async function refuse(m2: M2Ctx, actor: string, ref: string | null, what: string): Promise<never> {
  await accessRecord(db(m2), now(m2), 'refused_access', actor, ref, `m2:${what}`);
  throw new Refused('not_authorised');
}
export async function requireCustomer(m2: M2Ctx, actor: string) {
  if (!(await checkAccess(m2.m3.ctx, actor, 'open', 'interface:customer')).allow) await refuse(m2, actor, null, 'interface:customer');
}

export async function cutoffRule(m2: M2Ctx) {
  const [c, tz] = await Promise.all([getParameter(m2.m3.ctx, 'm2.cutoff'), getParameter(m2.m3.ctx, 'platform.time_zone')]);
  return { cutoff: c.set ? (c.value as { time: string; days_before: number }) : null, tz: tz.set ? (tz.value as string) : null };
}
/** "Cannot process now": nothing is decided, no default is used, operations is told (M2-EC-08). */
export async function cannotProcess(m2: M2Ctx, name: string): Promise<never> {
  const t = now(m2);
  await db(m2).query(`insert into platform.outbox(key,type,payload,created_at) values ($1,'ParameterNotSetAlert',$2,$3) on conflict (key) do nothing`,
    [`m2-unset:${name}:${t.toISOString().slice(0, 13)}`, JSON.stringify({ parameter: name, module: 'M2' }), t]);
  throw new Refused('cannot_process_now');
}

export const dayName = (day: string) => WEEKDAY_NAMES[weekdayIndex(day)];
export async function workingDays(m2: M2Ctx) { return param<string[]>(m2.m3, 'platform.working_days'); }

/** The first working day, not before `from`, whose cutoff has not passed (M2-FR-26). */
export async function firstOpenDay(m2: M2Ctx, from: string) {
  const { cutoff, tz } = await cutoffRule(m2);
  if (!cutoff || !tz) return cannotProcess(m2, !cutoff ? 'm2.cutoff' : 'platform.time_zone');
  const wd = await workingDays(m2);
  const t = now(m2);
  let d = from;
  for (let i = 0; i < 90; i++, d = addDays(d, 1)) {
    if (wd.includes(dayName(d)) && cutoffInstant(d, cutoff, tz) > t) return d;
  }
  throw new Refused('no_open_day');
}
export async function daysIn(m2: M2Ctx, from: string, to: string) {
  const wd = await workingDays(m2);
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) if (wd.includes(dayName(d))) out.push(d);
  return out;
}
