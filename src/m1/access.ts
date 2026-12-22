import { rolesOf, OPS_INTERFACE_ROLES, type Role } from './roles.js';
import type { Ctx } from './context.js';

type Cond = 'own' | 'assigned' | 'any';
interface Rule { roles: Role[]; action: string; info: string; cond: Cond }
const OPS = OPS_INTERFACE_ROLES;
const ALL: Role[] = ['customer', 'cook', 'rider', 'operations', 'lead', 'administrator', 'finance'];
const rule = (roles: Role[], action: string, info: string, cond: Cond = 'any'): Rule => ({ roles, action, info, cond });

/** Explicit allow list. Anything not here is denied (M1-NFR-01). Working assumption DEC-019; fields wait for OQ-042. */
export const PERMISSION_RULES: Rule[] = [
  // interfaces (M1-FR-003)
  rule(['customer'], 'open', 'interface:customer'),
  rule(['cook'], 'open', 'interface:cook'),
  rule(['rider'], 'open', 'interface:rider'),
  rule(OPS, 'open', 'interface:operations'),
  rule(ALL, 'view', 'account', 'own'),
  rule(['customer'], 'view', 'cook.public'),
  // cook: allergies and preferences of meals allocated to her; no phone, email, address
  ...['customer.display_name', 'customer.allergies', 'customer.preferences'].map((i) => rule(['cook'], 'view', i, 'assigned')),
  // rider: delivery details for her tasks; never allergies
  ...['customer.display_name', 'customer.address', 'customer.handover', 'customer.reach', 'cook.pickup'].map((i) => rule(['rider'], 'view', i, 'assigned')),
  // operations: all customer and cook information (REQ-026)
  ...['customer.display_name', 'customer.contact', 'customer.address', 'customer.allergies', 'customer.preferences', 'customer.profile',
    'cook.profile', 'cook.contact', 'cook.address', 'cook.public', 'cook.pickup'].map((i) => rule(OPS, 'view', i)),
  rule(OPS, 'record', 'personal_data_view'),
  rule(OPS, 'view', 'delivery_log'),
  rule(OPS, 'view', 'uploaded_file'),
  rule(['lead', 'administrator'], 'approve', 'template'),
  rule(OPS, 'create', 'account.cook'),
  // M4: operations assigns by hand and reads allocations; a cook reads her own day list
  rule(OPS, 'assign', 'allocation'),
  rule(OPS, 'view', 'allocation'),
  rule(['cook'], 'view', 'cook_day_list', 'own'),
  // M5: riders are checked, activated and suspended like cooks; operations assigns and reads the delivery record
  rule(OPS, 'check', 'rider'), rule(OPS, 'activate', 'rider'), rule(OPS, 'suspend', 'rider'),
  rule(['lead', 'administrator'], 'reinstate', 'rider'), rule(['lead', 'administrator'], 'remove', 'rider'),
  rule(OPS, 'assign', 'delivery'), rule(OPS, 'view', 'delivery_record'),
  // M2: operations enters a request for a customer who called (M2-FR-24)
  rule(OPS, 'enter', 'customer.request'),
  // M3 cooks and menus
  rule(['cook'], 'manage', 'cook.own', 'own'),
  rule(OPS, 'manage', 'cook.any'),
  rule(OPS, 'suspend', 'cook'),
  rule(OPS, 'activate', 'cook'),
  rule(OPS, 'check', 'cook'),
  rule(['lead', 'administrator'], 'reinstate', 'cook'),
  rule(['lead', 'administrator'], 'remove', 'cook'),
  rule(OPS, 'assign', 'delivery_areas'),
  rule(OPS, 'edit', 'dietary_list'),
  rule(OPS, 'view', 'cook_review'),
  rule(OPS, 'create', 'account.rider'),
  // M6: operations handles alerts and cases; the lead and administrator review contested decisions
  rule(OPS, 'handle', 'alert'), rule(OPS, 'view', 'alert'), rule(OPS, 'view', 'case'), rule(OPS, 'decide', 'case'), rule(OPS, 'accept', 'report'),
  rule(OPS, 'approve', 'exception'), rule(['lead', 'administrator'], 'view', 'undecided'), rule(['lead', 'administrator'], 'review', 'contest'),
  // M7: customers and cooks see their own money; finance reads the ledger and runs payouts; the lead or an administrator closes a month and approves refunds
  rule(['customer'], 'view', 'balance', 'own'), rule(['cook'], 'view', 'earnings', 'own'),
  rule(['finance', 'lead', 'administrator'], 'view', 'ledger'), rule(['finance', 'administrator'], 'run', 'payout'),
  rule(['finance', 'administrator'], 'request', 'refund'), rule(['lead', 'administrator'], 'approve', 'refund'), rule(['lead', 'administrator'], 'close', 'month'),
  // administrator
  rule(['administrator'], 'assign', 'role'),
  rule(['administrator'], 'remove', 'role'),
  rule(['administrator'], 'create', 'account.staff'),
  rule(['administrator'], 'deactivate', 'account'),
  rule(['operations', 'lead', 'administrator', 'finance'], 'view', 'parameter'),
  rule(['administrator'], 'propose', 'parameter'),
  rule(['administrator'], 'approve', 'parameter'),
  rule(['administrator'], 'record', 'incident'),
];

export interface Decision { allow: boolean; reason: string }

/**
 * The one access decision (W2). Default deny; fails closed on any error.
 * `reason` is for logs only: it is the same whether or not the subject exists (M1-EC-08).
 */
export async function checkAccess(
  ctx: Ctx, accountId: string, action: string, info: string, subject?: string, rolesOverride?: Role[],
): Promise<Decision> {
  try {
    const roles = rolesOverride ?? (await rolesOf(ctx.db, accountId, ctx.clock.now()));
    if (!roles.length) return { allow: false, reason: 'no_role' };
    for (const r of PERMISSION_RULES) {
      if (r.action !== action || r.info !== info || !r.roles.some((x) => roles.includes(x))) continue;
      if (r.cond === 'any') return { allow: true, reason: 'rule' };
      if (r.cond === 'own' && subject === accountId) return { allow: true, reason: 'rule' };
      if (r.cond === 'assigned' && subject && (await ctx.assignments.isAssigned(accountId, subject, info))) return { allow: true, reason: 'rule' };
    }
    return { allow: false, reason: 'no_rule' };
  } catch {
    return { allow: false, reason: 'error' }; // fail closed (M1-NFR-01)
  }
}
