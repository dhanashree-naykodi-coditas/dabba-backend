import { checkAccess } from '../m1/access.js';
import { acknowledgeSafetyAlert } from '../m8/extras.js';
import { accessRecord } from '../m1/audit.js';
import { Refused } from '../m1/context.js';
import { listAccountsWithRole } from '../m1/roles.js';
import { db, now, raise, record, retrySettlements, soft, tell, type M6Ctx } from './core.js';

/** Events from the other modules, and the kind of alert each becomes (M6-FR-02). MealReported is not here: reports go through reportIssue. */
const ALERTS: Record<string, { kind: string; ref: (p: any) => string; group: (p: any) => string; notify?: boolean }> = {
  DeliveryLate: { kind: 'delay', ref: (p) => p.mealDayId, group: (p) => p.mealDayId },
  EarlyWarning: { kind: 'delay_risk', ref: (p) => `${p.mealDayId}:${p.reason}`, group: (p) => p.mealDayId },
  MealUnfulfilled: { kind: 'missing_meal', ref: (p) => p.mealDayId, group: (p) => p.mealDayId },
  DeliveryFailed: { kind: 'delivery_issue', ref: (p) => p.mealDayId, group: (p) => p.mealDayId },
  ShortNoticeUnavailability: { kind: 'cook_unavailable', ref: (p) => `${p.cookId}:${p.from}`, group: (p) => p.cookId },
  CapacityReducedAlert: { kind: 'capacity_reduced', ref: (p) => `${p.cookId}:${p.day}`, group: (p) => p.cookId },
  MenuNotPublished: { kind: 'menu_not_published', ref: (p) => `${p.cookId}:${p.weekStart}`, group: (p) => p.cookId },
  CapacityShortfall: { kind: 'capacity_shortfall', ref: (p) => p.day, group: (p) => p.day },
  DietChangeNeedsReview: { kind: 'diet_review', ref: (p) => p.customerId, group: (p) => p.customerId },
  RedirectOutsideArea: { kind: 'redirect_outside_area', ref: (p) => JSON.stringify(p).slice(0, 80), group: (p) => p.subscriptionId ?? 'redirect' },
  // an alert another module already told operations about: listed here, not announced again
  OperationsAlert: { kind: '', ref: (p) => p.reference, group: (p) => p.reference, notify: false },
  ParameterNotSet: { kind: 'parameter_not_set', ref: (p) => p.parameter, group: (p) => p.parameter },
};
const TYPES = Object.keys(ALERTS);

/** Turn events into alerts, each event once. A failing handler leaves its event waiting (M6-FR-01). */
export async function consume(m6: M6Ctx) {
  const rows = (await db(m6).query(
    `select o.key, o.type, o.payload from platform.outbox o
     where o.type = any($1) and not exists (select 1 from platform.handled_event h where h.receiver='M6' and h.key=o.key) order by o.created_at, o.key`, [TYPES])).rows;
  let handled = 0, waiting = 0;
  for (const r of rows) {
    try {
      const a = ALERTS[r.type];
      const kind = r.type === 'OperationsAlert' ? `ops:${r.payload.kind}` : a.kind;
      await raise(m6, kind, a.ref(r.payload), String(a.group(r.payload)), { notify: a.notify });
      await db(m6).query(`insert into platform.handled_event(receiver,key,handled_at) values ('M6',$1,$2) on conflict do nothing`, [r.key, now(m6)]);
      handled++;
    } catch { waiting++; }
  }
  return { handled, waiting };
}

async function allow(m6: M6Ctx, actor: string, action: string, ref: string) {
  if (!(await checkAccess(m6.m3.ctx, actor, action, 'alert')).allow) {
    await accessRecord(db(m6), now(m6), 'refused_access', actor, ref, `m6:${action}:alert`);
    throw new Refused('not_authorised');
  }
}

/** The inbox: what is open, who has it and how long it has waited; alerts about the same meal (or cook) sit together (M6-FR-01). */
export async function listAlerts(m6: M6Ctx, actor: string, f: { state?: 'open' | 'acknowledged' | 'resolved' } = {}) {
  await allow(m6, actor, 'view', 'inbox');
  const rows = (await db(m6).query(`select * from m6.alert where ($1::text is null or state=$1) order by group_ref, raised_at`, [f.state ?? null])).rows;
  const at = now(m6).getTime(), groups = new Map<string, any[]>();
  for (const r of rows) {
    const e = { id: r.id as string, kind: r.kind as string, reference: r.reference as string, state: r.state as string, raisedAt: r.raised_at as Date, repeats: r.repeats as number,
      handledBy: (r.resolved_by ?? r.acknowledged_by ?? null) as string | null, waitedMinutes: Math.floor((at - r.raised_at.getTime()) / 60000), notDelivered: r.not_delivered as boolean,
      escalatedTo: r.escalated_to as string | null, note: r.note as string | null };
    groups.set(r.group_ref, [...(groups.get(r.group_ref) ?? []), e]);
  }
  return [...groups].map(([groupRef, alerts]) => ({ groupRef, alerts }));
}

