import { checkAccess } from '../m1/access.js';
import { accessRecord } from '../m1/audit.js';
import { recordPersonalDataView } from '../m1/accounts.js';
import { Refused } from '../m1/context.js';
import { listAccountsWithRole, rolesOf, checkSeparation } from '../m1/roles.js';
import { businessDay, wallToUtc } from '../platform/time.js';
import { getSub, isParty } from '../m2/support.js';
import { mealDayInfo } from '../m2/views.js';
import { getAllocation } from '../m4/views.js';
import { requestReplacementAllocation } from '../m4/allocate.js';
import { latestReplacement } from '../m4/core.js';
import { getDeliveryRecord } from '../m5/views.js';
import { readyMarkFor } from '../m3/views.js';
import { db, M6, need, now, raise, record, settle, soft, tell, type M6Ctx } from './core.js';

export type ReportType = 'not_delivered' | 'wrong' | 'late';
const RANK: Record<ReportType, number> = { not_delivered: 3, wrong: 2, late: 1 };
type Cause = 'cook' | 'rider' | 'platform' | 'customer' | 'undecided';
const BEARER: Record<Cause, 'cook' | 'platform' | 'nobody'> = { cook: 'cook', rider: 'platform', platform: 'platform', customer: 'nobody', undecided: 'platform' }; // M6-BR-05, DEC-029

const caseRow = async (m6: M6Ctx, id: string) => {
  const r = (await db(m6).query(`select *, day::text as day from m6.report_case where id=$1`, [id])).rows[0];
  if (!r) throw new Refused('no_such_case');
  return r;
};

async function allow(m6: M6Ctx, actor: string, action: string, info: string, ref: string | null) {
  if (!(await checkAccess(m6.m3.ctx, actor, action, info)).allow) {
    await accessRecord(db(m6), now(m6), 'refused_access', actor, ref, `m6:${action}:${info}`);
    throw new Refused('not_authorised');
  }
}

/** The meal's delivery record and allocation as they are now: the evidence (M6-FR-03, M6-FR-06). */
async function evidenceOf(m6: M6Ctx, mealDayId: string, day: string) {
  const delivery = await getDeliveryRecord(m6.m5, M6, { mealDayId });
  const allocation = (await getAllocation(m6.m4, M6, day)).filter((a) => a.mealDayId === mealDayId);
  const ready = await readyMarkFor(m6.m3, M6, mealDayId);
  return { delivery, allocation, readyAt: ready };
}

/** Moment the reporting window is counted from: the recorded delivery, else the lunch deadline of that day (no delivery was recorded). */
async function windowStart(m6: M6Ctx, day: string, delivery: { deliveredAt?: Date | null; purpose: string }[]) {
  const d = delivery.find((x) => x.purpose === 'regular')?.deliveredAt ?? delivery.find((x) => x.deliveredAt)?.deliveredAt ?? null;
  if (d) return d;
  const [deadline, tz] = await Promise.all([soft<string>(m6, 'lunch.deadline'), soft<string>(m6, 'platform.time_zone')]);
  return deadline && tz ? wallToUtc(day, deadline, tz) : null;
}

/**
 * A customer reports a delivered meal day as not delivered, wrong (with a photo) or late (M6-FR-03..05, M6-FR-24).
 * Inside the window the remedy is automatic and does not wait for the cause (M6-BR-01); otherwise the case waits for an operations user (W3).
 * The same report twice, or a second report for the same meal day, links to the first case and gives no second remedy (M6-EC-01).
 */
