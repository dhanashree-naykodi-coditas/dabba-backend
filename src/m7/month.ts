import { checkAccess } from '../m1/access.js';
import { accessRecord } from '../m1/audit.js';
import { Refused } from '../m1/context.js';
import { getDeliveryRecord } from '../m5/views.js';
import { db, M7, monthOf, now, record, type M7Ctx } from './core.js';

async function allow(m7: M7Ctx, actor: string, action: string, info: string, ref: string) {
  if (!(await checkAccess(m7.m3.ctx, actor, action, info)).allow) {
    await accessRecord(db(m7), now(m7), 'refused_access', actor, ref, `m7:${action}:${info}`);
    throw new Refused('not_authorised');
  }
}

const monthEntries = async (m7: M7Ctx, month: string) =>
  (await db(m7).query(`select id, kind, account_type, account_id, amount::bigint as amount, currency, credit_kind, month, orig_month, meal_day_id, case_id, note, created_at from m7.entry where month=$1 order by id`, [month])).rows
    .map((r) => ({ ...r, amount: Number(r.amount) }));

/** The total of each category for a month, computed from the entries only (M7-FR-11). The held deductions are the contested amounts not yet taken. */
function totalsOf(rows: { kind: string; amount: number; credit_kind: string | null }[], held: number) {
  const sum = (f: (r: (typeof rows)[number]) => boolean) => rows.filter(f).reduce((s, r) => s + r.amount, 0);
  return {
    advances: sum((r) => r.kind === 'advance'), charges: -sum((r) => r.kind === 'charge'), refunds: -sum((r) => r.kind === 'refund'),
    compensationCredits: sum((r) => r.kind === 'credit' && r.credit_kind === 'compensation'), cookEarnings: sum((r) => r.kind === 'earning'),
    exceptionPayments: sum((r) => r.kind === 'exception_payment'), platformCosts: sum((r) => r.kind === 'platform_cost'),
    cookPayouts: -sum((r) => r.kind === 'payout'), deductions: -sum((r) => r.kind === 'deduction'), heldDeductions: held,
  };
}

/**
 * Every difference that does not reconcile (M7-FR-11): a meal M5 shows as received that was neither charged nor excused, and a charge with no received meal behind it.
 * Both sides are read from their own owner (M5's record, M7's own entries).
 */
async function differences(m7: M7Ctx, month: string) {
  const out: { kind: string; mealDayId: string; detail: string }[] = [];
  const meals = (await db(m7).query(`select meal_day_id, state from m7.meal where to_char(day,'YYYY-MM')=$1`, [month])).rows;
  for (const m of meals) {
    const received = (await getDeliveryRecord(m7.m5, M7, { mealDayId: m.meal_day_id })).some((t) => t.received);
    if (received && m.state === 'pending') out.push({ kind: 'received_not_charged', mealDayId: m.meal_day_id, detail: 'M5 shows it received; M7 has not charged it' });
    if (!received && m.state === 'charged') out.push({ kind: 'charged_not_received', mealDayId: m.meal_day_id, detail: 'M7 charged it; M5 shows no received meal' });
  }
  return out;
}

const heldNow = async (m7: M7Ctx) => Number((await db(m7).query(`select coalesce(sum(amount),0)::bigint as h from m7.deduction where state='held'`)).rows[0].h);

/** A finance user reads a month's totals, the differences and the entries that arrived late from a closed month (M7-FR-11, M7-FR-16). */
export async function getMonthView(m7: M7Ctx, actor: string, month: string) {
  await allow(m7, actor, 'view', 'ledger', month);
  const rows = await monthEntries(m7, month);
  const closed = (await db(m7).query(`select closed_by, closed_at from m7.month_close where month=$1`, [month])).rows[0] ?? null;
  return { month, closed, totals: totalsOf(rows, await heldNow(m7)), differences: await differences(m7, month),
    lateEntries: rows.filter((r) => r.orig_month).map((r) => ({ id: Number(r.id), kind: r.kind, amount: r.amount, belongsTo: r.orig_month as string })) };
}

/**
 * The lead or an administrator closes a month (M7-FR-24). A closed month is never changed: a late entry for it is posted in the open month with a note and
 * shown in the next close. The month must be over.
 */
export async function closeMonth(m7: M7Ctx, actor: string, month: string) {
  await allow(m7, actor, 'close', 'month', month);
  if (month >= (await monthOf(m7, now(m7)))) throw new Refused('month_not_ended');
  if ((await db(m7).query(`select 1 from m7.month_close where month=$1`, [month])).rows.length) throw new Refused('already_closed');
  const view = await getMonthView(m7, actor, month), at = now(m7);
  await db(m7).tx(async (q) => {
    await q.query(`insert into m7.month_close(month,closed_by,closed_at,totals,differences) values ($1,$2,$3,$4,$5)`, [month, actor, at, JSON.stringify(view.totals), JSON.stringify(view.differences)]);
    await record(q, at, 'month', month, actor, 'closed', null, view.totals);
  });
  return { month, totals: view.totals, differences: view.differences };
}

/** The same entries as a spreadsheet file (CSV); its totals are the view's totals (M7-FR-25). */
export async function exportMonth(m7: M7Ctx, actor: string, month: string) {
  await allow(m7, actor, 'view', 'ledger', month);
  const rows = await monthEntries(m7, month);
  const head = 'id,kind,account_type,account_id,amount,currency,credit_kind,month,belongs_to,meal_day_id,case_id,note';
  const csv = [head, ...rows.map((r) => [r.id, r.kind, r.account_type, r.account_id ?? '', r.amount, r.currency, r.credit_kind ?? '', r.month, r.orig_month ?? '', r.meal_day_id ?? '', r.case_id ?? '', (r.note ?? '').replace(/[,\n]/g, ' ')].join(','))].join('\n');
  return { csv, totals: totalsOf(rows, await heldNow(m7)), rows: rows.length };
}
