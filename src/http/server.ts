import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { signin, accounts, Refused } from '../m1/index.js';
import { rolesOf } from '../m1/roles.js';
import { getParameter } from '../m1/parameters.js';
import * as m2 from '../m2/index.js';
import * as m6 from '../m6/index.js';
import * as m7 from '../m7/index.js';
import { listParameters, proposeParameterValue, approveParameterValue } from '../m1/parameters.js';
import { getCookPublicView, getOwnOverview, listCooksForOps } from '../m3/views.js';
import * as m5 from '../m5/index.js';
import { getMyTasks } from '../m5/views.js';
import { capacityShortfall, getAllocation } from '../m4/views.js';
import * as cooks from '../m3/cooks.js';
import * as schedule from '../m3/schedule.js';
import * as menu from '../m3/menu.js';
import { getCookDay } from '../m4/views.js';
import { businessDay } from '../platform/time.js';
import { MAX_FILE_BYTES, ownsFiles, readFile, saveFile } from '../platform/files.js';
import { confirmNotice, listMyNotices, setPreference } from '../m8/extras.js';
import type { createApp } from '../app.js';

type App = ReturnType<typeof createApp>;
interface Req { app: App; me: signin.Principal | null; params: Record<string, string>; query: URLSearchParams; body: any }
type Handler = (r: Req) => Promise<unknown>;
interface Route { method: string; re: RegExp; keys: string[]; open: boolean; handler: Handler }

const routes: Route[] = [];
function route(method: string, path: string, handler: Handler, o: { open?: boolean } = {}) {
  const keys: string[] = [];
  const re = new RegExp('^' + path.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, open: !!o.open, handler });
}
const who = (r: Req) => { if (!r.me) throw new Refused('not_signed_in'); return r.me.accountId; };
const key = (r: Req) => String(r.body?.key ?? randomUUID()); // the screen sends one key per action, so a repeat changes nothing

// ---- sign-in (M1) ----
route('POST', '/auth/request-code', async (r) => signin.requestCode(r.app.ctx, String(r.body.identifier ?? '')), { open: true });
route('POST', '/auth/verify', async (r) => signin.verifyCode(r.app.ctx, String(r.body.identifier ?? ''), String(r.body.code ?? '')), { open: true });
route('POST', '/auth/sign-up', async (r) => accounts.selfRegister(r.app.ctx, { role: 'customer', phone: r.body.phone, email: r.body.email, displayName: r.body.displayName }), { open: true });
route('POST', '/auth/second-step/request', async (r) => { await signin.requestSecondStep(r.app.ctx, r.me!); return { sent: true }; });
route('POST', '/auth/second-step/complete', async (r) => { await signin.completeSecondStep(r.app.ctx, r.me!, String(r.body.code ?? '')); return { ok: true }; });
route('POST', '/auth/sign-out', async (r) => { await signin.signOut(r.app.ctx, r.me!); return { ok: true }; });
route('GET', '/me', async (r) => {
  const id = who(r);
  const a = (await r.app.ctx.db.query(`select id, display_name, phone, email, language from m1.account where id=$1`, [id])).rows[0];
  return { id, displayName: a.display_name, phone: a.phone, email: a.email, roles: await rolesOf(r.app.ctx.db, id, r.app.ctx.clock.now()) };
});