export async function reportIssue(m6: M6Ctx, actor: string, a: { subscriptionId: string; day: string; types: ReportType[]; photoRefs?: string[]; dietIssue?: boolean; text?: string; key: string }) {
  const sub = await getSub(m6.m2, a.subscriptionId);
  if (!(await isParty(m6.m2, actor, sub))) {
    await accessRecord(db(m6), now(m6), 'refused_access', actor, a.subscriptionId, 'm6:report');
    throw new Refused('not_authorised');
  }
  if (!a.types?.length || a.types.some((t) => !(t in RANK))) throw new Refused('invalid_value');
  const types = [...new Set(a.types)];
  const photos = a.photoRefs ?? [];
  const limit = await soft<number>(m6, 'm2.report_photo_limit');
  if (limit !== null && photos.length > limit) throw new Refused('too_many_photos');
  const again = (await db(m6).query(`select id, linked_to from m6.report_case where report_key=$1`, [a.key])).rows[0];
  if (again) return { repeat: true, caseId: again.id as string, linkedTo: (again.linked_to as string | null) };
  const meal = await mealDayInfo(m6.m2, M6, { subscriptionId: a.subscriptionId, day: a.day });
  if (!meal) throw new Refused('no_meal_day');
  const tz = await soft<string>(m6, 'platform.time_zone');
  const at = now(m6);
  if (!['scheduled', 'redirected'].includes(meal.state) || (tz && a.day > businessDay(at, tz))) throw new Refused('meal_not_delivered');
  const ev = await evidenceOf(m6, meal.mealDayId, a.day);
  const cookId = ev.allocation.find((x) => x.purpose === 'regular')?.cookId as string | undefined ?? meal.cookId;
  const rider = (ev.delivery.find((d) => d.purpose === 'regular') as any)?.riderId ?? null;
  const hours = await soft<number>(m6, 'm6.reporting_window_hours');
  const from = await windowStart(m6, a.day, ev.delivery as any);
  const inWindow = hours !== null && from !== null && at.getTime() <= from.getTime() + hours * 3600000;
  const primary = (await db(m6).query(`select id from m6.report_case where meal_day_id=$1 and linked_to is null`, [meal.mealDayId])).rows[0];
  const effective = types.filter((t) => t !== 'wrong' || photos.length > 0); // a wrong-meal report needs a photo (BR-015); a late one does not
  const auto = inWindow && effective.length > 0;
  const safety = types.includes('wrong') && !!a.dietIssue && !primary;
  const id = await db(m6).tx(async (q) => {
    const ins = (await q.query(
      `insert into m6.report_case(meal_day_id,subscription_id,customer_id,day,cook_id,rider_id,report_types,photo_refs,diet_issue,reported_at,report_key,in_window,state,safety,linked_to,evidence,created_at,updated_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$10,$10) on conflict (report_key) do nothing returning id`,
      [meal.mealDayId, a.subscriptionId, sub.payer_id, a.day, cookId ?? null, rider, types, photos, !!a.dietIssue, at, a.key, inWindow,
        primary ? 'linked' : auto ? 'remedied' : 'awaiting_acceptance', safety, primary?.id ?? null, JSON.stringify(ev)])).rows[0];
    if (ins) await record(q, at, 'case', ins.id, actor, 'state', null, primary ? 'linked' : auto ? 'remedied' : 'awaiting_acceptance');
    return ins?.id as string | undefined;
  });
  if (!id) return { repeat: true, caseId: (await db(m6).query(`select id from m6.report_case where report_key=$1`, [a.key])).rows[0].id as string, linkedTo: null };
  if (primary) return { repeat: false, caseId: id, linkedTo: primary.id as string };
  if (hours === null || from === null) await raise(m6, 'report_needs_decision', id, meal.mealDayId); // the window could not be judged: no default
  if (safety) { await raise(m6, 'safety_incident', id, meal.mealDayId, { causeKey: `safety:${id}` }); }
  if (!auto) {
    await raise(m6, 'report_awaiting_acceptance', id, meal.mealDayId, { causeKey: `accept:${id}` });
    return { repeat: false, caseId: id, state: 'awaiting_acceptance' as const };
  }
  const remedy = await applyRemedy(m6, id, effective);
  return { repeat: false, caseId: id, state: 'remedied' as const, remedy };
}

