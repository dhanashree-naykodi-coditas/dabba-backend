import { checkAccess } from '../m1/access.js';
import { Refused, type Caller } from '../m1/context.js';
import { getParameter } from '../m1/parameters.js';
import { emit } from '../platform/events.js';
import { addDays, cutoffInstant } from '../platform/time.js';
import { getCook } from '../m3/support.js';
import { requestNotice } from '../m8/notices.js';
import { canAct, cannotProcess, cutoffRule, db, getSub, now, refuse, today, type M2Ctx } from './support.js';

export interface Entry { key: string; message?: { at: Date; ref: string } }
type DayState = 'scheduled' | 'skipped' | 'paused' | 'redirected' | 'skipped_by_exception';
type MealDay = { id: string; day: string; state: DayState; cook_id: string };
type Verdict = { outcome: 'accepted'; state: DayState; addressId: string | null } | { outcome: 'no_change' | 'refused_conflict' };
interface Spec {
  kind: string; days: string[]; entry: Entry; rule: (md: MealDay) => Verdict;
  addressId?: string; outsideArea?: (cookId: string) => Promise<boolean>; after?: (q: any, accepted: string[], requestId: string) => Promise<void>;
}
export interface RequestResult { repeat: boolean; requestId: string; outcome: string; days: { day: string; outcome: string }[]; }

/** Who is asking: the payer or a named member, or an operations user entering what a customer said by phone (M2-FR-22, M2-FR-24). */
async function authorise(m2: M2Ctx, actor: string, subId: string, entry: Entry) {
  const sub = await getSub(m2, subId);
  const t = now(m2);
  if (await canAct(m2, actor, sub)) {
    if (entry.message) throw new Refused('message_only_for_operations');
    return { sub, onBehalf: false, at: t };
  }
  if ((await checkAccess(m2.m3.ctx, actor, 'enter', 'customer.request')).allow) {
    if (!entry.message) throw new Refused('message_required'); // the customer's own message time counts, and the message is recorded
    if (entry.message.at.getTime() > t.getTime()) throw new Refused('message_in_future');
    return { sub, onBehalf: true, at: entry.message.at };
  }
  return refuse(m2, actor, subId, `request:${subId}`);
}

const summary = (days: { outcome: string }[]) => {
  const acc = days.filter((d) => d.outcome === 'accepted').length;
  if (acc === days.length) return 'accepted';
  if (acc > 0) return 'partial';
  const kinds = new Set(days.map((d) => d.outcome));
  return kinds.size === 1 ? days[0].outcome : 'refused';
};

const stored = (r: any): RequestResult => ({ repeat: true, requestId: r.id, outcome: r.outcome, days: r.days });

/**
 * The one decision path for skip, pause, redirect and pause changes (M2-FR-03 to 08, M2-BR-01 to 04).
 * Each day is judged on its own cutoff; the time the platform received the request counts, never the device's. At the cutoff or later: not accepted.
 */
