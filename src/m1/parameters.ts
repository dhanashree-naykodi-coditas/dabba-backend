import type { Q } from '../platform/db.js';
import { emit } from '../platform/events.js';
import { accessRecord, changeRecord } from './audit.js';
import { checkAccess } from './access.js';
import { PARAMETER_DEFINITIONS, type Kind } from './definitions.js';
import { Refused, type Ctx } from './context.js';

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const isInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;
const isAmount = (v: any) => !!v && typeof v === 'object' && isInt(v.minor) && /^[A-Z]{3}$/.test(v.currency ?? '');
const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

/** The kind of a value is checked when it is saved (W4). */
export function validKind(kind: Kind, v: any): boolean {
  switch (kind) {
    case 'time_of_day': return typeof v === 'string' && HHMM.test(v);
    case 'cutoff': return !!v && typeof v === 'object' && HHMM.test(v.time ?? '') && isInt(v.days_before);
    case 'minutes': case 'whole_number': return isInt(v);
    case 'hours': return typeof v === 'number' && v >= 0;
    case 'day_list': return Array.isArray(v) && v.length > 0 && new Set(v).size === v.length && v.every((x) => DAYS.includes(x));
    case 'amount': return isAmount(v);
    case 'text': return typeof v === 'string' && v.trim() !== '';
    case 'text_list': return Array.isArray(v) && v.every((x) => typeof x === 'string' && x.trim() !== '');
    case 'timezone': try { new Intl.DateTimeFormat('en', { timeZone: v }); return typeof v === 'string'; } catch { return false; }
    case 'currency': return typeof v === 'string' && /^[A-Z]{3}$/.test(v);
    case 'plan_list': return Array.isArray(v) && v.every((p) => p && typeof p.name === 'string' && isAmount(p.price));
    case 'structured': return v !== null && typeof v === 'object';
  }
}

/** Registers every parameter, each "not set" until the owner sets it (M1-FR-020). Safe to repeat. */
export async function ensureParameterDefinitions(ctx: Ctx) {
  for (const p of PARAMETER_DEFINITIONS) {
    await ctx.db.query(
      `insert into m1.parameter(name,description,kind,owner_module,money_related) values ($1,$2,$3,$4,$5)
       on conflict (name) do update set description=excluded.description, kind=excluded.kind,
         owner_module=excluded.owner_module, money_related=excluded.money_related`,
      [p.name, p.description, p.kind, p.owner, !!p.money]);
  }
}

export type ParameterAnswer = { name: string; set: false } | { name: string; set: true; value: unknown; effectiveFrom: Date };

/** W5. "As of" = the date of the booking, case or alert being processed (M1-FR-018). Never returns a default. */
export async function getParameter(ctx: Ctx, name: string, asOf?: Date): Promise<ParameterAnswer> {
  const now = ctx.clock.now();
  const known = await ctx.db.query(`select 1 from m1.parameter where name=$1`, [name]);
  if (!known.rows.length) throw new Refused(`unknown_parameter:${name}`);
  const r = await ctx.db.query(
    `select value, effective_from from m1.parameter_value where parameter=$1 and state='approved' and effective_from<=$2
     order by effective_from desc limit 1`, [name, asOf ?? now]);
  if (!r.rows.length) {
    // AC-M1-23: no default; operations is alerted (event to M6, once per day per parameter).
    await emit(ctx.db, `parameter-not-set:${name}:${now.toISOString().slice(0, 10)}`, 'ParameterNotSet', { parameter: name }, now);
    return { name, set: false };
  }
  return { name, set: true, value: r.rows[0].value, effectiveFrom: r.rows[0].effective_from };
}

async function refuse(ctx: Ctx, actor: string, ref: string, why: string): Promise<never> {
  await accessRecord(ctx.db, ctx.clock.now(), 'refused_change', actor, ref, why);
  throw new Refused(why);
}

async function recordValue(q: Q, now: Date, actor: string, name: string, id: string, value: unknown, effectiveFrom: Date) {
  const old = (await q.query(
    `select value from m1.parameter_value where parameter=$1 and state='approved' and effective_from<=$2 and id<>$3
     order by effective_from desc limit 1`, [name, effectiveFrom, id])).rows[0];
  await changeRecord(q, now, 'parameter_value_set', actor, name, old ? old.value : null, { value, effective_from: effectiveFrom });
}