/** The remedy by rule: only the larger one when a report is both wrong and late (M6-FR-04). M6 sends no amount; M7 holds the money. */
async function applyRemedy(m6: M6Ctx, caseId: string, types: ReportType[]) {
  const c = await caseRow(m6, caseId);
  const top = [...types].sort((x, y) => RANK[y] - RANK[x])[0];
  let remedy: string, reason: string | null = null;
  if (top === 'not_delivered') remedy = 'not_charged_credited';
  else if (top === 'late') remedy = 'late_credit';
  else {
    remedy = 'not_charged';
    let limit: Date | null = null;
    try { limit = await latestReplacement(m6.m4, c.day); } catch { /* unset: no default; operations was alerted by M4 */ }
    if (!limit) reason = 'replacement_limit_not_set';
    else if (now(m6) > limit) reason = 'no_time_for_replacement';
    else {
      const r = await requestReplacementAllocation(m6.m4, M6, { mealDayId: c.meal_day_id, reason: `report:${caseId}` });
      if (r.found) remedy = 'replacement'; else { reason = 'none_found'; await raise(m6, 'no_replacement_found', caseId, c.meal_day_id); }
    }
  }
  await db(m6).tx(async (q) => {
    await q.query(`update m6.report_case set remedy=$2, remedy_reason=$3, updated_at=$4 where id=$1`, [caseId, remedy, reason, now(m6)]);
    await record(q, now(m6), 'case', caseId, 'system', 'remedy', null, remedy);
  });
  await settle(m6, { key: `remedy:${caseId}`, kind: 'remedy', caseId, payload: { mealDayId: c.meal_day_id, customerId: c.customer_id, remedy, day: c.day } });
  await tell(m6, 'issue_outcome', c.customer_id, { day: c.day, outcome: remedy.replace(/_/g, ' ') }, `outcome:${caseId}`);
  await askReplies(m6, caseId);
  if (remedy === 'not_charged_credited' || remedy === 'late_credit') await reviewCredits(m6, c.customer_id);
  return remedy;
}

async function askReplies(m6: M6Ctx, caseId: string) {
  const c = await caseRow(m6, caseId);
  await db(m6).query(`update m6.report_case set replies_asked_at=coalesce(replies_asked_at,$2) where id=$1`, [caseId, now(m6)]);
  await tell(m6, 'case_reply_request', c.cook_id, { day: c.day }, `reply-ask:${caseId}:cook`);
  await tell(m6, 'case_reply_request', c.rider_id, { day: c.day }, `reply-ask:${caseId}:rider`);
}

/** The month's credits are totalled; above the set value the customer is flagged for review. No remedy is ever refused for this (M6-FR-21). */
async function reviewCredits(m6: M6Ctx, customerId: string) {
  const tz = await soft<string>(m6, 'platform.time_zone');
  const limit = await soft<{ minor: number }>(m6, 'm6.credit_review_total');
  if (!tz || !limit) return false;
  const month = businessDay(now(m6), tz).slice(0, 7);
  const total = await m6.m7.creditTotal(customerId, month);
  if (total <= limit.minor) return false;
  const ins = await db(m6).query(`insert into m6.credit_flag(customer_id,month,total,flagged_at) values ($1,$2,$3,$4) on conflict do nothing returning 1`, [customerId, month, total, now(m6)]);
  if (ins.rows.length) await raise(m6, 'credit_review', `${customerId}:${month}`, customerId);
  return true;
}

/** Operations accepts a report outside the rules, with a reason, and the remedy of W2 is given; or refuses it with a reason (M6-FR-05, W3). */
export async function acceptReport(m6: M6Ctx, actor: string, caseId: string, reason: string) {
  await allow(m6, actor, 'accept', 'report', caseId);
  if (!reason?.trim()) throw new Refused('reason_required');
  const c = await caseRow(m6, caseId);
  if (c.state === 'remedied') return { repeat: true, remedy: c.remedy as string };
  if (c.state !== 'awaiting_acceptance') throw new Refused('wrong_state');
  const at = now(m6);
  await db(m6).tx(async (q) => {
    await q.query(`update m6.report_case set state='remedied', accepted_by=$2, remedy_reason=$3, updated_at=$4 where id=$1`, [caseId, actor, reason, at]);
    await record(q, at, 'case', caseId, actor, 'state', 'awaiting_acceptance', 'remedied');
    await record(q, at, 'case', caseId, actor, 'acceptance_reason', null, reason);
  });
  return { repeat: false, remedy: await applyRemedy(m6, caseId, c.report_types as ReportType[]) };
}