async function process(m2: M2Ctx, actor: string, subId: string, s: Spec): Promise<RequestResult> {
  const { sub, onBehalf, at } = await authorise(m2, actor, subId, s.entry);
  if (sub.state !== 'active') throw new Refused('not_active');
  const prior = (await db(m2).query(`select id, outcome, days from m2.request where subscription_id=$1 and request_key=$2`, [sub.id, s.entry.key])).rows[0];
  if (prior) return stored(prior); // same request twice: one outcome, nothing new (M2-EC-02)
  const { cutoff, tz } = await cutoffRule(m2);
  if (!cutoff || !tz) return cannotProcess(m2, !cutoff ? 'm2.cutoff' : 'platform.time_zone');
  const received = now(m2);
  const days = [...new Set(s.days)].sort();
  const mdRows = (await db(m2).query(`select id, day::text, state, cook_id from m2.meal_day where subscription_id=$1 and day = any($2::date[])`, [sub.id, days])).rows as MealDay[];
  const byDay = new Map(mdRows.map((r) => [r.day, r]));
  const results: { day: string; outcome: string; cutoff?: string; state?: DayState; addressId?: string | null; md?: MealDay }[] = [];
  for (const day of days) {
    const md = byDay.get(day);
    if (!md) { results.push({ day, outcome: 'refused_no_meal_day' }); continue; }
    const c = cutoffInstant(day, cutoff, tz);
    if (at.getTime() >= c.getTime()) { results.push({ day, outcome: 'not_accepted_cutoff', cutoff: c.toISOString() }); continue; }
    const v = s.rule(md);
    results.push(v.outcome === 'accepted' ? { day, outcome: 'accepted', cutoff: c.toISOString(), state: v.state, addressId: v.addressId, md } : { day, outcome: v.outcome, cutoff: c.toISOString() });
  }
  const accepted = results.filter((r) => r.outcome === 'accepted');
  const outcome = summary(results);
  const shown = results.map((r) => ({ day: r.day, outcome: r.outcome, ...(r.cutoff ? { cutoff: r.cutoff } : {}) }));
  const outside = new Set<string>();
  if (s.outsideArea) for (const r of accepted) if (await s.outsideArea(r.md!.cook_id)) outside.add(r.md!.cook_id);

  const res = await db(m2).tx(async (q) => {
    const ins = (await q.query(
      `insert into m2.request(subscription_id,kind,request_key,received_at,message_at,message_ref,days,outcome,entered_by,on_behalf) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       on conflict (subscription_id, request_key) do nothing returning id`,
      [sub.id, s.kind, s.entry.key, received, s.entry.message?.at ?? null, s.entry.message?.ref ?? null, JSON.stringify(shown), outcome, actor, onBehalf])).rows[0];
    if (!ins) return null; // lost a race with the same request: the other one decided
    for (const r of accepted) {
      await q.query(`update m2.meal_day set state=$2, address_id=$3, last_request_id=$4, updated_at=$5 where id=$1`, [r.md!.id, r.state, r.addressId ?? null, ins.id, received]);
      await emit(q, `mealday:${ins.id}:${r.day}`, 'MealDayChanged', { subscriptionId: sub.id, day: r.day, state: r.state, previous: r.md!.state, requestId: ins.id, cookId: r.md!.cook_id }, received); // to M7, M4, M8
    }
    for (const cookId of outside) await emit(q, `redirect-area:${ins.id}:${cookId}`, 'RedirectOutsideArea', { subscriptionId: sub.id, requestId: ins.id, cookId }, received); // to M4 and operations
    if (s.after) await s.after(q, accepted.map((r) => r.day), ins.id);
    return ins.id as string;
  });
  if (!res) { const r = (await db(m2).query(`select id, outcome, days from m2.request where subscription_id=$1 and request_key=$2`, [sub.id, s.entry.key])).rows[0]; return stored(r); }
  try {
    await requestNotice(m2.m8, { module: 'M2' }, { type: 'request_outcome', audience: { account: sub.payer_id }, actionKey: `req:${res}`,
      data: { kind: s.kind, outcome, days: shown.map((d) => `${d.day}: ${d.outcome}`).join(', ') } });
  } catch { /* a notice that cannot be queued never undoes the decision; M8 alerts operations itself */ }
  return { repeat: false, requestId: res, outcome, days: shown };
}

const rangeDays = (from: string, to: string) => { const out: string[] = []; for (let d = from; d <= to; d = addDays(d, 1)) out.push(d); return out; };

export const submitSkip = (m2: M2Ctx, actor: string, subId: string, a: { days: string[] } & Entry) =>
  process(m2, actor, subId, { kind: 'skip', days: a.days, entry: a, rule: (md) =>
    md.state === 'scheduled' || md.state === 'redirected' ? { outcome: 'accepted', state: 'skipped', addressId: null } : { outcome: 'no_change' } });

async function maxPause(m2: M2Ctx) {
  const p = await getParameter(m2.m3.ctx, 'm2.max_pause_days');
  if (!p.set) throw new Refused('parameter_not_set');
  return p.value as number;
}

/** A pause is a start day and an end day (M2-FR-04); longer than the limit is refused (M2-FR-19). */
export async function submitPause(m2: M2Ctx, actor: string, subId: string, a: { from: string; to: string } & Entry) {
  if (a.to < a.from) throw new Refused('invalid_value');
  const days = rangeDays(a.from, a.to);
  if (days.length > (await maxPause(m2))) throw new Refused('pause_too_long');
  return process(m2, actor, subId, { kind: 'pause', days, entry: a,
    rule: (md) => md.state === 'scheduled' || md.state === 'redirected' ? { outcome: 'accepted', state: 'paused', addressId: null } : { outcome: 'no_change' },
    after: async (q, accepted, id) => { if (accepted.length) await q.query(`insert into m2.pause(subscription_id,from_day,to_day,created_at) values ($1,$2,$3,$4)`, [subId, a.from, a.to, now(m2)]); void id; } });
}

