import { checkAccess } from '../m1/access.js';
import { Refused } from '../m1/context.js';
import { getParameter } from '../m1/parameters.js';
import { accessRecord } from '../m1/audit.js';
import { CATALOGUE, fill } from './catalog.js';
import { processDue } from './delivery.js';
import { requestNotice } from './notices.js';
import type { M8Ctx } from './context.js';

const now = (m8: M8Ctx) => m8.ctx.clock.now();

/** Records that a named person approved the wording of a safety or money notice (M8-FR-18). Waiting notices are then sent. */
export async function approveTemplate(m8: M8Ctx, actor: string, type: string, note?: string) {
  const t = CATALOGUE[type];
  if (!t) throw new Refused('unknown_type');
  if (!t.needsApproval) throw new Refused('approval_not_needed');
  if (!(await checkAccess(m8.ctx, actor, 'approve', 'template')).allow) {
    await accessRecord(m8.ctx.db, now(m8), 'refused_change', actor, null, `approve:template:${type}`);
    throw new Refused('not_authorised');
  }
  await m8.ctx.db.query(
    `insert into m8.template_approval(notice_type,approved_by,approved_at,note) values ($1,$2,$3,$4)
     on conflict (notice_type) do update set approved_by=$2, approved_at=$3, note=$4`, [type, actor, now(m8), note ?? null]);
  await processDue(m8);
}

/** A user turns a non-essential notice off or on for herself. An essential notice cannot be turned off (M8-FR-14, M8-BR-04). */
export async function setPreference(m8: M8Ctx, actor: string, type: string, off: boolean) {
  const t = CATALOGUE[type];
  if (!t) throw new Refused('unknown_type');
  if (off && t.essential) throw new Refused('essential_notice');
  if (off) await m8.ctx.db.query(`insert into m8.preference(account_id,notice_type,set_at) values ($1,$2,$3) on conflict do nothing`, [actor, type, now(m8)]);
  else await m8.ctx.db.query(`delete from m8.preference where account_id=$1 and notice_type=$2`, [actor, type]);
}

/** A simple history of the notices sent to her, and nobody else's (M8-FR-20). There are no replies in the first release. */
export async function listMyNotices(m8: M8Ctx, actor: string) {
  const lang = await getParameter(m8.ctx, 'm8.default_language');
  const rows = (await m8.ctx.db.query(
    `select d.id, r.type, r.priority, d.state, d.created_at, d.confirmed_at, r.data
     from m8.delivery d join m8.notice_request r on r.id=d.request_id
     where d.account_id=$1 and r.type<>'verification_code' order by d.created_at desc, d.id`, [actor])).rows;
  return rows.map((r) => {
    const tpl = CATALOGUE[r.type].templates;
    let body = '';
    try { body = fill(tpl[lang.set ? (lang.value as string) : 'en'] ?? Object.values(tpl)[0], r.data); } catch { /* wording not available */ }
    return { id: r.id as string, type: r.type as string, priority: r.priority as string, state: r.state as string, at: r.created_at as Date, confirmed: r.confirmed_at !== null, body };
  });
}
export async function replyToNotice(_m8: M8Ctx, _actor: string, _deliveryId: string, _text: string): Promise<never> {
  throw new Refused('replies_not_supported');
}

/** The customer confirms an urgent allergen or diet notice. Only the recipient can (M8-FR-07). */
export async function confirmNotice(m8: M8Ctx, actor: string, deliveryId: string) {
  const d = (await m8.ctx.db.query(
    `select d.account_id, d.confirmed_at, r.type from m8.delivery d join m8.notice_request r on r.id=d.request_id where d.id=$1`, [deliveryId])).rows[0];
  if (!d || d.account_id !== actor) throw new Refused('not_your_notice');
  if (!CATALOGUE[d.type].needsConfirmation) throw new Refused('no_confirmation_needed');
  if (d.confirmed_at) return { repeat: true };
  await m8.ctx.db.query(`update m8.delivery set confirmed_at=$2 where id=$1`, [deliveryId, now(m8)]);
  return { repeat: false };
}