export async function refuseReport(m6: M6Ctx, actor: string, caseId: string, reason: string) {
  await allow(m6, actor, 'accept', 'report', caseId);
  if (!reason?.trim()) throw new Refused('reason_required');
  const c = await caseRow(m6, caseId);
  if (c.state === 'closed_refused') return { repeat: true };
  if (c.state !== 'awaiting_acceptance') throw new Refused('wrong_state');
  const at = now(m6);
  await db(m6).tx(async (q) => {
    await q.query(`update m6.report_case set state='closed_refused', refused_by=$2, refusal_reason=$3, updated_at=$4 where id=$1`, [caseId, actor, reason, at]);
    await record(q, at, 'case', caseId, actor, 'state', 'awaiting_acceptance', 'closed_refused');
    await record(q, at, 'case', caseId, actor, 'refusal_reason', null, reason);
  });
  await tell(m6, 'issue_outcome', c.customer_id, { day: c.day, outcome: 'not accepted' }, `outcome:${caseId}`);
  return { repeat: false };
}

/** A cook or rider replies about her own meal, with her time; a reply after the allowed time is marked late; a missing reply never blocks a decision (M6-FR-07, M6-FR-23). */
export async function submitReply(m6: M6Ctx, actor: string, caseId: string, a: { text: string; photoRef?: string }) {
  const c = await caseRow(m6, caseId);
  const role = actor === c.cook_id ? 'cook' : actor === c.rider_id ? 'rider' : null;
  if (!role) { await accessRecord(db(m6), now(m6), 'refused_access', actor, caseId, 'm6:reply'); throw new Refused('not_authorised'); }
  if (!a.text?.trim()) throw new Refused('invalid_value');
  if (!['remedied', 'decided', 'under_review'].includes(await effState(m6, c))) throw new Refused('wrong_state');
  const hours = await soft<number>(m6, 'm6.case_reply_hours');
  const at = now(m6);
  const late = hours !== null && !!c.replies_asked_at && at.getTime() > c.replies_asked_at.getTime() + hours * 3600000;
  const r = await db(m6).query(`insert into m6.reply(case_id,from_role,account_id,text,photo_ref,at,late) values ($1,$2,$3,$4,$5,$6,$7) returning id`, [caseId, role, actor, a.text, a.photoRef ?? null, at, late]);
  return { replyId: r.rows[0].id as string, late };
}

async function snapshot(m6: M6Ctx, c: any) {
  const ev = await evidenceOf(m6, c.meal_day_id, c.day);
  const replies = (await db(m6).query(`select from_role, account_id, text, photo_ref, at, late from m6.reply where case_id=$1 order by id`, [c.id])).rows;
  return { ...ev, replies, frozenAt: now(m6) };
}

/** Decided cases whose contest period has passed (and nobody contested) are final. Read-through: the state is settled when it is next looked at. */
async function effState(m6: M6Ctx, c: any): Promise<string> {
  if (c.state !== 'decided') return c.state;
  const hours = await soft<number>(m6, 'm6.contest_period_hours');
  if (hours === null || !c.decided_at) return c.state;
  if (now(m6).getTime() <= c.decided_at.getTime() + hours * 3600000) return c.state;
  await db(m6).query(`update m6.report_case set state='final', updated_at=$2 where id=$1 and state='decided'`, [c.id, now(m6)]);
  await record(db(m6), now(m6), 'case', c.id, 'system', 'state', 'decided', 'final');
  return 'final';
}