// ---- customer (M2, M6, M7, M8) ----
route('GET', '/plans', async (r) => {
  const p = await getParameter(r.app.ctx, 'm2.customer_plans');
  return p.set ? p.value : [];
});
route('GET', '/addresses', async (r) => m2.listAddresses(r.app.m2, who(r), who(r)));
route('POST', '/addresses', async (r) => m2.addAddress(r.app.m2, who(r), { label: r.body.label, text: r.body.text, area: r.body.area, handover: r.body.handover }));
route('GET', '/diet', async (r) => m2.getDiet(r.app.m2, who(r), who(r)));
route('GET', '/dietary-terms', async (r) => { who(r); return (await r.app.ctx.db.query(`select term, kind from m3.dietary_term order by term`)).rows; });
route('PUT', '/diet', async (r) => m2.setDiet(r.app.m2, who(r), { allergies: r.body.allergies ?? [], preferences: r.body.preferences ?? [], note: r.body.note }));
route('GET', '/cooks/suggest', async (r) => {
  const ids = (await m2.suggestCooks(r.app.m2, who(r), r.query.get('addressId') ?? '')) as string[];
  const tz = await getParameter(r.app.ctx, 'platform.time_zone');
  const day = tz.set ? businessDay(r.app.ctx.clock.now(), tz.value as string) : r.app.ctx.clock.now().toISOString().slice(0, 10);
  return Promise.all(ids.map(async (id) => ({ cookId: id, ...(await getCookPublicView(r.app.m3, who(r), id, day) as object) })));
});
route('POST', '/subscriptions', async (r) => m2.createSubscription(r.app.m2, who(r), { cookId: r.body.cookId, plan: r.body.plan, startDate: r.body.startDate, addressId: r.body.addressId, key: key(r) }));
route('GET', '/subscriptions', async (r) => m2.listMySubscriptions(r.app.m2, who(r)));
route('GET', '/subscriptions/:id', async (r) => m2.getSubscriptionView(r.app.m2, who(r), r.params.id));
route('POST', '/subscriptions/:id/pay', async (r) => m7.startPayment(r.app.m7, who(r), { subscriptionId: r.params.id, key: key(r) }));
route('POST', '/subscriptions/:id/skip', async (r) => m2.submitSkip(r.app.m2, who(r), r.params.id, { days: r.body.days ?? [], key: key(r) }));
route('POST', '/subscriptions/:id/pause', async (r) => m2.submitPause(r.app.m2, who(r), r.params.id, { from: r.body.from, to: r.body.to, key: key(r) }));
route('POST', '/subscriptions/:id/redirect', async (r) => m2.submitRedirect(r.app.m2, who(r), r.params.id, { days: r.body.days ?? [], addressId: r.body.addressId, key: key(r) }));
const photos = async (r: Req) => {
  const refs: string[] = Array.isArray(r.body.photoRefs) ? r.body.photoRefs.map(String) : [];
  if (!(await ownsFiles(r.app.ctx, who(r), refs))) throw new Refused('not_authorised'); // only files she uploaded herself
  return refs;
};
route('POST', '/uploads', async (r) => saveFile(r.app.ctx, who(r), String(r.body.contentType ?? ''), String(r.body.data ?? '')));
route('GET', '/files/:ref', async (r) => readFile(r.app.ctx, who(r), r.params.ref));
route('POST', '/subscriptions/:id/report', async (r) => m6.reportIssue(r.app.m6, who(r), { subscriptionId: r.params.id, day: r.body.day, types: r.body.types ?? [], text: r.body.text, dietIssue: !!r.body.dietIssue, photoRefs: await photos(r), key: key(r) }));
route('GET', '/balance', async (r) => m7.getBalance(r.app.m7, who(r), who(r)));
route('GET', '/receipts/:ref', async (r) => m7.getReceipt(r.app.m7, who(r), r.params.ref));
route('GET', '/notices', async (r) => listMyNotices(r.app.m8, who(r)));
route('POST', '/notices/:id/confirm', async (r) => confirmNotice(r.app.m8, who(r), r.params.id));
route('PUT', '/preferences/:type', async (r) => { await setPreference(r.app.m8, who(r), r.params.type, !!r.body.off); return { ok: true }; });

// ---- cook (M3, M4): her own data only; the module checks who she is ----
const today = async (r: Req) => {
  const tz = await getParameter(r.app.ctx, 'platform.time_zone');
  return tz.set ? businessDay(r.app.ctx.clock.now(), tz.value as string) : r.app.ctx.clock.now().toISOString().slice(0, 10);
};
route('GET', '/cook/overview', async (r) => getOwnOverview(r.app.m3, who(r), await today(r)));
route('PUT', '/cook/profile', async (r) => { await cooks.updateProfile(r.app.m3, who(r), who(r), { displayName: r.body.displayName, kitchenArea: r.body.kitchenArea, pickupDetails: r.body.pickupDetails, pickupWindow: r.body.pickupWindow }); return { ok: true }; });
route('PUT', '/cook/diets', async (r) => { await cooks.declareDiets(r.app.m3, who(r), who(r), r.body.diets ?? []); return { ok: true }; });
route('PUT', '/cook/replacements', async (r) => { await cooks.setAcceptsReplacements(r.app.m3, who(r), who(r), !!r.body.accepts); return { ok: true }; });
route('PUT', '/cook/capacity', async (r) => schedule.setCapacity(r.app.m3, who(r), who(r), { value: r.body.value, effectiveFrom: r.body.effectiveFrom, weekdays: r.body.weekdays }));
route('PUT', '/cook/price', async (r) => schedule.setPrice(r.app.m3, who(r), who(r), { minor: r.body.minor, currency: r.body.currency, effectiveFrom: r.body.effectiveFrom }));
route('POST', '/cook/unavailable', async (r) => schedule.markUnavailable(r.app.m3, who(r), who(r), { from: r.body.from, to: r.body.to, reason: r.body.reason }));
route('PUT', '/cook/menu', async (r) => menu.publishMenu(r.app.m3, who(r), who(r), r.body.weekStart, r.body.entries ?? []));
route('GET', '/cook/day', async (r) => getCookDay(r.app.m4, who(r), who(r), r.query.get('day') ?? await today(r)));
route('POST', '/cook/ready', async (r) => cooks.markReady(r.app.m3, who(r), who(r), String(r.body.mealRef ?? '')));

