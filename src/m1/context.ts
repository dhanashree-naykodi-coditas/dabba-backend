import type { Db } from '../platform/db.js';
import type { Clock } from '../platform/clock.js';
import type { Config } from '../platform/config.js';
import type { AssignmentResolver, MessageSink } from '../platform/ports.js';

export interface Ctx {
  db: Db; clock: Clock; sink: MessageSink; config: Config; assignments: AssignmentResolver;
}
export class Refused extends Error {
  constructor(public code: string) { super(code); }
}
/** Who is calling, for module-to-module operations. */
export interface Caller { module: string }
