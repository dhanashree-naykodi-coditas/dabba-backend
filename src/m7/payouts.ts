import { checkAccess } from '../m1/access.js';
import { accessRecord } from '../m1/audit.js';
import { Refused } from '../m1/context.js';
import { addDays, businessDay, weekdayIndex, WEEKDAY_NAMES } from '../platform/time.js';
import { balanceOf, db, financeAlert, need, now, post, record, tell, timeZone, type M7Ctx } from './core.js';

async function allow(m7: M7Ctx, actor: string, ref: string) {
  if (!(await checkAccess(m7.m3.ctx, actor, 'run', 'payout')).allow) {
    await accessRecord(db(m7), now(m7), 'refused_access', actor, ref, 'm7:run:payout');
    throw new Refused('not_authorised');
  }
}

/** Take pending deductions out of what a cook is owed, oldest first, never taking her below zero; what does not fit carries to the next payout (M7-FR-23). */
async function takeDeductions(m7: M7Ctx, cookId: string, available: number, runKey: string) {
  let room = Math.max(0, available), taken = 0;
  const pending = (await db(m7).query(`select id, case_id, remaining from m7.deduction where cook_id=$1 and state='pending' and remaining>0 order by id`, [cookId])).rows;
  for (const d of pending) {
    const take = Math.min(Number(d.remaining), room);
    if (take <= 0) continue;
    await post(m7, { postKey: `ded:${d.id}:${runKey}`, kind: 'deduction', accountType: 'cook', accountId: cookId, amount: -take, caseId: d.case_id, source: 'cook_caused', createdBy: 'M7:payout' });
    const left = Number(d.remaining) - take;
    await db(m7).query(`update m7.deduction set remaining=$2, state=$3, updated_at=$4 where id=$1`, [d.id, left, left === 0 ? 'applied' : 'pending', now(m7)]);
    room -= take; taken += take;
  }
  const carried = Number((await db(m7).query(`select coalesce(sum(remaining),0)::bigint as c from m7.deduction where cook_id=$1 and state='pending'`, [cookId])).rows[0].c);
  const held = Number((await db(m7).query(`select coalesce(sum(amount),0)::bigint as c from m7.deduction where cook_id=$1 and state='held'`, [cookId])).rows[0].c);
  return { taken, carried, held };
}

/** Pay a cook through the gateway. A failure is kept and retried, and finance is told (M7-FR-23). The payout entry is booked only when the money has gone. */
async function pay(m7: M7Ctx, payoutId: string, cookId: string, amount: number) {
  const key = `payout:${payoutId}`;
  const g = await m7.gateway.payout({ key, cookId, amount });
  if (!g.ok) {
    await db(m7).query(`update m7.payout set state='failed', attempts=attempts+1 where id=$1`, [payoutId]);
    await financeAlert(m7, 'payout_failed', cookId, `payout-failed:${payoutId}:${now(m7).getTime()}`);
    return false;
  }
  const e = await post(m7, { postKey: key, kind: 'payout', accountType: 'cook', accountId: cookId, amount: -amount, source: 'weekly_payout', createdBy: 'M7:payout' });
  await db(m7).query(`update m7.payout set state='paid', attempts=attempts+1, entry_id=$2 where id=$1`, [payoutId, e.id]);
  await tell(m7, 'payout_paid', cookId, { amount: amount / 100 }, `payout-notice:${payoutId}`);
  return true;
}

/**
 * The weekly payout run on the payout day (M7-FR-09, AC-M7-09): per cook, earnings plus exception payments minus cook-caused deductions. A deduction under contest is
 * held, not taken, and shown as held. Below the minimum, or when deductions use it all, the amount carries forward. A value that is not set stops the run with an alert.
 * A second run for the same week pays nobody twice.
 */
