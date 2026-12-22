import { emit } from '../platform/events.js';
import { getParameter } from '../m1/parameters.js';
import { getContactDetails } from '../m1/accounts.js';
import { rolesOf } from '../m1/roles.js';
import type { Ctx } from '../m1/context.js';
import { CATALOGUE, fill } from './catalog.js';
import { NEEDS, type ChannelName } from './channels.js';
import type { M8Ctx } from './context.js';

type Routes = Record<string, Record<string, ChannelName[]>>;

async function param<T>(ctx: Ctx, name: string): Promise<T | null> {
  const p = await getParameter(ctx, name); // an unset value alerts operations (M1-FR-020) and gets no default
  return p.set ? (p.value as T) : null;
}

/** Sends every delivery that is due, urgent first (M8-NFR-02). Retries wait, so they are not due again in the same run. */
export async function processDue(m8: M8Ctx, opts: { requestId?: string } = {}) {
  const { ctx } = m8;
  for (let pass = 0; pass < 20; pass++) {
    const due = await ctx.db.query<{ id: string }>(
      `select d.id from m8.delivery d join m8.notice_request r on r.id=d.request_id
       where d.state='queued' and d.next_attempt_at<=$1 and ($2::uuid is null or d.request_id=$2)
       order by (r.priority='urgent') desc, d.created_at, d.id`, [ctx.clock.now(), opts.requestId ?? null]);
    if (!due.rows.length) return;
    let progressed = 0;
    for (const row of due.rows) progressed += await processOne(m8, row.id);
    if (!progressed) return; // everything left is waiting on a setting that is not set
  }
}

/**
 * A delivery holds one database connection while it reads settings and contacts through others. Many at once would use up the pool
 * and wait on each other, so only a few run together (found by the launch-volume test around the cutoff, TC-M2-19).
 */
const MAX_PARALLEL = 3;
let running = 0; const waiting: (() => void)[] = [];
async function limited<T>(fn: () => Promise<T>): Promise<T> {
  while (running >= MAX_PARALLEL) await new Promise<void>((r) => waiting.push(r));
  running++;
  try { return await fn(); } finally { running--; waiting.shift()?.(); }
}

