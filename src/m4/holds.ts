import { Refused, type Caller } from '../m1/context.js';
import { getCookDayView } from '../m3/views.js';
import { allocateMeal } from './allocate.js';
import { M4, db, lockDays, need, now, type M4Ctx } from './core.js';
import type { M4Port } from '../m2/support.js';
import { listActiveCooks } from '../m3/views.js';
import { check } from './core.js';

/**
 * ReserveCookRoom (M4-FR-04, M4-FR-22): hold a place for every day of the plan. The place counts against her capacity while held.
 * One day without room refuses the whole request and names the day. The same key twice changes nothing.
 */
export async function reserveRoom(m4: M4Ctx, a: { cookId: string; days: string[]; key: string }) {
  const minutes = await need<number>(m4, 'm4.room_hold_minutes'); // no default for how long a hold lasts (OQ-067)
  const at = now(m4);
  const existing = (await db(m4).query(`select state from m4.hold where key=$1`, [a.key])).rows[0];
  if (existing && existing.state !== 'released') return { ok: true as const };
  const days = [...a.days].sort();
  const caps = new Map<string, number | null>();
  for (const d of days) {
    const v = await getCookDayView(m4.m3, M4, a.cookId, d);
    caps.set(d, !v.available || !v.capacity.set ? null : v.capacity.value);
  }
  return db(m4).tx(async (q) => {
    const load = await lockDays(q, days.map((d) => ({ cookId: a.cookId, day: d })));
    for (const d of days) {
      const cap = caps.get(d)!; const l = load.get(`${a.cookId}|${d}`)!;
      if (cap === null || l.allocated + l.held >= cap) return { ok: false as const, day: d };
    }
    await q.query(`insert into m4.hold(key,state,expires_at,created_at) values ($1,'held',$2,$3) on conflict (key) do update set state='held', expires_at=$2`, [a.key, new Date(at.getTime() + minutes * 60000), at]);
    await q.query(`delete from m4.hold_day where key=$1`, [a.key]);
    for (const d of days) {
      await q.query(`insert into m4.hold_day(key,cook_id,day,state) values ($1,$2,$3,'held')`, [a.key, a.cookId, d]);
      await q.query(`update m4.cook_day set held=held+1 where cook_id=$1 and day=$2`, [a.cookId, d]);
    }
    return { ok: true as const };
  });
}

/** Give back every place still held under this key. Idempotent. */
export async function releaseRoom(m4: M4Ctx, key: string) {
  await db(m4).tx(async (q) => {
    const rows = (await q.query(`select cook_id, day::text as day from m4.hold_day where key=$1 and state='held' order by cook_id, day for update`, [key])).rows;
    await lockDays(q, rows.map((r) => ({ cookId: r.cook_id, day: r.day })));
    for (const r of rows) await q.query(`update m4.cook_day set held=held-1 where cook_id=$1 and day=$2`, [r.cook_id, r.day]);
    await q.query(`update m4.hold_day set state='released' where key=$1 and state='held'`, [key]);
    await q.query(`update m4.hold set state=case when state='held' then 'released' else state end where key=$1`, [key]);
  });
}

/** Holds whose time ran out are released. Returns how many. */
export async function releaseExpiredHolds(m4: M4Ctx) {
  const due = (await db(m4).query(`select key from m4.hold where state='held' and expires_at<=$1`, [now(m4)])).rows;
  for (const r of due) await releaseRoom(m4, r.key);
  return due.length;
}

/** M7 reports the payment failed: the room is released at once (M4-FR-22). */
export async function paymentFailed(m4: M4Ctx, caller: Caller, key: string) {
  if (caller.module !== 'M7') throw new Refused('caller_not_allowed');
  await releaseRoom(m4, key);
}

/** The advance is paid: each meal day takes its held place (or a free one), then what is left of the hold is given back. */
export async function confirmRoom(m4: M4Ctx, a: Parameters<M4Port['confirmRoom']>[0]) {
  await db(m4).query(`update m4.hold set state='confirmed' where key=$1 and state='held'`, [a.key]);
  for (const m of [...a.mealDays].sort((x, y) => x.day.localeCompare(y.day))) await allocateMeal(m4, m.mealDayId, { holdKey: a.key });
  await releaseRoom(m4, a.key); // days nobody needed (paused, skipped)
}

/** SuggestCooks (M4-FR-05): cooks that pass every filter on the start day, most free capacity first. An empty list is not an error. */
export async function suggestCooks(m4: M4Ctx, a: { needed: string[]; area: string | null; day: string }) {
  const out: { cookId: string; free: number }[] = [];
  for (const c of await listActiveCooks(m4.m3, M4)) {
    const r = await check(m4, c.cookId, { day: a.day, area: a.area, needs: { allergies: a.needed, preferences: [] } }, { area: true });
    if (r.ok) out.push({ cookId: c.cookId, free: r.free });
  }
  return out.sort((x, y) => y.free - x.free || x.cookId.localeCompare(y.cookId)).map((x) => x.cookId);
}

/** M4 as M2 sees it. */
export class RealM4 implements M4Port {
  constructor(private m4: M4Ctx) {}
  suggest(a: Parameters<M4Port['suggest']>[0]) { return suggestCooks(this.m4, a); }
  reserveRoom(a: Parameters<M4Port['reserveRoom']>[0]) { return reserveRoom(this.m4, a); }
  releaseRoom(key: string) { return releaseRoom(this.m4, key); }
  confirmRoom(a: Parameters<M4Port['confirmRoom']>[0]) { return confirmRoom(this.m4, a); }
}
