// Fake data for local demos (docs: architecture/local-development.md section 3). Never run against real data.
import { loadConfig } from '../src/platform/config.js';
import { runMigrations } from '../src/platform/migrate.js';
import { accounts, parameters, roles } from '../src/m1/index.js';
import { createApp } from '../src/app.js';
import * as cooks from '../src/m3/cooks.js';
import * as riders from '../src/m5/riders.js';
import * as schedule from '../src/m3/schedule.js';

const config = loadConfig();
const app = createApp(config);
const { ctx } = app;
await runMigrations(ctx.db);
await parameters.ensureParameterDefinitions(ctx);

const now = ctx.clock.now();
const id = '00000000-0000-0000-0000-000000000001'; // labels these values as test values
for (const [name, value] of Object.entries({
  'm1.code_expiry_minutes': 10, 'm1.code_request_limit': 5, 'm1.failed_attempt_limit': 5,
  'm1.block_window_minutes': 15, 'm1.ops_idle_minutes': 30,
  'platform.time_zone': 'Asia/Kolkata', 'platform.currency': 'INR', 'platform.delivery_areas': ['north', 'south'],
  'platform.working_days': ['mon', 'tue', 'wed', 'thu', 'fri'], 'm3.unavailable_notice_hours': 12,
  'm3.capacity_change_deadline': { time: '18:00', days_before: 1 }, 'm3.menu_change_deadline': { time: '18:00', days_before: 1 },
  'm3.menu_publication_deadline': { time: '12:00', days_before: 3 },
  'm2.cutoff': { time: '18:00', days_before: 1 }, 'm2.customer_plans': [{ name: 'monthly', price: { minor: 300000, currency: 'INR' } }],
  'm2.max_pause_days': 7, 'm2.trial_days': 7, 'm2.trial_meals': 3, 'm2.report_photo_limit': 3, 'm4.room_hold_minutes': 30, 'm4.replacement_latest_time': '09:30', 'lunch.deadline': '13:00', 'm5.late_minutes': 10, 'm5.early_warning_minutes': 60, 'm5.rider_assignment_lead_minutes': 90, 'm5.max_clock_gap_minutes': 3, 'm5.retry_wait_minutes': 5, 'm5.steel_boxes_per_customer': 2, 'm5.failed_delivery_reasons': ['customer_unreachable', 'wrong_address', 'office_closed', 'refused'],
  'm6.reporting_window_hours': 24, 'm6.contest_period_hours': 48, 'm6.lead_target_hours': 12, 'm6.alert_response_minutes': 15, 'm6.case_reply_hours': 4, 'm6.case_wait_hours': 6, 'm6.exception_limit': 2, 'm6.exception_reasons': ['illness', 'emergency'], 'm6.credit_review_total': { minor: 50000, currency: 'INR' },
  'm7.payout_day': ['mon'], 'm7.min_payout': { minor: 1000, currency: 'INR' }, 'm7.late_credit': { minor: 5000, currency: 'INR' }, 'm7.payout_deductions': { basis: 'meal_charge' }, 'm6.exception_payment': { minor: 8000, currency: 'INR' },
  'm8.escalation_before_meal_minutes': 60, 'm8.reminder_minutes': 10, 'm8.retry_limit': 3, 'm8.retry_wait_minutes': 5, 'm8.languages': ['en'], 'm8.default_language': 'en',
  'm8.channel_routes': {
    customer: { '*': ['push'] }, cook: { '*': ['push', 'sms'] }, rider: { '*': ['push', 'sms'] },
    operations: { '*': ['inbox', 'push'] }, lead: { '*': ['inbox', 'push'] }, administrator: { '*': ['inbox'] }, finance: { '*': ['inbox', 'email'] },
  },
})) {
  await ctx.db.query(
    `insert into m1.parameter_value(parameter,value,effective_from,proposed_by,set_at,state) values ($1,$2,$3,$4,$3,'approved') on conflict do nothing`,
    [name, JSON.stringify(value), now, id]);
}

