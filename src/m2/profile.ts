import { checkAccess } from '../m1/access.js';
import { recordPersonalDataView } from '../m1/accounts.js';
import { Refused } from '../m1/context.js';
import { emit } from '../platform/events.js';
import { cutoffInstant } from '../platform/time.js';
import { listDietaryTerms } from '../m3/views.js';
import { cutoffRule, db, now, refuse, requireCustomer, today, type M2Ctx } from './support.js';

/** Addresses (M2-FR-02). Own data only; each change keeps a history row. */
export async function addAddress(m2: M2Ctx, actor: string, a: { label: string; text: string; area?: string; handover?: string }) {
  await requireCustomer(m2, actor);
  if (!a.label?.trim() || !a.text?.trim()) throw new Refused('invalid_value');
  const t = now(m2);
  return db(m2).tx(async (q) => {
    const id = (await q.query(`insert into m2.address(customer_id,label,text,area,handover,created_at,updated_at) values ($1,$2,$3,$4,$6,$5,$5) returning id`, [actor, a.label, a.text, a.area ?? null, t, a.handover ?? null])).rows[0].id as string;
    await q.query(`insert into m2.profile_history(at,customer_id,kind,changed_by,old_value,new_value) values ($1,$2,'address',$2,null,$3)`, [t, actor, JSON.stringify({ addressId: id })]);
    return { addressId: id };
  });
}
export async function updateAddress(m2: M2Ctx, actor: string, addressId: string, a: { label?: string; text?: string; area?: string }) {
  const row = (await db(m2).query(`select * from m2.address where id=$1`, [addressId])).rows[0];
  if (!row || row.customer_id !== actor) return refuse(m2, actor, addressId, 'update_address');
  const t = now(m2);
  const next = { label: a.label ?? row.label, text: a.text ?? row.text, area: a.area ?? row.area };
  if (!next.label?.trim() || !next.text?.trim()) throw new Refused('invalid_value');
  await db(m2).tx(async (q) => {
    await q.query(`update m2.address set label=$2,text=$3,area=$4,updated_at=$5 where id=$1`, [addressId, next.label, next.text, next.area, t]);
    await q.query(`insert into m2.profile_history(at,customer_id,kind,changed_by,old_value,new_value) values ($1,$2,'address',$2,$3,$4)`,
      [t, actor, JSON.stringify({ addressId, label: row.label, area: row.area }), JSON.stringify({ addressId, ...next })]);
  });
}
export async function listAddresses(m2: M2Ctx, viewer: string, customerId: string) {
  if (viewer !== customerId) {
    if (!(await checkAccess(m2.m3.ctx, viewer, 'view', 'customer.address')).allow) return refuse(m2, viewer, customerId, 'view_address');
    await recordPersonalDataView(m2.m3.ctx, viewer, `customer:${customerId}`);
  }
  return (await db(m2).query(`select id, label, text, area from m2.address where customer_id=$1 order by created_at, id`, [customerId])).rows;
}

/** The next meal day of this customer whose cutoff has not passed; today when there is none (M2-FR-21). */
async function effectiveDay(m2: M2Ctx, customerId: string) {
  const days = (await db(m2).query(
    `select d.day::text as day from m2.meal_day d join m2.subscription s on s.id=d.subscription_id
     where d.state in ('scheduled','redirected') and d.day >= $2 and (s.payer_id=$1 or exists (select 1 from m2.member m where m.subscription_id=s.id and m.account_id=$1))
     order by d.day`, [customerId, await today(m2.m3)])).rows.map((r) => r.day as string);
  if (!days.length) return { from: await today(m2.m3), allocated: [] as string[] };
  const { cutoff, tz } = await cutoffRule(m2);
  if (!cutoff || !tz) throw new Refused('parameter_not_set');
  const t = now(m2);
  const open = days.find((d) => cutoffInstant(d, cutoff, tz) > t);
  const allocated = days.filter((d) => cutoffInstant(d, cutoff, tz) <= t);
  return { from: open ?? (await today(m2.m3)), allocated };
}