async function writeDecision(m6: M6Ctx, c: any, actor: string, a: { cause: Cause; reason: string; kind: 'initial' | 'review' }, newState: string) {
  const at = now(m6), ev = await snapshot(m6, c);
  const bearer = BEARER[a.cause], riderFault = a.cause === 'rider';
  const id = await db(m6).tx(async (q) => {
    const d = (await q.query(`insert into m6.decision(case_id,kind,cause,bearer,rider_fault,reason,evidence,decided_by,decided_at,supersedes) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id`,
      [c.id, a.kind, a.cause, bearer, riderFault, a.reason, JSON.stringify(ev), actor, at, c.current_decision])).rows[0].id as string;
    await q.query(`update m6.report_case set current_decision=$2, decided_at=$3, state=$4, updated_at=$3 where id=$1`, [c.id, d, at, newState]);
    await record(q, at, 'case', c.id, actor, 'decision', c.current_decision ?? null, d);
    await record(q, at, 'case', c.id, actor, 'state', c.state, newState);
    return d;
  });
  await settle(m6, { key: `bearer:${c.id}:${id}`, kind: 'bearer', caseId: c.id, payload: { mealDayId: c.meal_day_id, cause: a.cause, bearer, riderFault, cookId: c.cook_id, riderId: c.rider_id, decisionId: id } });
  for (const who of [c.cook_id, c.rider_id]) await tell(m6, 'case_decided', who, { day: c.day, cause: a.cause }, `decided:${c.id}:${id}:${who}`);
  return { decisionId: id, bearer, riderFault };
}

/**
 * Any operations user decides the cause: cook, rider, platform or customer, with one line saying which evidence decided it. The evidence is frozen with the decision.
 * "undecided" is allowed: the platform bears the cost and the customer is unaffected (M6-EC-04). A missing "ready" mark does not block a decision (AC-027).
 */
export async function decideCause(m6: M6Ctx, actor: string, caseId: string, a: { cause: Cause; reason: string }) {
  await allow(m6, actor, 'decide', 'case', caseId);
  if (!['cook', 'rider', 'platform', 'customer', 'undecided'].includes(a.cause)) throw new Refused('invalid_value');
  if (!a.reason?.trim()) throw new Refused('reason_required');
  const c = await caseRow(m6, caseId);
  if (c.state !== 'remedied') throw new Refused(c.current_decision ? 'already_decided' : 'wrong_state');
  return writeDecision(m6, c, actor, { ...a, kind: 'initial' }, 'decided');
}

/** A cook or rider contests inside the contest period; the cook's deduction is held until the lead decides (M6-FR-09, M6-BR-03). */
export async function contestDecision(m6: M6Ctx, actor: string, caseId: string) {
  const c = await caseRow(m6, caseId);
  const role = actor === c.cook_id ? 'cook' : actor === c.rider_id ? 'rider' : null;
  if (!role) { await accessRecord(db(m6), now(m6), 'refused_access', actor, caseId, 'm6:contest'); throw new Refused('not_authorised'); }
  const hours = await need<number>(m6, 'm6.contest_period_hours');
  const st = await effState(m6, c);
  if (st === 'under_review') return { repeat: true };
  if (st !== 'decided' || !c.decided_at || now(m6).getTime() > c.decided_at.getTime() + hours * 3600000) throw new Refused('contest_period_over'); // M6-EC-07
  const at = now(m6);
  const id = await db(m6).tx(async (q) => {
    const k = (await q.query(`insert into m6.contest(case_id,by_account,by_role,at) values ($1,$2,$3,$4) returning id`, [caseId, actor, role, at])).rows[0].id as string;
    await q.query(`update m6.report_case set state='under_review', updated_at=$2 where id=$1`, [caseId, at]);
    await record(q, at, 'case', caseId, actor, 'state', 'decided', 'under_review');
    return k;
  });
  const d = (await db(m6).query(`select bearer from m6.decision where id=$1`, [c.current_decision])).rows[0];
  if (d.bearer === 'cook') await settle(m6, { key: `hold:${caseId}:${id}`, kind: 'hold', caseId, payload: { cookId: c.cook_id, mealDayId: c.meal_day_id } });
  return { repeat: false, contestId: id };
}