// ---- operations (M3, M4, M5, M6): the modules check the role; staff must have finished the second step ----
route('GET', '/ops/daily', async (r) => {
  const day = r.query.get('day') ?? await today(r);
  return { day, ...(await m6.dailyView(r.app.m6, who(r))), capacity: await capacityShortfall(r.app.m4, who(r), day) };
});
route('GET', '/ops/alerts', async (r) => m6.listAlerts(r.app.m6, who(r), { state: (r.query.get('state') as any) || undefined }));
route('POST', '/ops/alerts/:id/acknowledge', async (r) => m6.acknowledgeAlert(r.app.m6, who(r), r.params.id));
route('POST', '/ops/alerts/:id/resolve', async (r) => m6.resolveAlert(r.app.m6, who(r), r.params.id, r.body.note ?? ''));
route('GET', '/ops/cases', async (r) => m6.listCases(r.app.m6, who(r), { state: r.query.get('state') || undefined }));
route('GET', '/ops/cases/:id', async (r) => m6.getCase(r.app.m6, { account: who(r) }, r.params.id));
route('POST', '/ops/cases/:id/accept', async (r) => m6.acceptReport(r.app.m6, who(r), r.params.id, r.body.reason ?? ''));
route('POST', '/ops/cases/:id/refuse', async (r) => m6.refuseReport(r.app.m6, who(r), r.params.id, r.body.reason ?? ''));
route('POST', '/ops/cases/:id/decide', async (r) => m6.decideCause(r.app.m6, who(r), r.params.id, { cause: r.body.cause, reason: r.body.reason ?? '' }));
route('GET', '/ops/cooks', async (r) => listCooksForOps(r.app.m3, who(r)));
route('POST', '/ops/cooks', async (r) => cooks.inviteCook(r.app.m3, who(r), { phone: r.body.phone, email: r.body.email, displayName: r.body.displayName }));
route('POST', '/ops/cooks/:id/check', async (r) => cooks.recordCookCheck(r.app.m3, who(r), r.params.id, r.body.kind ?? 'checked'));
route('POST', '/ops/cooks/:id/registration', async (r) => cooks.recordRegistration(r.app.m3, who(r), r.params.id, r.body.number ?? ''));
route('POST', '/ops/cooks/:id/status', async (r) => cooks.setCookStatus(r.app.m3, who(r), r.params.id, r.body.status, r.body.reason ?? ''));
route('PUT', '/ops/cooks/:id/areas', async (r) => cooks.assignDeliveryAreas(r.app.m3, who(r), r.params.id, r.body.areas ?? []));
route('GET', '/ops/riders', async (r) => m5.listRiders(r.app.m5, who(r)));
route('POST', '/ops/riders', async (r) => m5.inviteRider(r.app.m5, who(r), { phone: r.body.phone, email: r.body.email, displayName: r.body.displayName }));
route('POST', '/ops/riders/:id/check', async (r) => m5.recordRiderCheck(r.app.m5, who(r), r.params.id, r.body.kind ?? 'checked'));
route('POST', '/ops/riders/:id/status', async (r) => m5.setRiderStatus(r.app.m5, who(r), r.params.id, r.body.status, r.body.reason ?? ''));
route('GET', '/ops/deliveries', async (r) => {
  const day = r.query.get('day') ?? await today(r);
  return { day, tasks: await m5.getDeliveryRecord(r.app.m5, { account: who(r) }, { day }), groups: await m5.suggestRunGroups(r.app.m5, who(r), day), allocation: await getAllocation(r.app.m4, { account: who(r) }, day) };
});
route('POST', '/ops/deliveries/assign', async (r) => m5.assignRider(r.app.m5, who(r), r.body.taskIds ?? [], r.body.riderId));

// ---- rider (M5): her own tasks for today; each action carries a key from the phone, so a repeat changes nothing ----
const phoneAction = (r: Req) => ({ actionKey: String(r.body.actionKey ?? randomUUID()), phoneTime: new Date(r.body.phoneTime ?? r.app.ctx.clock.now()), clockDiffSeconds: Number(r.body.clockDiffSeconds ?? 0) });
route('GET', '/rider/tasks', async (r) => {
  const day = await today(r), reasons = await getParameter(r.app.ctx, 'm5.failed_delivery_reasons');
  return { day, serverTime: r.app.ctx.clock.now().toISOString(), failReasons: reasons.set ? reasons.value : [], tasks: await getMyTasks(r.app.m5, who(r), day) };
});
route('POST', '/rider/tasks/:id/pickup', async (r) => m5.markPickedUp(r.app.m5, who(r), r.params.id, phoneAction(r)));
route('POST', '/rider/tasks/:id/deliver', async (r) => m5.markDelivered(r.app.m5, who(r), r.params.id, { ...phoneAction(r), kind: r.body.kind === 'at_reception' ? 'at_reception' : 'delivered', photo: r.body.photo }));
route('POST', '/rider/tasks/:id/not-delivered', async (r) => m5.markNotDelivered(r.app.m5, who(r), r.params.id, { ...phoneAction(r), reason: String(r.body.reason ?? '') }));
route('POST', '/rider/tasks/:id/return', async (r) => m5.markReturned(r.app.m5, who(r), r.params.id, phoneAction(r)));
route('POST', '/rider/tasks/:id/box', async (r) => m5.recordBoxEvent(r.app.m5, who(r), r.params.id, r.body.type, phoneAction(r)));