export async function proposeParameterValue(ctx: Ctx, actor: string, name: string, value: unknown, effectiveFrom: Date) {
  const now = ctx.clock.now();
  const d = await checkAccess(ctx, actor, 'propose', 'parameter');
  if (!d.allow) return refuse(ctx, actor, name, 'not_authorised');
  const def = (await ctx.db.query(`select kind, money_related from m1.parameter where name=$1`, [name])).rows[0];
  if (!def) throw new Refused(`unknown_parameter:${name}`);
  if (!validKind(def.kind, value)) return refuse(ctx, actor, name, 'wrong_kind');
  if (effectiveFrom < now) return refuse(ctx, actor, name, 'start_in_past');

  return ctx.db.tx(async (q) => {
    const ex = (await q.query(
      `select id, value, proposed_by, state from m1.parameter_value where parameter=$1 and effective_from=$2 for update`,
      [name, effectiveFrom])).rows[0];
    if (ex) {
      // Same request twice = same result (idempotent); a different value for the same start is a conflict.
      if (ex.proposed_by === actor && JSON.stringify(ex.value) === JSON.stringify(value)) return { id: ex.id as string, state: ex.state as string };
      throw new Refused('conflict');
    }
    const state = def.money_related ? 'pending' : 'approved';
    const id = (await q.query(
      `insert into m1.parameter_value(parameter,value,effective_from,proposed_by,set_at,state) values ($1,$2,$3,$4,$5,$6) returning id`,
      [name, JSON.stringify(value), effectiveFrom, actor, now, state])).rows[0].id as string;
    if (state === 'approved') await recordValue(q, now, actor, name, id, value, effectiveFrom);
    return { id, state };
  });
}

export async function approveParameterValue(ctx: Ctx, actor: string, valueId: string) {
  const now = ctx.clock.now();
  const d = await checkAccess(ctx, actor, 'approve', 'parameter');
  if (!d.allow) return refuse(ctx, actor, valueId, 'not_authorised');
  try { return await approveInTx(ctx, actor, valueId, now); } catch (e: any) {
    // recorded outside the transaction so the record survives the refusal
    if (e.code === 'self_approval') await accessRecord(ctx.db, now, 'separation_refused', actor, valueId, 'self_approval');
    throw e;
  }
}

function approveInTx(ctx: Ctx, actor: string, valueId: string, now: Date) {
  return ctx.db.tx(async (q) => {
    const row = (await q.query(`select * from m1.parameter_value where id=$1 for update`, [valueId])).rows[0];
    if (!row) throw new Refused('no_such_change');
    if (row.state === 'approved') {
      if (row.approved_by === actor) return { done: true };
      throw new Refused('already_approved');
    }
    if (row.proposed_by === actor) throw new Refused('self_approval');
    await q.query(`update m1.parameter_value set state='approved', approved_by=$2 where id=$1`, [valueId, actor]);
    await recordValue(q, now, actor, row.parameter, valueId, row.value, row.effective_from);
    return { done: true };
  });
}

/** Staff read every parameter: what it is, whether it has a value now, and values waiting for a second approver. Nothing is filled in by default. */
export async function listParameters(ctx: Ctx, actor: string) {
  if (!(await checkAccess(ctx, actor, 'view', 'parameter')).allow) throw new Refused('not_authorised');
  const now = ctx.clock.now();
  const defs = (await ctx.db.query(`select name, description, kind, owner_module, money_related from m1.parameter order by owner_module, name`)).rows;
  const vals = (await ctx.db.query(`select id, parameter, value, effective_from, state, proposed_by from m1.parameter_value order by effective_from`)).rows;
  return defs.map((d) => {
    const mine = vals.filter((v) => v.parameter === d.name);
    const cur = [...mine].reverse().find((v) => v.state === 'approved' && v.effective_from <= now);
    return { name: d.name as string, description: d.description as string, kind: d.kind as string, owner: d.owner_module as string, moneyRelated: d.money_related as boolean,
      current: cur ? { value: cur.value, from: cur.effective_from as Date } : null,
      upcoming: mine.filter((v) => v.effective_from > now || v.state === 'pending').map((v) => ({ id: v.id as string, value: v.value, from: v.effective_from as Date, state: v.state as string, proposedBy: v.proposed_by as string })) };
  });
}
