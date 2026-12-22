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
import { noPickups, type M4Ctx, type PickupView } from './m4/core.js';
import { RealM4 } from './m4/holds.js';
import type { M5Ctx } from './m5/core.js';
import { collected } from './m5/tasks.js';
import type { M6Ctx, M7Port } from './m6/core.js';
import { LocalGateway, type M7Ctx, type PaymentGateway } from './m7/core.js';
import { RealM7 } from './m7/instructions.js';
import { allocationView } from './m4/views.js';
import { noAllocations, noCustomers, type AllocationView, type CustomerView, type M3Ctx } from './m3/support.js';

/** Wires the modules together for local use: M1 sends its codes through M8. */
export function createApp(config: Config, o: { clock?: Clock; assignments?: AssignmentResolver; db?: Db; channels?: Channels; allocations?: AllocationView; customers?: CustomerView; m4?: M4Port; m7?: M7Port; gateway?: PaymentGateway; localM4?: boolean; pickups?: PickupView } = {}) {
  const ctx = createCtx(config, o);
  const channels = o.channels ?? new LocalChannels(ctx.db);
  const m8: M8Ctx = { ctx, channels };
  ctx.sink = new VerificationSink(m8);
  const m3: M3Ctx = { ctx, m8, allocations: o.allocations ?? noAllocations, customers: o.customers ?? noCustomers };
  const m2: M2Ctx = { m3, m8, m4: o.m4 ?? new LocalM4(m3) };
  const m4: M4Ctx = { m2, m3, m8, pickups: o.pickups ?? noPickups };
  if (!o.m4 && !o.localM4) m2.m4 = new RealM4(m4); // M2 asks the real M4 for suggestions and room
  if (!o.customers) m3.customers = customerView(m2); // M3 asks M2 who has a restriction (M3-FR-17)
  if (!o.allocations && !o.localM4) m3.allocations = allocationView(m4); // M3 asks M4 how many meals a cook has (M3-FR-20)
  const m5: M5Ctx = { m2, m3, m4, m8 };
  if (!o.pickups) m4.pickups = { collected: (cookId, day) => collected(m5, cookId, day) }; // M4 seals a cook's list once M5 shows her meals collected
  const m7: M7Ctx = { m2, m3, m4, m5, m8, gateway: o.gateway ?? new LocalGateway() };
  const m6: M6Ctx = { m2, m3, m4, m5, m8, m7: o.m7 ?? new RealM7(m7) }; // M6 talks to the real M7 unless a stand-in is passed
  return { ctx, m8, m3, m2, m4, m5, m6, m7, channels };
}
