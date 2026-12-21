import type { Q } from '../platform/db.js';
import { emit } from '../platform/events.js';
import { Refused } from '../m1/context.js';
import { getParameter } from '../m1/parameters.js';
import type { M2Ctx } from '../m2/support.js';
import type { M3Ctx } from '../m3/support.js';
import type { M4Ctx } from '../m4/core.js';
import type { M8Ctx } from '../m8/context.js';
import { requestNotice } from '../m8/notices.js';

export interface M5Ctx { m2: M2Ctx; m3: M3Ctx; m4: M4Ctx; m8: M8Ctx }
export const M5 = { module: 'M5' };
export const db = (m5: M5Ctx) => m5.m3.ctx.db;
export const now = (m5: M5Ctx) => m5.m3.ctx.clock.now();

/** M5 never defaults an unset value (M5-FR-16): operations is told and the caller sees `parameter_not_set`. */
export async function need<T>(m5: M5Ctx, name: string): Promise<T> {
  const p = await getParameter(m5.m3.ctx, name);
  if (!p.set) {
    await alert(m5, 'parameter_not_set', name, `param:${name}:${now(m5).toISOString().slice(0, 13)}`);
    throw new Refused('parameter_not_set');
  }
  return p.value as T;
}

/** An operations alert: an event, and a notice to the operations role through M8. */
export async function alert(m5: M5Ctx, kind: string, reference: string, key: string) {
  await emit(db(m5), `alert:${key}`, 'OperationsAlert', { kind, reference, module: 'M5' }, now(m5));
  try { await requestNotice(m5.m8, { module: 'M5' }, { type: 'ops_alert', audience: { role: 'operations' }, data: { kind, reference }, actionKey: `alert:${key}` }); } catch { /* M8 alerts operations itself when it cannot deliver */ }
}

/** Tell a rider something about one of her tasks (M5-FR-11, M5-EC-10, M5-EC-12). A failed notice never undoes the change. */
export async function tellRider(m5: M5Ctx, riderId: string | null, day: string, what: string | null, key: string) {
  if (!riderId) return;
  try {
    await requestNotice(m5.m8, { module: 'M5' }, what
      ? { type: 'rider_task_changed', audience: { account: riderId }, data: { day, what }, actionKey: key }
      : { type: 'rider_task_cancelled', audience: { account: riderId }, data: { day }, actionKey: key });
  } catch { /* the change stands; the rider sees it in her list */ }
}

/** Every change to a task: who, what, the phone's time, the received time (the record's own time) and old and new value (M5-FR-15). */
export const change = (q: Q, at: Date, taskId: string, kind: string, actor: string, oldV: unknown, newV: unknown, phoneTime?: Date | null) =>
  q.query(`insert into m5.change_record(at,task_id,kind,actor,phone_time,old_value,new_value) values ($1,$2,$3,$4,$5,$6,$7)`,
    [at, taskId, kind, actor, phoneTime ?? null, oldV === undefined ? null : JSON.stringify(oldV), newV === undefined ? null : JSON.stringify(newV)]);

/** Something is told once per task and reason (late, at risk, failed ...). Returns true the first time. */
export async function firstTime(q: Q, taskId: string, reason: string, at: Date) {
  const r = await q.query(`insert into m5.notified(task_id,reason,at) values ($1,$2,$3) on conflict do nothing returning 1`, [taskId, reason, at]);
  return r.rows.length > 0;
}

export const OPEN_STATES = ['open', 'assigned'];
export const LIVE_STATES = ['open', 'assigned', 'picked_up'];