// ---- finance and parameters (M7, M1) ----
route('GET', '/finance/month/:month', async (r) => m7.getMonthView(r.app.m7, who(r), r.params.month));
route('POST', '/finance/month/:month/close', async (r) => m7.closeMonth(r.app.m7, who(r), r.params.month));
route('GET', '/finance/ledger', async (r) => m7.getLedger(r.app.m7, who(r), { month: r.query.get('month') || undefined }));
route('POST', '/finance/payouts/run', async (r) => m7.runWeeklyPayout(r.app.m7, who(r), { day: r.body.day }));
route('POST', '/finance/payouts/retry', async (r) => m7.retryFailedPayouts(r.app.m7, who(r)));
route('GET', '/parameters', async (r) => listParameters(r.app.ctx, who(r)));
route('POST', '/parameters/:name', async (r) => proposeParameterValue(r.app.ctx, who(r), r.params.name, r.body.value, new Date(r.body.effectiveFrom)));
route('POST', '/parameters/values/:id/approve', async (r) => approveParameterValue(r.app.ctx, who(r), r.params.id));

// ---- local only: the "handset" and the fake payment provider (DEC-046). These routes exist only because the config is 'local'. ----
route('GET', '/dev/handset', async (r) => {
  const id = (await r.app.ctx.db.query(`select id from m1.account where phone=$1 or email=$2`, [accounts.normPhone(r.query.get('identifier') ?? ''), accounts.normEmail(r.query.get('identifier') ?? '')])).rows[0]?.id;
  if (!id) return [];
  return (await r.app.ctx.db.query(`select at, channel, purpose, body from m8.sink where account_id=$1 order by id desc limit 5`, [id])).rows;
}, { open: true });
route('POST', '/dev/payments/:ref/confirm', async (r) => m7.paymentConfirmed(r.app.m7, r.params.ref), { open: true });
route('POST', '/dev/payments/:ref/fail', async (r) => m7.paymentFailed(r.app.m7, r.params.ref), { open: true });

const STATUS: Record<string, number> = { not_signed_in: 401, not_authorised: 403, not_found: 404 };

export function createHttpServer(app: App): Server {
  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body, (_, v) => (typeof v === 'bigint' ? Number(v) : v)));
    };
    // Local screens run on another port, so the browser needs these headers.
    res.setHeader('access-control-allow-origin', req.headers.origin ?? '*');
    res.setHeader('access-control-allow-headers', 'authorization, content-type');
    res.setHeader('access-control-allow-methods', 'GET, POST, PUT, OPTIONS');
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    try {
      const url = new URL(req.url ?? '/', 'http://local');
      const hit = routes.map((rt) => ({ rt, m: rt.method === req.method ? rt.re.exec(url.pathname) : null })).find((x) => x.m);
      if (!hit) return send(404, { error: 'not_found' });
      const chunks: Buffer[] = []; let size = 0;
      for await (const c of req) { size += (c as Buffer).length; if (size > MAX_FILE_BYTES * 2) return send(413, { error: 'file_too_large' }); chunks.push(c as Buffer); }
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
      const me = token ? await signin.authenticate(app.ctx, token) : null;
      if (!hit.rt.open && !me) return send(401, { error: 'not_signed_in' });
      // Staff must finish the second step before anything else (M1 sign-in rules).
      if (me && !me.secondStepDone && !url.pathname.startsWith('/auth/') && !hit.rt.open) return send(403, { error: 'second_step_required' });
      const params = Object.fromEntries(hit.rt.keys.map((k, i) => [k, decodeURIComponent(hit.m![i + 1])]));
      send(200, (await hit.rt.handler({ app, me, params, query: url.searchParams, body })) ?? { ok: true });
    } catch (e: any) {
      if (e instanceof Refused) return send(STATUS[e.code] ?? 400, { error: e.code });
      if (e instanceof SyntaxError) return send(400, { error: 'bad_json' });
      console.error(e);
      send(500, { error: 'server_error' });
    }
  });
}