export async function acknowledgeAlert(m6: M6Ctx, actor: string, alertId: string) {
  await allow(m6, actor, 'handle', alertId);
  const a = (await db(m6).query(`select state, kind, cause_key from m6.alert where id=$1`, [alertId])).rows[0];
  if (!a) throw new Refused('no_such_alert');
  if (a.state !== 'open') return { repeat: true, state: a.state as string };
  const at = now(m6);
  await db(m6).tx(async (q) => {
    await q.query(`update m6.alert set state='acknowledged', acknowledged_by=$2, acknowledged_at=$3 where id=$1`, [alertId, actor, at]);
    await record(q, at, 'alert', alertId, actor, 'state', 'open', 'acknowledged');
  });
  if (a.kind === 'safety_incident') await acknowledgeSafetyAlert(m6.m8, { module: 'M6' }, `m6alert:${a.cause_key}`); // the reminders stop
  return { repeat: false, state: 'acknowledged' };
}

export async function resolveAlert(m6: M6Ctx, actor: string, alertId: string, note: string) {
  await allow(m6, actor, 'handle', alertId);
  if (!note?.trim()) throw new Refused('note_required');
  const a = (await db(m6).query(`select state, acknowledged_by, kind, cause_key from m6.alert where id=$1`, [alertId])).rows[0];
  if (!a) throw new Refused('no_such_alert');
  if (a.state === 'resolved') return { repeat: true };
  const at = now(m6);
  await db(m6).tx(async (q) => {
    await q.query(`update m6.alert set state='resolved', resolved_by=$2, resolved_at=$3, note=$4, acknowledged_by=coalesce(acknowledged_by,$2), acknowledged_at=coalesce(acknowledged_at,$3) where id=$1`, [alertId, actor, at, note]);
    await record(q, at, 'alert', alertId, actor, 'state', a.state, 'resolved');
    await record(q, at, 'alert', alertId, actor, 'note', null, note);
  });
  if (a.kind === 'safety_incident') await acknowledgeSafetyAlert(m6.m8, { module: 'M6' }, `m6alert:${a.cause_key}`);
  return { repeat: false };
}

/**
 * The waiting-time watcher (M6-FR-15, M6-FR-22): an alert not acknowledged in time moves to the lead and raises another alert; a case waiting too long for a
 * decision and a contest waiting past the lead's target time each raise one alert. Unset times: no default, operations is told. Failed messages to M7 are retried.
 */
export async function runWatch(m6: M6Ctx) {
  const at = now(m6), out = { escalated: 0, caseAlerts: 0, contestAlerts: 0 };
  const respond = await soft<number>(m6, 'm6.alert_response_minutes');
  if (respond !== null) {
    const late = (await db(m6).query(`select id, kind, reference, group_ref from m6.alert where state='open' and escalated_at is null and raised_at <= $1`, [new Date(at.getTime() - respond * 60000)])).rows;
    const leads = late.length ? await listAccountsWithRole(m6.m3.ctx, { module: 'M6' }, 'lead') : [];
    for (const a of late) {
      await db(m6).tx(async (q) => {
        await q.query(`update m6.alert set escalated_to=$2, escalated_at=$3 where id=$1`, [a.id, leads[0] ?? null, at]);
        await record(q, at, 'alert', a.id, 'system', 'escalated_to', null, leads[0] ?? null);
      });
      for (const l of leads) await tell(m6, 'ops_alert', l, { kind: `unanswered:${a.kind}`, reference: a.reference }, `escalate:${a.id}:${l}`);
      await raise(m6, 'alert_unanswered', a.id, a.group_ref, { causeKey: `unanswered:${a.id}` });
      out.escalated++;
    }
  }
  const wait = await soft<number>(m6, 'm6.case_wait_hours');
  if (wait !== null) {
    const rows = (await db(m6).query(`select id, meal_day_id from m6.report_case where state='remedied' and not wait_alerted and created_at <= $1`, [new Date(at.getTime() - wait * 3600000)])).rows;
    for (const c of rows) {
      await raise(m6, 'case_waiting', c.id, c.meal_day_id);
      await db(m6).query(`update m6.report_case set wait_alerted=true where id=$1`, [c.id]);
      out.caseAlerts++;
    }
  }
  const target = await soft<number>(m6, 'm6.lead_target_hours');
  if (target !== null) {
    const rows = (await db(m6).query(`select c.id, c.case_id, r.meal_day_id from m6.contest c join m6.report_case r on r.id=c.case_id where c.state='open' and not c.wait_alerted and c.at <= $1`, [new Date(at.getTime() - target * 3600000)])).rows;
    for (const c of rows) {
      await raise(m6, 'contest_waiting', c.id, c.meal_day_id);
      await db(m6).query(`update m6.contest set wait_alerted=true where id=$1`, [c.id]);
      out.contestAlerts++;
    }
  }
  const settlements = await retrySettlements(m6);
  return { ...out, settlements };
}

/** One daily view: open alerts, open cases and response times (M6-FR-22). State lives only here. */
export async function dailyView(m6: M6Ctx, actor: string) {
  await allow(m6, actor, 'view', 'daily');
  const q = db(m6);
  const open = (await q.query(`select count(*)::int n from m6.alert where state<>'resolved'`)).rows[0].n as number;
  const unack = (await q.query(`select count(*)::int n from m6.alert where state='open'`)).rows[0].n as number;
  const cases = (await q.query(`select count(*)::int n from m6.report_case where state in ('awaiting_acceptance','remedied','decided','under_review')`)).rows[0].n as number;
  const rt = (await q.query(`select avg(extract(epoch from (acknowledged_at - raised_at)))::float as s from m6.alert where acknowledged_at is not null`)).rows[0].s as number | null;
  return { openAlerts: open, unacknowledged: unack, openCases: cases, averageResponseSeconds: rt };
}