export async function runWeeklyPayout(m7: M7Ctx, actor: string, o: { day?: string } = {}) {
  await allow(m7, actor, 'run');
  const tz = await timeZone(m7);
  const day = o.day ?? businessDay(now(m7), tz);
  const payoutDays = await need<string[]>(m7, 'm7.payout_day');
  const min = await need<{ minor: number }>(m7, 'm7.min_payout');
  await need(m7, 'm7.payout_deductions');
  if (!payoutDays.includes(WEEKDAY_NAMES[weekdayIndex(day)])) throw new Refused('not_payout_day');
  const weekEnd = addDays(day, -1), at = now(m7);
  const run = (await db(m7).query(`insert into m7.payout_run(week_end,run_by,run_at,totals) values ($1,$2,$3,'{}') on conflict (week_end) do nothing returning id`, [weekEnd, actor, at])).rows[0];
  if (!run) return { repeat: true, runId: (await db(m7).query(`select id from m7.payout_run where week_end=$1`, [weekEnd])).rows[0].id as string };
  const cooks = (await db(m7).query(
    `select account_id as c from m7.entry where account_type='cook' union select cook_id from m7.deduction where state in ('pending','held') order by 1`)).rows.map((r) => r.c as string);
  const totals = { paid: 0, carried: 0, failed: 0, cooks: 0 };
  for (const cookId of cooks) {
    const future = Number((await db(m7).query(`select coalesce(sum(amount),0)::bigint as f from m7.earning where cook_id=$1 and day>$2`, [cookId, weekEnd])).rows[0].f);
    const lastPayout = Number((await db(m7).query(`select coalesce(max(id),0) as m from m7.entry where account_type='cook' and account_id=$1 and kind='payout'`, [cookId])).rows[0].m);
    const lines = (await db(m7).query(
      `select e.id, e.kind, e.amount::bigint as amount, e.meal_day_id, e.case_id, e.note from m7.entry e left join m7.earning w on w.entry_id=e.id
       where e.account_type='cook' and e.account_id=$1 and e.id>$2 and e.kind in ('earning','exception_payment') and (w.day is null or w.day<=$3) order by e.id`, [cookId, lastPayout, weekEnd])).rows;
    const earnings = lines.filter((l) => l.kind === 'earning').reduce((s, l) => s + Number(l.amount), 0);
    const exceptions = lines.filter((l) => l.kind === 'exception_payment').reduce((s, l) => s + Number(l.amount), 0);
    const available = (await balanceOf(m7, 'cook', cookId)) - future;
    const d = await takeDeductions(m7, cookId, available, run.id);
    const net = available - d.taken;
    const detail = [...lines.map((l) => ({ kind: l.kind, amount: Number(l.amount), mealDayId: l.meal_day_id })), ...(d.taken ? [{ kind: 'deduction', amount: -d.taken }] : [])];
    const p = (await db(m7).query(
      `insert into m7.payout(run_id,cook_id,week_end,earnings,exception_payments,deductions,held,carried,amount,state,lines,created_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending',$10,$11) returning id`,
      [run.id, cookId, weekEnd, earnings, exceptions, d.taken, d.held, d.carried, Math.max(0, net), JSON.stringify(detail), at])).rows[0];
    totals.cooks++;
    if (net <= 0 || net < min.minor) { await db(m7).query(`update m7.payout set state='carried' where id=$1`, [p.id]); totals.carried++; continue; }
    if (await pay(m7, p.id, cookId, net)) totals.paid++; else totals.failed++;
  }
  await db(m7).query(`update m7.payout_run set totals=$2 where id=$1`, [run.id, JSON.stringify(totals)]);
  return { repeat: false, runId: run.id as string, ...totals };
}

/** Payouts that failed are tried again; finance is alerted again if they still fail. */
export async function retryFailedPayouts(m7: M7Ctx, actor: string) {
  await allow(m7, actor, 'retry');
  const rows = (await db(m7).query(`select id, cook_id, amount from m7.payout where state='failed' order by created_at`)).rows;
  let paid = 0;
  for (const r of rows) if (await pay(m7, r.id, r.cook_id, Number(r.amount))) paid++;
  return { paid, waiting: rows.length - paid };
}

/**
 * A cook leaves: what she is owed is paid after deductions; a claim the platform cannot take from her is recorded as a debt for finance, a negative entry on her account (M7-FR-23).
 * A deduction still held for a contest stays held until the lead decides.
 */
export async function settleLeavingCook(m7: M7Ctx, actor: string, cookId: string) {
  await allow(m7, actor, cookId);
  const at = now(m7), stamp = `leave:${cookId}:${at.getTime()}`;
  const available = await balanceOf(m7, 'cook', cookId);
  const d = await takeDeductions(m7, cookId, available, stamp);
  let debt = 0;
  if (d.carried > 0) {
    debt = d.carried;
    await post(m7, { postKey: `debt:${stamp}`, kind: 'adjustment', accountType: 'cook', accountId: cookId, amount: -debt, source: 'unpaid_claim', createdBy: actor, note: 'debt' });
    await db(m7).query(`update m7.deduction set state='applied', remaining=0, updated_at=$2 where cook_id=$1 and state='pending'`, [cookId, at]);
    await financeAlert(m7, 'cook_debt', cookId, `debt:${stamp}`);
  }
  const net = available - d.taken;
  let paid = 0;
  if (net > 0) {
    const run = (await db(m7).query(`insert into m7.payout_run(week_end,run_by,run_at,totals) values ($1,$2,$3,'{}') on conflict (week_end) do update set week_end=m7.payout_run.week_end returning id`, [addDays(businessDay(at, await timeZone(m7)), -1), actor, at])).rows[0];
    const p = (await db(m7).query(`insert into m7.payout(run_id,cook_id,week_end,earnings,exception_payments,deductions,held,carried,amount,state,lines,created_at) values ($1,$2,$3,0,0,$4,$5,$6,$7,'pending','[]',$8) on conflict (run_id,cook_id) do nothing returning id`,
      [run.id, cookId, addDays(businessDay(at, await timeZone(m7)), -1), d.taken, d.held, debt, net, at])).rows[0];
    if (p && (await pay(m7, p.id, cookId, net))) paid = net;
  }
  await db(m7).tx(async (q) => record(q, at, 'cook', cookId, actor, 'settled', null, { paid, debt }));
  return { paid, debt };
}
