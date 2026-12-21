import type { Q } from '../platform/db.js';
import { checkAccess } from '../m1/access.js';
import { accessRecord } from '../m1/audit.js';
import { Refused, type Ctx } from '../m1/context.js';
import { getParameter } from '../m1/parameters.js';
import { businessDay } from '../platform/time.js';
import type { M8Ctx } from '../m8/context.js';

/** Meals already allocated to a cook for a day. Filled by M4 later; the default says none. */
export interface AllocationView { allocated(cookId: string, day: string): Promise<number> }
/** Customers with a recorded restriction who have this cook's meal on this day. Filled by M2 later. */
export interface CustomerView { customersWithRestriction(cookId: string, day: string, terms: string[]): Promise<string[]> }
export const noAllocations: AllocationView = { allocated: async () => 0 };
export const noCustomers: CustomerView = { customersWithRestriction: async () => [] };

export interface M3Ctx { ctx: Ctx; m8: M8Ctx; allocations: AllocationView; customers: CustomerView }

export const record = (q: Q, at: Date, cookId: string, kind: string, by: string, onBehalf: boolean, oldV: unknown, newV: unknown, reason?: string) =>
  q.query(`insert into m3.change_record(at,cook_id,kind,entered_by,on_behalf,old_value,new_value,reason) values ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [at, cookId, kind, by, onBehalf, oldV === undefined ? null : JSON.stringify(oldV), newV === undefined ? null : JSON.stringify(newV), reason ?? null]);

export async function param<T>(m3: M3Ctx, name: string): Promise<T> {
  const p = await getParameter(m3.ctx, name);
  if (!p.set) throw new Refused('parameter_not_set'); // no default is ever supplied
  return p.value as T;
}
export const timeZone = (m3: M3Ctx) => param<string>(m3, 'platform.time_zone');
export async function today(m3: M3Ctx) { return businessDay(m3.ctx.clock.now(), await timeZone(m3)); }

export async function getCook(m3: M3Ctx, cookId: string) {
  const c = (await m3.ctx.db.query(`select * from m3.cook where account_id=$1`, [cookId])).rows[0];
  if (!c) throw new Refused('no_such_cook');
  return c as { account_id: string; status: string; display_name: string | null; registration_state: string | null; registration_number: string | null;
    kitchen_area: string | null; pickup_details: string | null; pickup_window: string | null; accepts_replacements: boolean; delivery_areas: string[] };
}

/**
 * Who may change a cook's data: the cook herself (own data only), or an operations user acting for her (recorded as on behalf, M3-FR-24).
 * A suspended or left cook cannot change anything (M3-EC-10).
 */
export async function authoriseCook(m3: M3Ctx, actor: string, cookId: string, o: { allowInvited?: boolean } = {}): Promise<{ onBehalf: boolean; cook: Awaited<ReturnType<typeof getCook>> }> {
  const { ctx } = m3;
  const cook = await getCook(m3, cookId);
  if ((await checkAccess(ctx, actor, 'manage', 'cook.own', cookId)).allow) {
    if (cook.status !== 'active' && !(o.allowInvited && cook.status === 'invited')) throw new Refused('cook_not_active');
    return { onBehalf: false, cook };
  }
  if ((await checkAccess(ctx, actor, 'manage', 'cook.any')).allow) return { onBehalf: true, cook };
  await accessRecord(ctx.db, ctx.clock.now(), 'refused_change', actor, cookId, 'm3:manage_cook');
  throw new Refused('not_authorised');
}

export async function requireOps(m3: M3Ctx, actor: string, action: string, info: string, ref?: string) {
  const d = await checkAccess(m3.ctx, actor, action, info);
  if (!d.allow) {
    await accessRecord(m3.ctx.db, m3.ctx.clock.now(), 'refused_change', actor, ref ?? null, `m3:${action}:${info}`);
    throw new Refused('not_authorised');
  }
}
