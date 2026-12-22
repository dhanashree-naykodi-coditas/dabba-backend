import { Refused } from '../m1/context.js';
import { getParameter } from '../m1/parameters.js';
import { requestNotice } from '../m8/notices.js';
import { emit } from '../platform/events.js';
import { addDays, cutoffInstant, wallToUtc } from '../platform/time.js';
import { authoriseCook, getCook, param, record, requireOps, timeZone, type M3Ctx } from './support.js';

export interface MenuEntry { day: string; name: string; description?: string; allergens: string[]; dietTags: string[]; photoRef?: string }
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** jsonb does not keep key order, so compare in a fixed key order. */
const canon = (v: unknown): string => JSON.stringify(v, (_, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));
const norm = (e: MenuEntry) => ({ day: e.day, name: e.name, description: e.description ?? '', allergens: [...new Set(e.allergens)].sort(), dietTags: [...new Set(e.dietTags)].sort(), photoRef: e.photoRef ?? null });

async function validate(m3: M3Ctx, weekStart: string, entries: MenuEntry[]) {
  if (!DAY.test(weekStart) || !entries.length) throw new Refused('invalid_menu');
  const terms = (await m3.ctx.db.query(`select term, kind from m3.dietary_term`)).rows as { term: string; kind: string }[];
  const kind = (k: string) => new Set(terms.filter((t) => t.kind === k).map((t) => t.term));
  const [allergens, diets] = [kind('allergen'), kind('diet')];
  const days = new Set<string>();
  const wd = await getParameter(m3.ctx, 'platform.working_days'); // checked only when set: no assumed working days
  for (const e of entries) {
    if (!DAY.test(e.day) || e.day < weekStart || e.day > addDays(weekStart, 6) || days.has(e.day) || !e.name?.trim()) throw new Refused('invalid_menu');
    if (e.allergens.some((a) => !allergens.has(a)) || e.dietTags.some((t) => !diets.has(t))) throw new Refused('unknown_term'); // M3-BR-06
    days.add(e.day);
  }
  if (wd.set) {
    const names = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
    for (const d of days) if (!(wd.value as string[]).includes(names[(new Date(`${d}T00:00:00Z`).getUTCDay() + 6) % 7])) throw new Refused('not_a_working_day');
  }
}

/**
 * PublishMenu (M3-FR-02, M3-FR-15, M3-FR-16). Every version is kept; the same entries twice give the same version.
 * First publication is open. A later change to a day is a cook edit only before that day's change deadline; after it only
 * operations may save it, with a reason. A changed allergen or diet tag sends an urgent notice to customers with a restriction.
 */
