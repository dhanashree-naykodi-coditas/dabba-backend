import { Db } from '../platform/db.js';
import { DbMessageSink, noAssignments, type AssignmentResolver } from '../platform/ports.js';
import { systemClock, type Clock } from '../platform/clock.js';
import type { Config } from '../platform/config.js';
import type { Ctx } from './context.js';
import * as access from './access.js';
import * as accounts from './accounts.js';
import * as roles from './roles.js';
import * as parameters from './parameters.js';
import * as signin from './signin.js';
import * as compliance from './compliance.js';

export function createCtx(config: Config, o: { clock?: Clock; assignments?: AssignmentResolver; db?: Db } = {}): Ctx {
  const db = o.db ?? new Db(config.databaseUrl);
  return { db, clock: o.clock ?? systemClock, sink: new DbMessageSink(db), config, assignments: o.assignments ?? noAssignments };
}

/** Authenticate the token, then decide. Staff roles count only after the second step. */
export async function authorize(ctx: Ctx, token: string, action: string, info: string, subject?: string) {
  const p = await signin.authenticate(ctx, token);
  if (!p) return { allow: false, reason: 'no_session' };
  let r = await roles.rolesOf(ctx.db, p.accountId, ctx.clock.now());
  if (!p.secondStepDone) r = r.filter((x) => !roles.STAFF_ROLES.includes(x));
  return access.checkAccess(ctx, p.accountId, action, info, subject, r);
}

export { access, accounts, roles, parameters, signin, compliance };
export { Refused } from './context.js';