/**
 * Allergies and diet from the shared fixed list plus a note (M2-FR-21, AC-M2-19). Applies from the next open meal day.
 * A meal already past its cutoff keeps the old record and goes to operations as DietChangeNeedsReview (to M6).
 */
export async function setDiet(m2: M2Ctx, actor: string, a: { allergies: string[]; preferences: string[]; note?: string }) {
  await requireCustomer(m2, actor);
  const terms = await listDietaryTerms(m2.m3, { module: 'M2' });
  const kind = new Map(terms.map((x) => [x.term, x.kind]));
  if (a.allergies.some((x) => kind.get(x) !== 'allergen') || a.preferences.some((x) => kind.get(x) !== 'diet')) throw new Refused('unknown_term');
  const { from, allocated } = await effectiveDay(m2, actor);
  const t = now(m2);
  const allergies = [...new Set(a.allergies)].sort(), preferences = [...new Set(a.preferences)].sort();
  return db(m2).tx(async (q) => {
    const prev = (await q.query(`select allergies, preferences, note from m2.diet where customer_id=$1 order by id desc limit 1`, [actor])).rows[0];
    if (prev && JSON.stringify([prev.allergies, prev.preferences, prev.note ?? null]) === JSON.stringify([allergies, preferences, a.note ?? null])) return { changed: false, effectiveFrom: from };
    const id = (await q.query(`insert into m2.diet(customer_id,allergies,preferences,note,effective_from,set_at,set_by) values ($1,$2,$3,$4,$5,$6,$1) returning id`,
      [actor, allergies, preferences, a.note ?? null, from, t])).rows[0].id as string;
    await q.query(`insert into m2.profile_history(at,customer_id,kind,changed_by,old_value,new_value) values ($1,$2,'diet',$2,$3,$4)`,
      [t, actor, prev ? JSON.stringify({ allergies: prev.allergies, preferences: prev.preferences }) : null, JSON.stringify({ allergies, preferences, effective_from: from })]);
    if (allocated.length) await emit(q, `diet-review:${id}`, 'DietChangeNeedsReview', { customerId: actor, days: allocated }, t); // to M6
    return { changed: true, effectiveFrom: from, needsReview: allocated };
  });
}

/** The diet in force on a day (a later record counts from its own start day). */
export async function dietOn(m2: M2Ctx, customerId: string, day: string) {
  const r = (await db(m2).query(`select allergies, preferences, note from m2.diet where customer_id=$1 and effective_from<=$2 order by effective_from desc, id desc limit 1`, [customerId, day])).rows[0];
  return r ? { allergies: r.allergies as string[], preferences: r.preferences as string[], note: (r.note as string | null) ?? null } : { allergies: [], preferences: [], note: null };
}

/**
 * Own record in full. An assigned cook sees allergies and preferences only; operations see all (and the view is recorded);
 * anyone else is refused (M2-NFR-05, AC-M2-09).
 */
export async function getDiet(m2: M2Ctx, viewer: string, customerId: string, day?: string) {
  const d = day ?? (await today(m2.m3));
  if (viewer !== customerId) {
    const ctx = m2.m3.ctx;
    const a = await checkAccess(ctx, viewer, 'view', 'customer.allergies', customerId);
    const p = await checkAccess(ctx, viewer, 'view', 'customer.preferences', customerId);
    if (!a.allow || !p.allow) return refuse(m2, viewer, customerId, 'view_diet');
    if ((await checkAccess(ctx, viewer, 'record', 'personal_data_view')).allow) await recordPersonalDataView(ctx, viewer, `customer:${customerId}`);
  }
  const v = await dietOn(m2, customerId, d);
  const ownerOrOps = viewer === customerId || (await checkAccess(m2.m3.ctx, viewer, 'view', 'customer.profile')).allow;
  return ownerOrOps ? v : { ...v, note: null }; // the free-text note stays with the customer and operations
}