export async function publishMenu(m3: M3Ctx, actor: string, cookId: string, weekStart: string, entries: MenuEntry[], reason?: string) {
  const { onBehalf, cook } = await authoriseCook(m3, actor, cookId);
  const { ctx } = m3;
  await validate(m3, weekStart, entries);
  const next = entries.map(norm).sort((a, b) => a.day.localeCompare(b.day));
  const cur = (await ctx.db.query(`select id, version, entries from m3.menu where cook_id=$1 and week_start=$2 order by version desc limit 1`, [cookId, weekStart])).rows[0];
  if (cur && canon(cur.entries) === canon(next)) return { menuId: cur.id as string, version: cur.version as number, repeat: true, notified: [] as string[] };

  const old = new Map<string, ReturnType<typeof norm>>((cur?.entries ?? []).map((e: ReturnType<typeof norm>) => [e.day, e]));
  const changedDays = cur ? [...new Set([...next.map((e) => e.day), ...old.keys()])].filter((d) => canon(next.find((e) => e.day === d) ?? null) !== canon(old.get(d) ?? null)) : [];
  if (cur) {
    const tz = await timeZone(m3);
    const deadline = await param<{ time: string; days_before: number }>(m3, 'm3.menu_change_deadline');
    const late = changedDays.some((d) => cutoffInstant(d, deadline, tz) <= ctx.clock.now());
    if (late && !onBehalf) throw new Refused('after_deadline');
    if (late && !reason?.trim()) throw new Refused('reason_required');
  }
  const now = ctx.clock.now();
  const out = await ctx.db.tx(async (q) => {
    const version = (cur?.version ?? 0) + 1;
    const id = (await q.query(
      `insert into m3.menu(cook_id,week_start,version,entries,published_at,entered_by,on_behalf,reason) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
      [cookId, weekStart, version, JSON.stringify(next), now, actor, onBehalf, reason ?? null])).rows[0].id as string;
    await record(q, now, cookId, 'menu', actor, onBehalf, cur ? { version: cur.version } : null, { week_start: weekStart, version, days: changedDays }, reason);
    await emit(q, `menu:${id}`, 'MenuPublished', { cookId, weekStart, version }, now); // to M8
    return { menuId: id, version };
  });

  // M3-FR-16: an added or altered allergen or diet tag is an urgent notice (version 2 onward; first publication has no one expecting it)
  const notified: string[] = [];
  const startsAt = /^(\d{2}:\d{2})/.exec(cook.pickup_window ?? '')?.[1]; // the meal time M8 counts back from; unknown if the window is not HH:MM
  const tzNow = await timeZone(m3);
  for (const d of changedDays) {
    const [o, n] = [old.get(d), next.find((e) => e.day === d)];
    const set = (e?: ReturnType<typeof norm>) => new Set([...(e?.allergens ?? []), ...(e?.dietTags ?? [])]);
    const [so, sn] = [set(o), set(n)];
    const terms = [...new Set([...so, ...sn])].filter((t) => so.has(t) !== sn.has(t));
    if (!terms.length) continue;
    for (const cust of await m3.customers.customersWithRestriction(cookId, d, terms)) {
      try {
        await requestNotice(m3.m8, { module: 'M3' }, {
          type: 'allergen_change', audience: { account: cust }, priority: 'urgent',
          data: { day: d, cook: cook.display_name ?? 'your cook' }, mealAt: startsAt ? wallToUtc(d, startsAt, tzNow) : undefined, actionKey: `menu-allergen:${out.menuId}:${d}:${cust}`,
        });
        notified.push(cust);
      } catch { await emit(ctx.db, `allergen-notice-failed:${out.menuId}:${d}:${cust}`, 'AllergenNoticeFailed', { customer: cust, day: d }, now); }
    }
  }
  return { ...out, repeat: false, notified };
}

/** ApproveMenuChange: operations saves a change after the deadline; a reason is always required. */
export async function approveMenuChange(m3: M3Ctx, actor: string, cookId: string, weekStart: string, entries: MenuEntry[], reason: string) {
  await requireOps(m3, actor, 'manage', 'cook.any', cookId);
  if (!reason?.trim()) throw new Refused('reason_required');
  return publishMenu(m3, actor, cookId, weekStart, entries, reason);
}

/** M3-FR-17: after the publication deadline of a week, operations hears about each active cook with no menu. Nothing is removed. */
export async function checkMenusPublished(m3: M3Ctx, weekStart: string) {
  const tz = await timeZone(m3);
  const deadline = await param<{ time: string; days_before: number }>(m3, 'm3.menu_publication_deadline');
  const now = m3.ctx.clock.now();
  if (cutoffInstant(weekStart, deadline, tz) > now) return [];
  const missing = (await m3.ctx.db.query(
    `select c.account_id from m3.cook c where c.status='active' and not exists (select 1 from m3.menu m where m.cook_id=c.account_id and m.week_start=$1)`, [weekStart])).rows.map((r) => r.account_id as string);
  for (const id of missing) await emit(m3.ctx.db, `menu-missing:${id}:${weekStart}`, 'MenuNotPublished', { cookId: id, weekStart }, now); // to M6
  return missing;
}

export { getCook };
