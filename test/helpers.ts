import { Db } from '../src/platform/db.js';
import { runMigrations } from '../src/platform/migrate.js';
import { FakeClock } from '../src/platform/clock.js';
import { createApp } from '../src/app.js';
import { parameters, roles, signin } from '../src/m1/index.js';
import type { LocalChannels } from '../src/m8/channels.js';
import type { M8Ctx } from '../src/m8/context.js';
import type { M4Ctx } from '../src/m4/core.js';
import type { M5Ctx } from '../src/m5/core.js';
import { LocalM7, type M6Ctx } from '../src/m6/core.js';
import type { M7Ctx } from '../src/m7/core.js';
import type { M2Ctx, M4Port } from '../src/m2/support.js';
import type { AllocationView, CustomerView, M3Ctx } from '../src/m3/support.js';
import type { Ctx } from '../src/m1/context.js';
import type { AssignmentResolver } from '../src/platform/ports.js';
import type { Role } from '../src/m1/roles.js';

export const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://dabba@localhost:54329/dabba_test';
export const T0 = '2026-03-02T06:00:00Z';

export interface World { ctx: Ctx; clock: FakeClock; assigned: Set<string>; m8: M8Ctx; m3: M3Ctx; m2: M2Ctx; m4: M4Ctx; m5: M5Ctx; m6: M6Ctx; m7: M7Ctx; channels: LocalChannels }

let db: Db | undefined;

/** Fresh schema per call. Test values only; never copied into real configuration. */
export async function freshWorld(o: { allocations?: AllocationView; customers?: CustomerView; m4?: M4Port; realM4?: boolean; pickups?: import('../src/m4/core.js').PickupView; localM7?: boolean } = {}): Promise<World> {
  db ??= new Db(TEST_DB);
  await db.query('drop schema if exists m1, m2, m3, m4, m5, m6, m7, m8, platform cascade');
  await runMigrations(db);
  const clock = new FakeClock(new Date(T0));
  const assigned = new Set<string>();
  const assignments: AssignmentResolver = { isAssigned: async (a, s, i) => assigned.has(`${a}|${s}|${i}`) };
  const { localM7, ...rest } = o;
  const app = createApp({ env: 'local', databaseUrl: TEST_DB, sessionSecret: 'test-secret' }, { clock, assignments, db, ...rest, localM4: !o.realM4, ...(localM7 ? { m7: new LocalM7() } : {}) });
  const ctx = app.ctx;
  await parameters.ensureParameterDefinitions(ctx);
  return { ctx, clock, assigned, m8: app.m8, m3: app.m3, m2: app.m2, m4: app.m4, m5: app.m5, m6: app.m6, m7: app.m7, channels: app.channels as LocalChannels };
}
export const closeDb = () => db?.end();

/** A parameter value labelled test, set directly (bootstrap only; real changes go through ProposeParameterValue). */
export async function setTestValue(ctx: Ctx, name: string, value: unknown, from = ctx.clock.now()) {
  const id = '00000000-0000-0000-0000-000000000001';
  await ctx.db.query(
    `insert into m1.parameter_value(parameter,value,effective_from,proposed_by,set_at,state) values ($1,$2,$3,$4,$5,'approved')`,
    [name, JSON.stringify(value), from, id, ctx.clock.now()]);
}
export async function setSignInTestValues(ctx: Ctx, o: Partial<Record<string, number>> = {}) {
  const v = { 'm1.code_expiry_minutes': 10, 'm1.code_request_limit': 3, 'm1.failed_attempt_limit': 3, 'm1.block_window_minutes': 15, 'm1.ops_idle_minutes': 30, ...o };
  for (const [k, x] of Object.entries(v)) await setTestValue(ctx, k, x);
}

let n = 0;
/** Account made directly (bootstrap, like the seed). Active, with the given roles. */
export async function makeAccount(ctx: Ctx, rs: Role[], name = 'Test') {
  n++;
  const id = (await ctx.db.query(
    `insert into m1.account(phone,email,display_name,language,status,created_at) values ($1,$2,$3,'en','active',$4) returning id`,
    [`+9199990${String(n).padStart(5, '0')}`, `t${n}@example.test`, `${name} ${n}`, ctx.clock.now()])).rows[0].id as string;
  for (const r of rs) await roles.grantRole(ctx.db, ctx.clock.now(), null, id, r);
  return id;
}

export const lastCode = async (ctx: Ctx, accountId: string) =>
  ((await ctx.db.query(`select body from m8.sink where account_id=$1 order by id desc limit 1`, [accountId])).rows[0].body as string).match(/\d{6}/)![0];

/** Full sign-in including the second step for staff. */
export async function signInAs(ctx: Ctx, accountId: string) {
  const a = (await ctx.db.query(`select phone from m1.account where id=$1`, [accountId])).rows[0];
  await signin.requestCode(ctx, a.phone);
  const s = await signin.verifyCode(ctx, a.phone, await lastCode(ctx, accountId));
  if (s.secondStepRequired) {
    const p = (await signin.authenticate(ctx, s.token))!;
    await signin.requestSecondStep(ctx, p);
    await signin.completeSecondStep(ctx, p, await lastCode(ctx, accountId));
  }
  return s.token;
}

export const rejects = async (p: Promise<unknown>, code: string) => {
  try { await p; } catch (e: any) { if (e.code === code) return; throw new Error(`expected ${code}, got ${e.code ?? e}`); }
  throw new Error(`expected refusal ${code}, but it succeeded`);
};

