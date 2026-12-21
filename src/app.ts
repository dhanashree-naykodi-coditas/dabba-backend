import type { Config } from './platform/config.js';
import type { Clock } from './platform/clock.js';
import type { Db } from './platform/db.js';
import type { AssignmentResolver } from './platform/ports.js';
import { createCtx } from './m1/index.js';
import { LocalChannels, type Channels } from './m8/channels.js';
import { VerificationSink } from './m8/verification.js';
import type { M8Ctx } from './m8/context.js';
import { LocalM4, type M2Ctx, type M4Port } from './m2/support.js';
import { customerView } from './m2/views.js';
import { noAllocations, noCustomers, type AllocationView, type CustomerView, type M3Ctx } from './m3/support.js';

/** Wires the modules together for local use: M1 sends its codes through M8. */
export function createApp(config: Config, o: { clock?: Clock; assignments?: AssignmentResolver; db?: Db; channels?: Channels; allocations?: AllocationView; customers?: CustomerView; m4?: M4Port } = {}) {
  const ctx = createCtx(config, o);
  const channels = o.channels ?? new LocalChannels(ctx.db);
  const m8: M8Ctx = { ctx, channels };
  ctx.sink = new VerificationSink(m8);
  const m3: M3Ctx = { ctx, m8, allocations: o.allocations ?? noAllocations, customers: o.customers ?? noCustomers };
  const m2: M2Ctx = { m3, m8, m4: o.m4 ?? new LocalM4(m3) };
  if (!o.customers) m3.customers = customerView(m2); // M3 asks M2 who has a restriction (M3-FR-17)
  return { ctx, m8, m3, m2, channels };
}