async function make(role: roles.Role, phone: string, name: string, extra: roles.Role[] = []) {
  const ex = await ctx.db.query(`select id from m1.account where phone=$1`, [phone]);
  if (ex.rows[0]) return ex.rows[0].id as string;
  const a = (await ctx.db.query(
    `insert into m1.account(phone,email,display_name,language,status,created_at) values ($1,$2,$3,'en','active',$4) returning id`,
    [phone, `${name.toLowerCase().replace(/\W+/g, '.')}@example.test`, `${name} (test)`, now])).rows[0].id as string;
  for (const r of [role, ...extra]) await roles.grantRole(ctx.db, now, null, a, r);
  return a;
}
const admin = await make('administrator', '+910000000001', 'Admin One');
await make('administrator', '+910000000002', 'Admin Two');
await make('operations', '+910000000003', 'Ops One');
await make('lead', '+910000000004', 'Lead One', ['operations']);
await make('finance', '+910000000005', 'Finance One');
await make('operations', '+910000000006', 'Admin And Ops', ['administrator']);
await make('customer', '+910000000011', 'Customer A');
await make('customer', '+910000000012', 'Customer B');
await make('rider', '+910000000031', 'Rider One');
for (const [t, v] of Object.entries((await import('../src/m8/catalog.js')).CATALOGUE)) if (v.needsApproval) await ctx.db.query(`insert into m8.template_approval(notice_type,approved_by,approved_at,note) values ($1,'seed',$2,'test approval') on conflict do nothing`, [t, now]);

// A cook ready for customers to find: checked, registered, active, with areas, diets, capacity and a price (fake). Safe to run again.
{
  const { m3 } = app;
  const opsId = (await ctx.db.query(`select id from m1.account where phone='+910000000003'`)).rows[0].id as string;
  const known = (await ctx.db.query(`select id from m1.account where phone='+910000000022'`)).rows[0];
  const cookId = known ? (known.id as string) : (await cooks.inviteCook(m3, opsId, { phone: '+910000000022', displayName: 'Cook 1 (test)' })).cookId;
  const today = ctx.clock.now().toISOString().slice(0, 10);
  const step = async (f: () => Promise<unknown>) => { try { await f(); } catch (e: any) { if (!['already_active', 'start_in_past', 'already_recorded'].includes(e.code)) console.log(`seed step skipped: ${e.code ?? e.message}`); } };
  await ctx.db.query(`update m1.account set status='active' where id=$1`, [cookId]);
  await step(() => cooks.updateProfile(m3, cookId, cookId, { kitchenArea: 'north', pickupDetails: 'Gate 2, ring the bell', pickupWindow: '11:00-11:30' }));
  await step(() => cooks.recordCookCheck(m3, opsId, cookId, 'phone call'));
  await step(() => cooks.recordRegistration(m3, opsId, cookId, 'FSSAI-TEST-0001'));
  await step(() => cooks.setCookStatus(m3, opsId, cookId, 'active', 'seed'));
  await step(() => cooks.assignDeliveryAreas(m3, opsId, cookId, ['north', 'south']));
  await step(() => cooks.declareDiets(m3, cookId, cookId, ['vegetarian', 'jain']));
  await step(() => schedule.setCapacity(m3, opsId, cookId, { value: 30, effectiveFrom: today }));
  await step(() => schedule.setPrice(m3, cookId, cookId, { minor: 12000, currency: 'INR', effectiveFrom: today }));
}

// A rider ready for assignment (fake): invited through M5 so she has a delivery profile, checked, active. Safe to run again.
{
  const { m5 } = app;
  const opsId = (await ctx.db.query(`select id from m1.account where phone='+910000000003'`)).rows[0].id as string;
  const known = (await ctx.db.query(`select id from m1.account where phone='+910000000032'`)).rows[0];
  if (!known) {
    const { riderId } = await riders.inviteRider(m5, opsId, { phone: '+910000000032', displayName: 'Rider 1 (test)' });
    await ctx.db.query(`update m1.account set status='active' where id=$1`, [riderId]);
    await riders.recordRiderCheck(m5, opsId, riderId, 'phone call');
    await riders.setRiderStatus(m5, opsId, riderId, 'active', 'seed');
  }
}
console.log('Seeded fake accounts. Codes are written to m8.sink (select * from m8.sink).');
await ctx.db.end();