/** Returns 1 if the delivery moved, 0 if it is waiting. */
const processOne = (m8: M8Ctx, id: string): Promise<number> => limited(() => processOneNow(m8, id));
async function processOneNow(m8: M8Ctx, id: string): Promise<number> {
  const { ctx } = m8;
  const now = ctx.clock.now();
  return ctx.db.tx(async (q) => {
    const d = (await q.query(
      `select d.*, r.type, r.priority, r.event_time, r.created_at as requested_at, r.data
       from m8.delivery d join m8.notice_request r on r.id=d.request_id
       where d.id=$1 and d.state='queued' and d.next_attempt_at<=$2 for update of d skip locked`, [id, now])).rows[0];
    if (!d) return 0;
    const type = CATALOGUE[d.type];

    // M8-FR-14: a user may turn off a non-essential notice. Essential notices and operations alerts are never suppressed (M8-BR-04).
    if (!type.essential && (await q.query(`select 1 from m8.preference where account_id=$1 and notice_type=$2`, [d.account_id, d.type])).rows[0]) {
      await q.query(`insert into m8.attempt(delivery_id,channel,at,result) values ($1,'none',$2,'suppressed:preference')`, [id, now]);
      await q.query(`update m8.delivery set state='suppressed', last_attempt_at=$2 where id=$1`, [id, now]);
      return 1;
    }
    // M8-FR-18: safety and money wording is not sent without a recorded approval; the notice waits and operations is told once a day.
    if (type.needsApproval && !(await q.query(`select 1 from m8.template_approval where notice_type=$1`, [d.type])).rows[0]) {
      await emit(q, `template-not-approved:${d.type}:${now.toISOString().slice(0, 10)}`, 'TemplateNotApproved', { type: d.type }, now);
      return 0;
    }

    const [retryLimit, waitMin, routes, languages, defLang] = await Promise.all([
      param<number>(ctx, 'm8.retry_limit'), param<number>(ctx, 'm8.retry_wait_minutes'), param<Routes>(ctx, 'm8.channel_routes'),
      param<string[]>(ctx, 'm8.languages'), param<string>(ctx, 'm8.default_language'),
    ]);
    if (retryLimit === null || waitMin === null || !routes || !languages || !defLang) return 0; // wait; no default (M8-FR-13)

    const fail = async (reason: string, state: 'failed', channel: string | null) => {
      await q.query(`insert into m8.attempt(delivery_id,channel,at,result) values ($1,$2,$3,$4)`, [id, channel ?? 'none', now, `failed:${reason}`]);
      await q.query(`update m8.delivery set state=$2, last_attempt_at=$3, attempts=attempts+1 where id=$1`, [id, state, now]);
      if (d.priority === 'urgent') await emit(q, `delivery-failed:${id}`, 'UrgentNoticeNotDelivered', { deliveryId: id, type: d.type }, now);
      return 1;
    };

    const roles = await rolesOf(ctx.db, d.account_id, now);
    const role = roles.find((r) => routes[r]?.[d.type] ?? routes[r]?.['*']);
    if (!role) {
      if (!roles.length) return fail('no_role', 'failed', null);
      await emit(q, `channel-not-set:${roles[0]}:${d.type}:${now.toISOString().slice(0, 10)}`, 'ChannelNotSet', { role: roles[0], type: d.type }, now);
      return 0; // channel not set: the notice waits, operations is alerted (M8-FR-03)
    }
    const route = routes[role][d.type] ?? routes[role]['*'];
    const channel = route[d.channel_index];

    let contact;
    try { contact = await getContactDetails(ctx, { module: 'M8' }, d.account_id); } catch { return fail('no_account', 'failed', channel); }

    let outcome: { ok: true; delivered: boolean } | { ok: false; reason: string; noRetry?: boolean };
    let logged = false; // every channel tried at once writes its own attempts
    const need = NEEDS[channel as ChannelName];
    if (!type.allChannels && need && !contact[need]) outcome = { ok: false, reason: 'no_contact', noRetry: true }; // M8-EC-01
    else {
      const lang = contact.language && languages.includes(contact.language) ? contact.language : defLang; // M8-EC-10
      const tpl = type.templates[lang] ?? type.templates[defLang];
      if (!tpl) return fail('no_template', 'failed', channel);
      let body: string;
      try { body = fill(tpl, d.data); } catch (e: any) { return fail(String(e.message), 'failed', channel); }
      if (d.event_time && new Date(d.event_time) < new Date(d.requested_at)) body += ` (event at ${new Date(d.event_time).toISOString()})`; // M8-EC-08
      if (type.allChannels) { // sent at once on every channel of the route (M8-FR-07); delivered if any channel took it
        let any = false, delivered = false, last = 'no_contact';
        for (const ch of route as ChannelName[]) {
          const n = NEEDS[ch];
          if (n && !contact[n]) { await q.query(`insert into m8.attempt(delivery_id,channel,at,result) values ($1,$2,$3,'failed:no_contact')`, [id, ch, now]); continue; }
          const res = await m8.channels.send(ch, { accountId: d.account_id, to: n ? contact[n]! : d.account_id, body, purpose: d.type, at: now });
          await q.query(`insert into m8.attempt(delivery_id,channel,at,result) values ($1,$2,$3,$4)`, [id, ch, now, res.ok ? (res.delivered ? 'delivered' : 'sent') : `failed:${res.reason}`]);
          if (res.ok) { any = true; delivered ||= res.delivered; } else last = res.reason;
        }
        logged = true;
        outcome = any ? { ok: true, delivered } : { ok: false, reason: last };
      } else outcome = await m8.channels.send(channel as ChannelName, { accountId: d.account_id, to: need ? contact[need]! : d.account_id, body, purpose: d.type, at: now });
    }

    if (!logged) await q.query(`insert into m8.attempt(delivery_id,channel,at,result) values ($1,$2,$3,$4)`,
      [id, channel, now, outcome.ok ? (outcome.delivered ? 'delivered' : 'sent') : `failed:${outcome.reason}`]);
    if (outcome.ok) {
      await q.query(`update m8.delivery set state=$2, channel=$3, attempts=attempts+1, last_attempt_at=$4 where id=$1`,
        [id, outcome.delivered ? 'delivered' : 'sent', channel, now]);
      return 1;
    }
    const attempts = d.attempts + 1;
    if (!(outcome as any).noRetry && attempts < retryLimit) {
      // a few retries with growing waits (DEC-033)
      await q.query(`update m8.delivery set attempts=$2, channel=$3, last_attempt_at=$4, next_attempt_at=$5 where id=$1`,
        [id, attempts, channel, now, new Date(now.getTime() + waitMin * 2 ** d.attempts * 60000)]);
      return 1;
    }
    if (!type.allChannels && d.channel_index + 1 < route.length) { // second channel
      await q.query(`update m8.delivery set channel_index=channel_index+1, attempts=0, channel=$2, last_attempt_at=$3, next_attempt_at=$3 where id=$1`, [id, channel, now]);
      return 1;
    }
    await q.query(`update m8.delivery set state='failed', channel=$2, attempts=$3, last_attempt_at=$4 where id=$1`, [id, channel, attempts, now]);
    if (d.priority === 'urgent') await emit(q, `delivery-failed:${id}`, 'UrgentNoticeNotDelivered', { deliveryId: id, type: d.type }, now);
    return 1;
  });
}
