import { listAccountsWithRole, type Role } from '../m1/roles.js';
import type { M8Ctx } from './context.js';

/** Role recipients come from M1 (M8-FR-02, M8-FR-18). */
export const accounts_listByRole = (m8: M8Ctx, role: Role) => listAccountsWithRole(m8.ctx, { module: 'M8' }, role);
