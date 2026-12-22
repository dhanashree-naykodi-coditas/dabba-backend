import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { signin, accounts, Refused } from '../m1/index.js';
import { rolesOf } from '../m1/roles.js';
import { getParameter } from '../m1/parameters.js';
import * as m2 from '../m2/index.js';
import * as m6 from '../m6/index.js';
import * as m7 from '../m7/index.js';
import { getCookPublicView, getOwnOverview } from '../m3/views.js';
import * as cooks from '../m3/cooks.js';
import * as schedule from '../m3/schedule.js';
import * as menu from '../m3/menu.js';
import { getCookDay } from '../m4/views.js';
import { businessDay } from '../platform/time.js';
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
route('POST', '/subscriptions/:id/report', async (r) => m6.reportIssue(r.app.m6, who(r), { subscriptionId: r.params.id, day: r.body.day, types: r.body.types ?? [], text: r.body.text, dietIssue: !!r.body.dietIssue, photoRefs: [], key: key(r) }));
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
      const chunks: Buffer[] = []; for await (const c of req) chunks.push(c as Buffer);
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