/**
 * The lead reviews a contested decision and upholds or changes it. The reviewer is never the user who decided; if the only lead decided, another lead or,
 * with none, an administrator reviews (M6-BR-04, M6-EC-08). A change is a new entry; the first decision stays (M6-BR-02).
 */
export async function reviewContest(m6: M6Ctx, reviewer: string, caseId: string, a: { outcome: 'uphold' | 'change'; cause?: Cause; reason: string }) {
  await allow(m6, reviewer, 'review', 'contest', caseId);
  if (!a.reason?.trim()) throw new Refused('reason_required');
  const c = await caseRow(m6, caseId);
  if (c.state === 'final') return { repeat: true };
  if (c.state !== 'under_review') throw new Refused('wrong_state');
  const cur = (await db(m6).query(`select * from m6.decision where id=$1`, [c.current_decision])).rows[0];
  const sep = await checkSeparation(m6.m3.ctx, { requester: cur.decided_by, decider: reviewer, kind: 'm6_contest_review' });
  if (!sep.allowed) throw new Refused('reviewer_not_independent');
  const roles = await rolesOf(db(m6), reviewer, now(m6));
  if (!roles.includes('lead')) { // an administrator reviews only when no other lead exists
    const others = (await listAccountsWithRole(m6.m3.ctx, M6, 'lead')).filter((l) => l !== cur.decided_by && l !== reviewer);
    if (others.length) throw new Refused('not_authorised');
  }
  if (a.outcome === 'change' && (!a.cause || !['cook', 'rider', 'platform', 'customer', 'undecided'].includes(a.cause))) throw new Refused('invalid_value');
  const contest = (await db(m6).query(`select id from m6.contest where case_id=$1 and state='open'`, [caseId])).rows[0];
  const at = now(m6);
  let bearer = cur.bearer as string;
  if (a.outcome === 'change') bearer = (await writeDecision(m6, c, reviewer, { cause: a.cause!, reason: a.reason, kind: 'review' }, 'final')).bearer;
  else await db(m6).tx(async (q) => {
    await q.query(`update m6.report_case set state='final', updated_at=$2 where id=$1`, [caseId, at]);
    await record(q, at, 'case', caseId, reviewer, 'state', 'under_review', 'final');
  });
  await db(m6).tx(async (q) => {
    await q.query(`update m6.contest set state='done', reviewer=$2, outcome=$3, reviewed_at=$4 where id=$1`, [contest.id, reviewer, a.outcome, at]);
    await record(q, at, 'contest', contest.id, reviewer, 'outcome', null, a.outcome);
  });
  if (cur.bearer === 'cook' || bearer === 'cook') await settle(m6, { key: `release:${contest.id}`, kind: 'release', caseId, payload: { cookId: c.cook_id, deduct: bearer === 'cook', mealDayId: c.meal_day_id } });
  return { repeat: false, bearer };
}

/** Cases recorded as "undecided", for the lead's weekly list (DEC-029). */
export async function listUndecided(m6: M6Ctx, actor: string, w: { from: Date; to: Date }) {
  await allow(m6, actor, 'view', 'undecided', null);
  return (await db(m6).query(
    `select r.id, r.day::text as day, r.cook_id, d.reason, d.decided_at from m6.report_case r join m6.decision d on d.id=r.current_decision
     where d.cause='undecided' and d.decided_at >= $1 and d.decided_at < $2 order by d.decided_at`, [w.from, w.to])).rows;
}

/** The number of safety incidents per cook, so repeats can be reviewed by operations (M6-FR-11, M6-FR-21). */
export async function incidentCounts(m6: M6Ctx, actor: string) {
  await allow(m6, actor, 'view', 'case', null);
  return (await db(m6).query(`select cook_id, count(*)::int as incidents from m6.report_case where safety and cook_id is not null group by cook_id order by incidents desc`)).rows as { cook_id: string; incidents: number }[];
}

type Reader = { module: string } | { account: string };

/**
 * A case, with only the fields the reader's role may see (M6-FR-13). Operations and the lead see everything (the view is recorded); a customer her own report and outcome;
 * a cook or rider her own meal, her reply and the decision; finance (M7) the case, decision and remedy link.
 */
