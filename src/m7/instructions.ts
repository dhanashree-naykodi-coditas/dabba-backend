import { Refused } from '../m1/context.js';
import { mealDayInfo } from '../m2/views.js';
import type { M7Message, M7Port } from '../m6/core.js';
import { currency, db, financeAlert, M7, need, now, post, record, reverse, tell, type M7Ctx } from './core.js';
import { ensureMeal, notCharge } from './meals.js';

/**
 * What M6 tells M7 (M7-FR-14, M7-BR-03): an instruction with an action key, never an amount. M7 reads the values from M1, computes the amount and applies it once;
 * the same key answered a second time returns the first result. A failure (a value not set) stores nothing, so M6 sends it again.
 */
export async function receiveInstruction(m7: M7Ctx, msg: M7Message) {
  const seen = (await db(m7).query(`select result from m7.instruction where action_key=$1`, [msg.key])).rows[0];
  if (seen) return { ...seen.result, repeat: true };
  const result = await apply(m7, msg);
  await db(m7).query(`insert into m7.instruction(action_key,from_module,type,payload,result,at) values ($1,'M6',$2,$3,$4,$5) on conflict do nothing`, [msg.key, msg.kind, JSON.stringify(msg.payload), JSON.stringify(result), now(m7)]);
  return { ...result, repeat: false };
}

async function apply(m7: M7Ctx, msg: M7Message): Promise<Record<string, unknown>> {
  const p = msg.payload as any;
  switch (msg.kind) {
    case 'remedy': return remedy(m7, msg.caseId!, p);
    case 'bearer': return bearer(m7, msg.caseId!, p);
    case 'hold': return hold(m7, msg.caseId!, true);
    case 'release': return release(m7, msg.caseId!, !!p.deduct);
    case 'exception': return exception(m7, msg.key, p);
  }
  throw new Refused('unknown_instruction');
}

/** The remedy for a customer's report, once per meal day (M7-BR-05): not charged, a fixed credit, or (replacement) nothing more, since the day is charged once. */
async function remedy(m7: M7Ctx, caseId: string, p: { mealDayId: string; customerId: string; remedy: string }) {
  const m = await ensureMeal(m7, p.mealDayId);
  if (m.remedy) return { applied: false, reason: 'meal_day_already_remedied' };
  if (p.remedy === 'not_charged_credited' || p.remedy === 'not_charged') { await notCharge(m7, p.mealDayId, p.remedy); return { applied: true, remedy: p.remedy }; }
  if (p.remedy === 'late_credit') {
    const amt = await need<{ minor: number }>(m7, 'm7.late_credit');
    await post(m7, { postKey: `credit:${caseId}`, kind: 'credit', accountType: 'customer', accountId: p.customerId, amount: amt.minor, creditKind: 'compensation', mealDayId: p.mealDayId, caseId, source: 'late_credit', createdBy: 'M6' });
    await db(m7).query(`update m7.meal set remedy='late_credit', updated_at=$2 where meal_day_id=$1`, [p.mealDayId, now(m7)]);
    return { applied: true, remedy: p.remedy };
  }
  await db(m7).query(`update m7.meal set remedy='replacement', updated_at=$2 where meal_day_id=$1`, [p.mealDayId, now(m7)]); // charged once; the replacement cook earns on delivery
  return { applied: true, remedy: p.remedy };
}

/** The amount of a cook-caused deduction or a platform-paid cost, by the value in M1: the meal's own charge, or a fixed amount (working assumption). */
async function costOf(m7: M7Ctx, meal: { charge_amount: unknown }) {
  const v = await need<{ basis: 'meal_charge' | 'fixed'; fixed?: { minor: number } }>(m7, 'm7.payout_deductions');
  return v.basis === 'fixed' ? Number(v.fixed?.minor ?? 0) : Number(meal.charge_amount);
}

/**
 * After M6 decides a cause: cook-caused is a deduction from her payout, platform- and rider-caused is a platform-paid cost, customer-caused gives nothing (M7-FR-10).
 * A changed decision reverses what was posted and posts the new one; an amount now owed after a payout comes out of the next payout (M7-EC-07).
 */
