import { Db } from '../src/platform/db.js';
import { runMigrations } from '../src/platform/migrate.js';
import { FakeClock } from '../src/platform/clock.js';
import { createApp } from '../src/app.js';
import { parameters, roles, signin } from '../src/m1/index.js';
import type { LocalChannels } from '../src/m8/channels.js';
import type { M8Ctx } from '../src/m8/context.js';
import type { Ctx } from '../src/m1/context.js';
import type { AssignmentResolver } from '../src/platform/ports.js';
import type { Role } from '../src/m1/roles.js';

export const TEST_DB = process.env.TEST_DATABASE_URL ?? 'postgres://dabba@localhost:54329/dabba_test';
export const T0 = '2026-03-02T06:00:00Z';

export interface World { ctx: Ctx; clock: FakeClock; assigned: Set<string>; m8: M8Ctx; channels: LocalChannels }

let db: Db | undefined;

/** Fresh schema per call. Test values only; never copied into real configuration. */
export async function freshWorld(): Promise<World> {
  db ??= new Db(TEST_DB);
  await db.query('drop schema if exists m1, m8, platform cascade');
  await runMigrations(db);
  const clock = new FakeClock(new Date(T0));
  const assigned = new Set<string>();
  const assignments: AssignmentResolver = { isAssigned: async (a, s, i) => assigned.has(`${a}|${s}|${i}`) };
  const app = createApp({ env: 'local', databaseUrl: TEST_DB, sessionSecret: 'test-secret' }, { clock, assignments, db });
  const ctx = app.ctx;
  await parameters.ensureParameterDefinitions(ctx);
  return { ctx, clock, assigned, m8: app.m8, channels: app.channels as LocalChannels };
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
    'm8.retry_limit': 2, 'm8.retry_wait_minutes': 5, 'm8.languages': ['en'], 'm8.default_language': 'en',
    'm8.channel_routes': {
      customer: { '*': ['push'] }, cook: { '*': ['push', 'sms'] }, rider: { '*': ['push', 'sms'] },
      operations: { '*': ['inbox', 'push'] }, lead: { '*': ['inbox', 'push'] }, administrator: { '*': ['inbox'] }, finance: { '*': ['inbox', 'email'] },
    }, ...o,
  };
  for (const [k, x] of Object.entries(v)) await setTestValue(ctx, k, x);
}