export async function getCase(m6: M6Ctx, reader: Reader, caseId: string) {
  const c = await caseRow(m6, caseId);
  const state = await effState(m6, c);
  const dec = c.current_decision ? (await db(m6).query(`select cause, bearer, rider_fault, reason, decided_at from m6.decision where id=$1`, [c.current_decision])).rows[0] : null;
  const link = { id: c.id as string, mealDayId: c.meal_day_id as string, remedy: c.remedy as string | null, cause: dec?.cause as string | undefined, bearer: dec?.bearer as string | undefined, riderFault: dec?.rider_fault as boolean | undefined, state };
  if ('module' in reader) {
    if (reader.module !== 'M7') throw new Refused('caller_not_allowed');
    return link;
  }
  const roles = await rolesOf(db(m6), reader.account, now(m6));
  const refuse = async () => { await accessRecord(db(m6), now(m6), 'refused_access', reader.account, caseId, 'm6:view:case'); throw new Refused('not_authorised'); };
  if (roles.some((r) => ['operations', 'lead', 'administrator'].includes(r))) {
    await allow(m6, reader.account, 'view', 'case', caseId);
    await recordPersonalDataView(m6.m3.ctx, reader.account, `m6:case:${caseId}`).catch(() => undefined);
    const decisions = (await db(m6).query(`select id, kind, cause, bearer, reason, evidence, decided_by, decided_at, supersedes from m6.decision where case_id=$1 order by id`, [caseId])).rows;
    const replies = (await db(m6).query(`select from_role, text, photo_ref, at, late from m6.reply where case_id=$1 order by id`, [caseId])).rows;
    const contests = (await db(m6).query(`select id, by_role, at, state, reviewer, outcome from m6.contest where case_id=$1 order by at`, [caseId])).rows;
    const settlements = (await db(m6).query(`select key, kind, status, attempts from m6.settlement where case_id=$1 order by created_at`, [caseId])).rows;
    return { ...link, day: c.day as string, customerId: c.customer_id as string, cookId: c.cook_id as string | null, riderId: c.rider_id as string | null, types: c.report_types as string[], photoRefs: c.photo_refs as string[],
      inWindow: c.in_window as boolean, safety: c.safety as boolean, linkedTo: c.linked_to as string | null, evidence: c.evidence, decisions, replies, contests, settlements };
  }
  if (roles.includes('finance')) return link;
  if (c.customer_id === reader.account) return { id: c.id as string, day: c.day as string, types: c.report_types as string[], state, remedy: c.remedy as string | null, outcome: c.state === 'closed_refused' ? 'not_accepted' : c.remedy };
  if (c.cook_id === reader.account || c.rider_id === reader.account) {
    const replies = (await db(m6).query(`select text, photo_ref, at, late from m6.reply where case_id=$1 and account_id=$2 order by id`, [caseId, reader.account])).rows;
    const contest = (await db(m6).query(`select state, outcome from m6.contest where case_id=$1 and by_account=$2`, [caseId, reader.account])).rows[0] ?? null;
    return { id: c.id as string, day: c.day as string, state, decision: dec ? { cause: dec.cause as string, reason: dec.reason as string } : null, replies, contest };
  }
  return refuse();
}

/** Operations: the cases, newest first, with the state as it stands now (a decided case past its contest period reads as final). Detail comes from getCase. */
export async function listCases(m6: M6Ctx, actor: string, f: { state?: string } = {}) {
  await allow(m6, actor, 'view', 'case', null);
  const rows = (await db(m6).query(`select * from m6.report_case order by created_at desc, id limit 200`)).rows;
  const out = [];
  for (const c of rows) {
    const state = await effState(m6, c);
    if (f.state && state !== f.state) continue;
    out.push({ id: c.id as string, day: c.day as string, types: c.report_types as string[], state, safety: c.safety as boolean, inWindow: c.in_window as boolean, remedy: c.remedy as string | null });
  }
  return out;
}