async function bearer(m7: M7Ctx, caseId: string, p: { mealDayId: string; bearer: 'cook' | 'platform' | 'nobody'; cookId: string | null; decisionId: number }) {
  const m = await ensureMeal(m7, p.mealDayId);
  const cur = (await db(m7).query(`select * from m7.case_cost where case_id=$1`, [caseId])).rows[0];
  if (cur?.bearer === p.bearer) return { applied: false, reason: 'unchanged' };
  const amount = p.bearer === 'nobody' ? 0 : await costOf(m7, m);
  const at = now(m7);
  if (cur) { // undo the earlier decision
    if (cur.bearer === 'platform' && cur.platform_entry) await reverse(m7, Number(cur.platform_entry), 'decision_changed', 'M6');
    if (cur.bearer === 'cook') {
      const d = (await db(m7).query(`select * from m7.deduction where case_id=$1`, [caseId])).rows[0];
      if (d && d.state === 'applied') { // already taken: give it back through the next payout
        const taken = (await db(m7).query(`select id from m7.entry where case_id=$1 and kind='deduction' and reverses is null`, [caseId])).rows;
        for (const e of taken) await reverse(m7, Number(e.id), 'decision_changed', 'M6');
      }
      if (d) await db(m7).query(`update m7.deduction set state='released', remaining=0, updated_at=$2 where case_id=$1`, [caseId, at]);
    }
  }
  let platformEntry: number | null = null;
  if (p.bearer === 'platform') platformEntry = (await post(m7, { postKey: `platform-cost:${caseId}:${p.decisionId}`, kind: 'platform_cost', accountType: 'platform', accountId: null, amount, mealDayId: p.mealDayId, caseId, decisionId: p.decisionId, source: 'cost_bearer', createdBy: 'M6' })).id;
  if (p.bearer === 'cook') {
    if (!p.cookId) throw new Refused('no_cook');
    await db(m7).query(
      `insert into m7.deduction(case_id,cook_id,amount,remaining,state,created_at,updated_at) values ($1,$2,$3,$3,'pending',$4,$4)
       on conflict (case_id) do update set state='pending', amount=$3, remaining=$3, updated_at=$4`, [caseId, p.cookId, amount, at]);
  }
  await db(m7).tx(async (q) => {
    await q.query(
      `insert into m7.case_cost(case_id,meal_day_id,cook_id,bearer,amount,platform_entry,decision_id,updated_at) values ($1,$2,$3,$4,$5,$6,$7,$8)
       on conflict (case_id) do update set bearer=$4, amount=$5, platform_entry=$6, decision_id=$7, updated_at=$8`, [caseId, p.mealDayId, p.cookId, p.bearer, amount, platformEntry, p.decisionId, at]);
    await record(q, at, 'case_cost', caseId, 'M6', 'bearer', cur?.bearer ?? null, p.bearer);
  });
  return { applied: true, bearer: p.bearer, amount };
}

/** A contested deduction is held: not taken from a payout until the lead decides (M7-BR-04). */
async function hold(m7: M7Ctx, caseId: string, on: boolean) {
  const r = await db(m7).query(`update m7.deduction set state=$2, updated_at=$3 where case_id=$1 and state=$4 returning cook_id`, [caseId, on ? 'held' : 'pending', now(m7), on ? 'pending' : 'held']);
  if (r.rows[0]) await tell(m7, 'deduction_held', r.rows[0].cook_id, {}, `held-notice:${caseId}`);
  return { applied: r.rows.length > 0, state: on ? 'held' : 'pending' };
}
/** The lead decided: the held deduction is taken at the next payout (upheld) or released (changed). */
async function release(m7: M7Ctx, caseId: string, deduct: boolean) {
  const r = await db(m7).query(`update m7.deduction set state=$2, remaining=case when $2='released' then 0 else remaining end, updated_at=$3 where case_id=$1 and state='held' returning 1`,
    [caseId, deduct ? 'pending' : 'released', now(m7)]);
  return { applied: r.rows.length > 0, deduct };
}

/** An approved late-cancellation exception: the meal is not charged and the cook is paid the set amount, a platform-paid cost; she earns nothing else for that meal (M7-FR-07). */
async function exception(m7: M7Ctx, key: string, p: { subscriptionId: string; day: string }) {
  const meal = await mealDayInfo(m7.m2, M7, { subscriptionId: p.subscriptionId, day: p.day });
  if (!meal) throw new Refused('no_meal_day');
  const pay = await need<{ minor: number }>(m7, 'm6.exception_payment');
  await notCharge(m7, meal.mealDayId, 'exception');
  await post(m7, { postKey: `exception-pay:${key}`, kind: 'exception_payment', accountType: 'cook', accountId: meal.cookId, amount: pay.minor, mealDayId: meal.mealDayId, source: 'exception', createdBy: 'M6', actionKey: key });
  await post(m7, { postKey: `exception-cost:${key}`, kind: 'platform_cost', accountType: 'platform', accountId: null, amount: pay.minor, mealDayId: meal.mealDayId, source: 'exception', createdBy: 'M6', actionKey: key });
  return { applied: true, cookId: meal.cookId, paid: pay.minor };
}

/** M6's door to M7 (the interface M6 already uses): the real M7 instead of the local stand-in. */
export class RealM7 implements M7Port {
  constructor(private m7: M7Ctx) {}
  receive(msg: M7Message) { return receiveInstruction(this.m7, msg).then(() => undefined); }
  async creditTotal(customerId: string, month: string) {
    return Number((await db(this.m7).query(`select coalesce(sum(amount),0)::bigint as t from m7.entry where account_type='customer' and account_id=$1 and kind='credit' and credit_kind='compensation' and month=$2`, [customerId, month])).rows[0].t);
  }
}
void currency; void financeAlert; void hold;