/** End a pause early or extend it, each day before its own cutoff; the balance follows through MealDayChanged (M2-FR-19). */
export async function changePause(m2: M2Ctx, actor: string, subId: string, pauseId: string, a: { newTo: string } & Entry) {
  const pause = (await db(m2).query(`select id, from_day::text, to_day::text from m2.pause where id=$1 and subscription_id=$2`, [pauseId, subId])).rows[0];
  if (!pause) throw new Refused('no_such_pause');
  if (a.newTo < addDays(pause.from_day, -1)) throw new Refused('invalid_value'); // the day before the start cancels the whole pause
  if (rangeDays(pause.from_day, a.newTo).length > (await maxPause(m2))) throw new Refused('pause_too_long');
  const extend = a.newTo > pause.to_day;
  const days = extend ? rangeDays(addDays(pause.to_day, 1), a.newTo) : rangeDays(addDays(a.newTo, 1), pause.to_day);
  return process(m2, actor, subId, { kind: extend ? 'pause_extend' : 'pause_end', days, entry: a,
    rule: (md) => extend
      ? (md.state === 'scheduled' || md.state === 'redirected' ? { outcome: 'accepted', state: 'paused', addressId: null } : { outcome: 'no_change' })
      : (md.state === 'paused' ? { outcome: 'accepted', state: 'scheduled', addressId: null } : { outcome: 'no_change' }),
    after: async (q, accepted) => { if (accepted.length) await q.query(`update m2.pause set to_day=$2 where id=$1`, [pauseId, a.newTo]); } });
}

/** Redirect one day or a range to another of the customer's addresses (M2-FR-05, M2-FR-20). Outside the cook's areas: accepted, operations alerted. */
export async function submitRedirect(m2: M2Ctx, actor: string, subId: string, a: { days: string[]; addressId: string } & Entry) {
  const sub = await getSub(m2, subId);
  const addr = (await db(m2).query(`select id, area from m2.address where id=$1 and customer_id=$2`, [a.addressId, sub.payer_id])).rows[0];
  if (!addr) return refuse(m2, actor, a.addressId, 'redirect_address');
  return process(m2, actor, subId, { kind: 'redirect', days: a.days, entry: a, addressId: a.addressId,
    rule: (md) => md.state === 'scheduled' || md.state === 'redirected' ? { outcome: 'accepted', state: 'redirected', addressId: a.addressId } : { outcome: 'refused_conflict' },
    outsideArea: async (cookId) => !addr.area || !(await getCook(m2.m3, cookId)).delivery_areas.includes(addr.area) });
}

/**
 * M6 tells M2 that operations approved an exception after the cutoff (M2-FR-07). The day becomes "skipped by exception", leaves the meal list,
 * M7 is told once (not charged) and the customer is told. Only M6; repeated with the same approval reference changes nothing.
 */
export async function applyApprovedException(m2: M2Ctx, caller: Caller, subId: string, day: string, approvalRef: string) {
  if (caller.module !== 'M6') throw new Refused('caller_not_allowed');
  const sub = await getSub(m2, subId);
  const key = `exception:${approvalRef}`;
  if ((await db(m2).query(`select 1 from m2.exception_log where approval_ref=$1`, [approvalRef])).rows.length) return { repeat: true, changed: false };
  const md = (await db(m2).query(`select id, state, cook_id from m2.meal_day where subscription_id=$1 and day=$2`, [sub.id, day])).rows[0];
  if (!md) throw new Refused('no_meal_day');
  if (day < (await today(m2.m3))) throw new Refused('day_already_delivered'); // not defined for delivered meals: refused, not guessed
  if (md.state !== 'scheduled' && md.state !== 'redirected') return { repeat: false, changed: false, state: md.state as string }; // already not charged
  const t = now(m2);
  const id = await db(m2).tx(async (q) => {
    const ins = (await q.query(`insert into m2.exception_log(approval_ref,subscription_id,day,request_id,at) values ($1,$2,$3,gen_random_uuid(),$4) on conflict do nothing returning request_id`, [approvalRef, sub.id, day, t])).rows[0];
    if (!ins) return null;
    const rid = ins.request_id as string;
    await q.query(`insert into m2.request(id,subscription_id,kind,request_key,received_at,days,outcome,entered_by,on_behalf) values ($1,$2,'exception',$3,$4,$5,'accepted_by_exception',null,false)`,
      [rid, sub.id, key, t, JSON.stringify([{ day, outcome: 'accepted_by_exception' }])]);
    await q.query(`update m2.meal_day set state='skipped_by_exception', address_id=null, last_request_id=$2, updated_at=$3 where id=$1`, [md.id, rid, t]);
    await emit(q, `mealday:${rid}:${day}`, 'MealDayChanged', { subscriptionId: sub.id, day, state: 'skipped_by_exception', previous: md.state, requestId: rid, cookId: md.cook_id }, t);
    return rid;
  });
  if (!id) return { repeat: true, changed: false };
  try { await requestNotice(m2.m8, { module: 'M2' }, { type: 'exception_outcome', audience: { account: sub.payer_id }, actionKey: `exception:${approvalRef}`, data: { day } }); } catch { /* see process() */ }
  return { repeat: false, changed: true };
}
