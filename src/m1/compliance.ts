import { emit } from '../platform/events.js';
import { checkAccess } from './access.js';
import { accessRecord } from './audit.js';
import { listAccountsWithRole } from './roles.js';
import { Refused, type Ctx } from './context.js';

/** M1-FR-022. Records are append-only; withdrawal is a new row. */
export async function giveConsent(ctx: Ctx, accountId: string, purpose: string, textVersion: string) {
  await ctx.db.query(`insert into m1.consent_record(account_id,purpose,text_version,kind,at) values ($1,$2,$3,'given',$4)`,
    [accountId, purpose, textVersion, ctx.clock.now()]);
}
export async function withdrawConsent(ctx: Ctx, accountId: string, purpose: string) {
  const now = ctx.clock.now();
  const last = (await ctx.db.query(`select text_version from m1.consent_record where account_id=$1 and purpose=$2 order by id desc limit 1`, [accountId, purpose])).rows[0];
  if (!last) throw new Refused('no_consent');
  await ctx.db.query(`insert into m1.consent_record(account_id,purpose,text_version,kind,at) values ($1,$2,$3,'withdrawn',$4)`,
    [accountId, purpose, last.text_version, now]);
  await emit(ctx.db, `consent-withdrawn:${accountId}:${purpose}:${now.getTime()}`, 'ConsentWithdrawn', { accountId, purpose }, now);
}
/** Processing covered by a purpose must check this first; false after withdrawal. */
export async function hasConsent(ctx: Ctx, accountId: string, purpose: string) {
  const last = (await ctx.db.query(`select kind from m1.consent_record where account_id=$1 and purpose=$2 order by id desc limit 1`, [accountId, purpose])).rows[0];
  return last?.kind === 'given';
}

/** M1-FR-023. Alerts administrators and requests an essential notice per affected account (sent by M8). */
export async function recordIncident(ctx: Ctx, actor: string, a: { what: string; foundAt: Date; affected: string[]; actions?: string }) {
  const now = ctx.clock.now();
  const d = await checkAccess(ctx, actor, 'record', 'incident');
  if (!d.allow) {
    await accessRecord(ctx.db, now, 'refused_change', actor, null, 'record:incident');
    throw new Refused('not_authorised');
  }
  const admins = await listAccountsWithRole(ctx, { module: 'M8' }, 'administrator');
  return ctx.db.tx(async (q) => {
    const id = (await q.query(
      `insert into m1.incident_record(what,found_at,affected,actions,recorded_by,at) values ($1,$2,$3,$4,$5,$6) returning id`,
      [a.what, a.foundAt, a.affected, a.actions ?? null, actor, now])).rows[0].id as string;
    await emit(q, `incident:${id}:admins`, 'AdministratorAlert', { incidentId: id, administrators: admins }, now);
    for (const acct of a.affected) {
      await emit(q, `incident:${id}:notice:${acct}`, 'EssentialNoticeRequested', { accountId: acct, template: 'data_incident' }, now);
    }
    return { incidentId: id };
  });
}