const NOT_ESCALATED = ['safety_incident', 'urgent_escalation'];
/**
 * M8-FR-07, M8-BR-06: an urgent notice that failed, or that the customer has not confirmed by the set time before the meal, is
 * reported to operations once, naming the customer, the day and the cook. If the time is not set, only failed ones are escalated.
 */
export async function runEscalations(m8: M8Ctx) {
  const at = now(m8);
  const rows = (await m8.ctx.db.query(
    `select d.id, d.account_id, d.state, r.type, r.data from m8.delivery d join m8.notice_request r on r.id=d.request_id
     where r.priority='urgent' and d.escalated_at is null and d.state<>'suppressed' and r.type<>all($2)
       and (d.state='failed' or (d.confirmed_at is null and d.confirm_by is not null and d.confirm_by<=$1))
     order by d.created_at, d.id`, [at, NOT_ESCALATED])).rows;
  let escalated = 0;
  for (const d of rows) {
    try {
      await requestNotice(m8, { module: 'M8' }, {
        type: 'urgent_escalation', audience: { role: 'operations' }, actionKey: `escalate:${d.id}`,
        data: { customer: d.account_id, day: d.data.day ?? '-', cook: d.data.cook ?? '-', why: d.state === 'failed' ? 'not delivered' : 'not confirmed' },
      });
      await m8.ctx.db.query(`update m8.delivery set escalated_at=$2 where id=$1`, [d.id, at]);
      escalated++;
    } catch { /* retried on the next run */ }
  }
  return { escalated };
}

/** M6 tells M8 that an operations user acknowledged a safety alert; the reminders stop (M8-FR-07). */
export async function acknowledgeSafetyAlert(m8: M8Ctx, sender: { module: string }, actionKey: string) {
  if (sender.module !== 'M6') throw new Refused('sender_not_allowed');
  await m8.ctx.db.query(`update m8.notice_request set acknowledged_at=coalesce(acknowledged_at,$2) where action_key=$1 and type='safety_incident'`, [actionKey, now(m8)]);
}

/** Sends a safety alert again, on every channel, until it is acknowledged. No default wait: if the time is not set, nothing is repeated. */
export async function remindUnacknowledged(m8: M8Ctx) {
  const p = await getParameter(m8.ctx, 'm8.reminder_minutes');
  if (!p.set) return { reminded: 0 };
  const at = now(m8);
  const open = (await m8.ctx.db.query(
    `select r.action_key, r.audience, r.data,
       (select count(*)::int from m8.notice_request x where x.action_key like r.action_key || ':reminder:%') as n,
       coalesce((select max(x.created_at) from m8.notice_request x where x.action_key like r.action_key || ':reminder:%'), r.created_at) as last_at
     from m8.notice_request r where r.type='safety_incident' and r.acknowledged_at is null and r.action_key not like '%:reminder:%'`)).rows;
  let reminded = 0;
  for (const r of open) {
    if (new Date(r.last_at).getTime() + (p.value as number) * 60000 > at.getTime()) continue;
    await requestNotice(m8, { module: 'M6' }, { type: 'safety_incident', audience: r.audience, data: r.data, priority: 'urgent', actionKey: `${r.action_key}:reminder:${r.n + 1}` });
    reminded++;
  }
  return { reminded };
}

/** A personal-data breach notice is essential: it goes to every account in M1's incident record, whatever her preferences (M8-FR-21). */
export async function consume(m8: M8Ctx) {
  const rows = (await m8.ctx.db.query(
    `select o.key, o.payload from platform.outbox o where o.type='EssentialNoticeRequested'
       and not exists (select 1 from platform.handled_event h where h.receiver='M8' and h.key=o.key) order by o.created_at, o.key`)).rows;
  let handled = 0;
  for (const r of rows) {
    try {
      await requestNotice(m8, { module: 'M1' }, { type: 'data_breach', audience: { account: r.payload.accountId }, data: {}, priority: 'urgent', actionKey: r.key });
      await m8.ctx.db.query(`insert into platform.handled_event(receiver,key,handled_at) values ('M8',$1,$2) on conflict do nothing`, [r.key, now(m8)]);
      handled++;
    } catch { /* waits for the next run */ }
  }
  return { handled };
}
