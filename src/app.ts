import type { Config } from './platform/config.js';
import type { Clock } from './platform/clock.js';
import type { Db } from './platform/db.js';
import type { AssignmentResolver } from './platform/ports.js';
import { createCtx } from './m1/index.js';
import { LocalChannels, type Channels } from './m8/channels.js';
import { VerificationSink } from './m8/verification.js';
import type { M8Ctx } from './m8/context.js';
import { noAllocations, noCustomers, type AllocationView, type CustomerView, type M3Ctx } from './m3/support.js';

/** Wires the modules together for local use: M1 sends its codes through M8. */
export function createApp(config: Config, o: { clock?: Clock; assignments?: AssignmentResolver; db?: Db; channels?: Channels; allocations?: AllocationView; customers?: CustomerView } = {}) {
  const ctx = createCtx(config, o);
  const channels = o.channels ?? new LocalChannels(ctx.db);
  const m8: M8Ctx = { ctx, channels };
  ctx.sink = new VerificationSink(m8);
  const m3: M3Ctx = { ctx, m8, allocations: o.allocations ?? noAllocations, customers: o.customers ?? noCustomers };
  return { ctx, m8, m3, channels };
}