/** Test values for M8 (labelled test; the client has not chosen channels, limits or languages). */
export async function setM8TestValues(ctx: Ctx, o: Record<string, unknown> = {}) {
  const v: Record<string, unknown> = {
    'm8.escalation_before_meal_minutes': 60, 'm8.reminder_minutes': 10, 'm8.retry_limit': 2, 'm8.retry_wait_minutes': 5, 'm8.languages': ['en'], 'm8.default_language': 'en',
    'm8.channel_routes': {
      customer: { '*': ['push'] }, cook: { '*': ['push', 'sms'] }, rider: { '*': ['push', 'sms'] },
      operations: { '*': ['inbox', 'push'] }, lead: { '*': ['inbox', 'push'] }, administrator: { '*': ['inbox'] }, finance: { '*': ['inbox', 'email'] },
    }, ...o,
  };
  for (const [k, x] of Object.entries(v)) await setTestValue(ctx, k, x);
  await approveAllTemplatesForTest(ctx);
}
/** TEST approval of every safety and money template, so local runs can send them (the owner's approver is not named yet). */
export async function approveAllTemplatesForTest(ctx: Ctx) {
  const { CATALOGUE } = await import('../src/m8/catalog.js');
  for (const [t, v] of Object.entries(CATALOGUE)) if (v.needsApproval) await ctx.db.query(`insert into m8.template_approval(notice_type,approved_by,approved_at,note) values ($1,'test',$2,'test approval') on conflict do nothing`, [t, ctx.clock.now()]);
}

/** Test values for M3 (labelled test; the client has not set the zone, deadlines or areas). */
export async function setM3TestValues(ctx: Ctx, o: Record<string, unknown> = {}) {
  const v: Record<string, unknown> = {
    'platform.time_zone': 'Asia/Kolkata', 'platform.currency': 'INR',
    'm3.capacity_change_deadline': { time: '18:00', days_before: 1 },
    'm3.menu_change_deadline': { time: '18:00', days_before: 1 },
    'm3.menu_publication_deadline': { time: '12:00', days_before: 3 },
    'm3.unavailable_notice_hours': 12, 'platform.delivery_areas': ['north', 'south'],
    'platform.working_days': ['mon', 'tue', 'wed', 'thu', 'fri'], ...o,
  };
  for (const [k, x] of Object.entries(v)) await setTestValue(ctx, k, x);
}

/** Test values for M2 (labelled test; the client has not chosen the cutoff, plans, limits or trial rules). */
export async function setM2TestValues(ctx: Ctx, o: Record<string, unknown> = {}) {
  const v: Record<string, unknown> = {
    'm2.cutoff': { time: '18:00', days_before: 1 },
    'm2.customer_plans': [{ name: 'monthly', price: { minor: 300000, currency: 'INR' } }],
    'm2.max_pause_days': 7, 'm2.trial_days': 7, 'm2.trial_meals': 3, 'm2.report_photo_limit': 3, 'm4.room_hold_minutes': 30, ...o,
  };
  for (const [k, x] of Object.entries(v)) if (x !== undefined) await setTestValue(ctx, k, x);
}

/** Test values for M5, labelled test. The lunch deadline is 13:00 in the business time zone (07:30Z); not the client's. */
export async function setM5TestValues(ctx: Ctx, o: Record<string, unknown> = {}) {
  const v: Record<string, unknown> = {
    'lunch.deadline': '13:00', 'm5.late_minutes': 10, 'm5.early_warning_minutes': 60, 'm5.rider_assignment_lead_minutes': 90,
    'm5.max_clock_gap_minutes': 3, 'm5.retry_wait_minutes': 5, 'm5.steel_boxes_per_customer': 2,
    'm5.failed_delivery_reasons': ['customer_unreachable', 'wrong_address', 'office_closed', 'refused'], ...o,
  };
  for (const [k, x] of Object.entries(v)) if (x !== undefined) await setTestValue(ctx, k, x);
}

/** Test values for M6, labelled test: none of these is the client's value. */
export async function setM6TestValues(ctx: Ctx, o: Record<string, unknown> = {}) {
  const v: Record<string, unknown> = {
    'm6.reporting_window_hours': 24, 'm6.contest_period_hours': 48, 'm6.lead_target_hours': 12, 'm6.alert_response_minutes': 15,
    'm6.case_reply_hours': 4, 'm6.case_wait_hours': 6, 'm6.exception_limit': 2, 'm6.exception_reasons': ['illness', 'emergency'],
    'm6.credit_review_total': { minor: 50000, currency: 'INR' }, ...o,
  };
  for (const [k, x] of Object.entries(v)) if (x !== undefined) await setTestValue(ctx, k, x);
}

/** Test values for M7, labelled test: none of these is the client's value. Money in minor units. */
export async function setM7TestValues(ctx: Ctx, o: Record<string, unknown> = {}) {
  const v: Record<string, unknown> = {
    'm7.payout_day': ['mon'], 'm7.min_payout': { minor: 1000, currency: 'INR' }, 'm7.late_credit': { minor: 5000, currency: 'INR' },
    'm7.payout_deductions': { basis: 'meal_charge' }, 'm6.exception_payment': { minor: 8000, currency: 'INR' }, ...o,
  };
  for (const [k, x] of Object.entries(v)) if (x !== undefined) await setTestValue(ctx, k, x);
}
