import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { parameters } from '../src/m1/index.js';
import { PARAMETER_DEFINITIONS } from '../src/m1/definitions.js';
import { closeDb, freshWorld, makeAccount, rejects, type World } from './helpers.js';

let w: World;
beforeEach(async () => { w = await freshWorld(); });
afterAll(closeDb);

const at = (min: number) => new Date(w.clock.now().getTime() + min * 60000);
const get = (name: string, when?: Date) => parameters.getParameter(w.ctx, name, when);

describe('parameter registry', () => {
  it('registers every defined parameter, all not set (M1-FR-020)', async () => {
    const n = await w.ctx.db.query(`select count(*)::int n from m1.parameter`);
    expect(n.rows[0].n).toBe(PARAMETER_DEFINITIONS.length);
    const v = await w.ctx.db.query(`select count(*)::int n from m1.parameter_value`);
    expect(v.rows[0].n).toBe(0);
  });

  it('TC-M1-09 / AC-M1-06: A until D, B from D', async () => {
    const admin = await makeAccount(w.ctx, ['administrator']);
    await parameters.proposeParameterValue(w.ctx, admin, 'lunch.deadline', '13:00', at(0));
    await parameters.proposeParameterValue(w.ctx, admin, 'lunch.deadline', '12:30', at(60));
    const val = async (d: Date) => { const r: any = await get('lunch.deadline', d); return r.value; };
    expect(await val(at(59))).toBe('13:00');
    expect(await val(at(60))).toBe('12:30');
    expect(await val(at(120))).toBe('12:30');
  });

  it('TC-M1-15 / TC-M1-30: unset means "not set" with no default, and an alert; unknown name is an error', async () => {
    expect(await get('lunch.deadline')).toEqual({ name: 'lunch.deadline', set: false });
    await get('lunch.deadline');
    const ev = await w.ctx.db.query(`select type from platform.outbox where type='ParameterNotSet'`);
    expect(ev.rows.length).toBe(1); // one alert per day per parameter
    await rejects(get('no.such.parameter'), 'unknown_parameter:no.such.parameter');
  });

  it('TC-M1-16: a value of the wrong kind is refused and the earlier value stays', async () => {
    const admin = await makeAccount(w.ctx, ['administrator']);
    await parameters.proposeParameterValue(w.ctx, admin, 'lunch.deadline', '13:00', at(0));
    await rejects(parameters.proposeParameterValue(w.ctx, admin, 'lunch.deadline', 'noon', at(10)), 'wrong_kind');
    await rejects(parameters.proposeParameterValue(w.ctx, admin, 'm2.cutoff', '18:00', at(10)), 'wrong_kind');
    expect(((await get('lunch.deadline', at(20))) as any).value).toBe('13:00');
  });

  it('cutoff kind: time and days before (DEC-021)', async () => {
    const admin = await makeAccount(w.ctx, ['administrator']);
    await parameters.proposeParameterValue(w.ctx, admin, 'm2.cutoff', { time: '21:00', days_before: 1 }, at(0));
    expect(((await get('m2.cutoff')) as any).value).toEqual({ time: '21:00', days_before: 1 });
  });

  it('TC-M1-11 / TC-M1-22: a user without authority is refused, value unchanged, attempt recorded without content', async () => {
    const ops = await makeAccount(w.ctx, ['operations']);
    await rejects(parameters.proposeParameterValue(w.ctx, ops, 'lunch.deadline', '13:00', at(0)), 'not_authorised');
    expect((await get('lunch.deadline')).set).toBe(false);
    const rec = await w.ctx.db.query(`select actor, record_ref, detail from m1.access_record where kind='refused_change'`);
    expect(rec.rows).toEqual([{ actor: ops, record_ref: 'lunch.deadline', detail: 'not_authorised' }]);
  });

  it('TC-M1-20 / AC-M1-13: a money value needs a different approver, then takes effect from its start', async () => {
    const [a1, a2] = [await makeAccount(w.ctx, ['administrator']), await makeAccount(w.ctx, ['administrator'])];
    const p = await parameters.proposeParameterValue(w.ctx, a1, 'm7.late_credit', { minor: 5000, currency: 'INR' }, at(30));
    expect(p.state).toBe('pending');
    w.clock.advanceMinutes(31);
    expect((await get('m7.late_credit')).set).toBe(false); // not in effect until approved
    await parameters.approveParameterValue(w.ctx, a2, p.id);
    expect(((await get('m7.late_credit')) as any).value).toEqual({ minor: 5000, currency: 'INR' });
  });

  it('TC-M1-21 / AC-M1-14: the proposer cannot approve their own change', async () => {
    const a1 = await makeAccount(w.ctx, ['administrator', 'operations']);
    const p = await parameters.proposeParameterValue(w.ctx, a1, 'm7.min_payout', { minor: 100, currency: 'INR' }, at(30));
    await rejects(parameters.approveParameterValue(w.ctx, a1, p.id), 'self_approval');
    const r = await w.ctx.db.query(`select count(*)::int n from m1.access_record where kind='separation_refused'`);
    expect(r.rows[0].n).toBe(1);
  });

  it('TC-M1-17: propose and approve twice give no duplicates', async () => {
    const [a1, a2] = [await makeAccount(w.ctx, ['administrator']), await makeAccount(w.ctx, ['administrator'])];
    const p1 = await parameters.proposeParameterValue(w.ctx, a1, 'm7.min_payout', { minor: 100, currency: 'INR' }, at(30));
    const p2 = await parameters.proposeParameterValue(w.ctx, a1, 'm7.min_payout', { minor: 100, currency: 'INR' }, at(30));
    expect(p2.id).toBe(p1.id);
    await parameters.approveParameterValue(w.ctx, a2, p1.id);
    await parameters.approveParameterValue(w.ctx, a2, p1.id);
    const n = await w.ctx.db.query(`select count(*)::int n from m1.parameter_value where parameter='m7.min_payout'`);
    expect(n.rows[0].n).toBe(1);
    const c = await w.ctx.db.query(`select count(*)::int n from m1.change_record where kind='parameter_value_set'`);
    expect(c.rows[0].n).toBe(1);
    await rejects(parameters.proposeParameterValue(w.ctx, a1, 'm7.min_payout', { minor: 999, currency: 'INR' }, at(30)), 'conflict');
  });

  it('TC-M1-10: changes are recorded with old and new value and the record cannot be edited', async () => {
    const admin = await makeAccount(w.ctx, ['administrator']);
    await parameters.proposeParameterValue(w.ctx, admin, 'lunch.deadline', '13:00', at(0));
    await parameters.proposeParameterValue(w.ctx, admin, 'lunch.deadline', '12:30', at(60));
    const rec = await w.ctx.db.query(`select actor, target, old_value, new_value from m1.change_record where kind='parameter_value_set' order by id`);
    expect(rec.rows[1].old_value).toBe('13:00');
    expect(rec.rows[1].new_value.value).toBe('12:30');
    expect(rec.rows[1].actor).toBe(admin);
    await expect(w.ctx.db.query(`update m1.change_record set actor=null`)).rejects.toThrow(/append-only/);
    await expect(w.ctx.db.query(`delete from m1.change_record`)).rejects.toThrow(/append-only/);
  });

  it('TC-M1-28 / AC-M1-21: an older booking keeps the old value, a newer one the new value', async () => {
    const admin = await makeAccount(w.ctx, ['administrator']);
    const old = at(0), later = at(60);
    await parameters.proposeParameterValue(w.ctx, admin, 'm2.max_pause_days', 7, old);
    await parameters.proposeParameterValue(w.ctx, admin, 'm2.max_pause_days', 14, later);
    w.clock.advanceMinutes(120);
    expect(((await get('m2.max_pause_days', at(-100))) as any).value).toBe(7);
    expect(((await get('m2.max_pause_days', at(0))) as any).value).toBe(14);
    expect((await w.ctx.db.query(`select count(*)::int n from m1.parameter_value`)).rows[0].n).toBe(2); // history kept
  });

  it('refuses a start date in the past', async () => {
    const admin = await makeAccount(w.ctx, ['administrator']);
    await rejects(parameters.proposeParameterValue(w.ctx, admin, 'lunch.deadline', '13:00', at(-5)), 'start_in_past');
  });
});
