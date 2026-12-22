import type { Q } from '../platform/db.js';
import { Refused } from '../m1/context.js';
import { getParameter } from '../m1/parameters.js';
import type { M2Ctx } from '../m2/support.js';
import type { M3Ctx } from '../m3/support.js';
import type { M4Ctx } from '../m4/core.js';
import type { M5Ctx } from '../m5/core.js';
import type { M8Ctx } from '../m8/context.js';
import { requestNotice } from '../m8/notices.js';

/** What M6 tells M7: what happened and who bears it, never an amount (M6-BR-06). Each message has a key, so M7 applies a repeat once. */
export interface M7Message { key: string; kind: 'remedy' | 'bearer' | 'hold' | 'release' | 'exception'; caseId?: string; payload: Record<string, unknown> }
export interface M7Port {
  receive(msg: M7Message): Promise<void>;
  /** A customer's compensation credits for a month, in minor units (M6-FR-21; M7 GetCreditTotals). */
  creditTotal(customerId: string, month: string): Promise<number>;
}
/** Local stand-in until M7 is built: records what it is sent, once per key. `down` simulates M7 being unreachable. */
export class LocalM7 implements M7Port {
  received: M7Message[] = []; down = false; credits = new Map<string, number>();
  async receive(msg: M7Message) {
    if (this.down) throw new Error('m7_unreachable');
    if (!this.received.some((m) => m.key === msg.key)) this.received.push(msg);
  }
  async creditTotal(customerId: string, month: string) { return this.credits.get(`${customerId}:${month}`) ?? 0; }
}

export interface M6Ctx { m2: M2Ctx; m3: M3Ctx; m4: M4Ctx; m5: M5Ctx; m8: M8Ctx; m7: M7Port }
export const M6 = { module: 'M6' };
export const db = (m6: M6Ctx) => m6.m3.ctx.db;
export const now = (m6: M6Ctx) => m6.m3.ctx.clock.now();

/** An unset value gets no default: operations is alerted (once per hour of repeats are counted) and the caller sees `parameter_not_set` (M6-FR-14). */
export async function need<T>(m6: M6Ctx, name: string): Promise<T> {
  const p = await getParameter(m6.m3.ctx, name);
  if (!p.set) { await raise(m6, 'parameter_not_set', name, name); throw new Refused('parameter_not_set'); }
  return p.value as T;
}
/** A value that may be unset: the action goes on without that check, and operations hears about it. */
export async function soft<T>(m6: M6Ctx, name: string): Promise<T | null> {
  try { return await need<T>(m6, name); } catch { return null; }
}

/**
 * One alert per cause; a repeat is counted, not listed again (M6-EC-12). Operations is told through M8 once, when the alert is new;
 * if M8 cannot deliver, the alert stays in the inbox marked "not delivered" (W1).
 */
export async function raise(m6: M6Ctx, kind: string, reference: string, groupRef: string, o: { notify?: boolean; causeKey?: string } = {}) {
  const at = now(m6), key = o.causeKey ?? `${kind}:${reference}`;
  const ins = (await db(m6).query(
    `insert into m6.alert(cause_key,kind,reference,group_ref,raised_at) values ($1,$2,$3,$4,$5) on conflict (cause_key) do nothing returning id`, [key, kind, reference, groupRef, at])).rows[0];
  if (!ins) {
    await db(m6).query(`update m6.alert set repeats=repeats+1, last_repeat_at=$2 where cause_key=$1`, [key, at]);
    return { id: (await db(m6).query(`select id from m6.alert where cause_key=$1`, [key])).rows[0].id as string, isNew: false };
  }
  await record(db(m6), at, 'alert', ins.id, 'system', 'state', null, 'open');
  if (o.notify !== false) {
    try { // a safety incident goes on every channel and is repeated until acknowledged (M8-FR-07)
      if (kind === 'safety_incident') await requestNotice(m6.m8, { module: 'M6' }, { type: 'safety_incident', audience: { role: 'operations' }, data: { reference }, priority: 'urgent', actionKey: `m6alert:${key}` });
      else await requestNotice(m6.m8, { module: 'M6' }, { type: 'ops_alert', audience: { role: 'operations' }, data: { kind, reference }, actionKey: `m6alert:${key}` });
    }
    catch { await db(m6).query(`update m6.alert set not_delivered=true where id=$1`, [ins.id]); }
  }
  return { id: ins.id as string, isNew: true };
}

/** Every change to an alert or a case: who, what, when, old and new value. Append-only (M6-FR-12). */
export const record = (q: Q, at: Date, entity: string, id: string, actor: string, field: string, oldV: unknown, newV: unknown) =>
  q.query(`insert into m6.change_record(at,entity,entity_id,actor,field,old_value,new_value) values ($1,$2,$3,$4,$5,$6,$7)`,
    [at, entity, id, actor, field, oldV === undefined ? null : JSON.stringify(oldV), newV === undefined ? null : JSON.stringify(newV)]);

/** Send an instruction to M7 once (by key). If M7 cannot take it, it stays "not delivered" and is retried; the remedy itself is never applied twice (M6-NFR-03). */
export async function settle(m6: M6Ctx, msg: M7Message) {
  const at = now(m6);
  await db(m6).query(`insert into m6.settlement(key,case_id,kind,payload,created_at) values ($1,$2,$3,$4,$5) on conflict (key) do nothing`,
    [msg.key, msg.caseId ?? null, msg.kind, JSON.stringify(msg.payload), at]);
  return deliver(m6, msg.key);
}
async function deliver(m6: M6Ctx, key: string) {
  const s = (await db(m6).query(`select * from m6.settlement where key=$1`, [key])).rows[0];
  if (s.status === 'sent') return 'sent' as const;
  try {
    await m6.m7.receive({ key, kind: s.kind, caseId: s.case_id ?? undefined, payload: s.payload });
    await db(m6).query(`update m6.settlement set status='sent', attempts=attempts+1, sent_at=$2 where key=$1`, [key, now(m6)]);
    return 'sent' as const;
  } catch {
    await db(m6).query(`update m6.settlement set status='not_delivered', attempts=attempts+1 where key=$1`, [key]);
    return 'not_delivered' as const;
  }
}
export async function retrySettlements(m6: M6Ctx) {
  const rows = (await db(m6).query(`select key from m6.settlement where status<>'sent' order by created_at`)).rows;
  let sent = 0;
  for (const r of rows) if ((await deliver(m6, r.key)) === 'sent') sent++;
  return { sent, waiting: rows.length - sent };
}

/** A notice that fails never undoes the work (the case or alert shows the state). */
export async function tell(m6: M6Ctx, type: string, account: string | null, data: Record<string, unknown>, key: string) {
  if (!account) return false;
  try { await requestNotice(m6.m8, { module: 'M6' }, { type, audience: { account }, data, actionKey: key }); return true; } catch { return false; }
}
