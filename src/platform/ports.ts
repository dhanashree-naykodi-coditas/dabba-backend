import type { Q } from './db.js';

/** M8 contract used by M1 (SendVerificationCode). Local stand-in writes to a table. */
export interface MessageSink {
  sendVerificationCode(a: { accountId: string; channel: 'sms' | 'email'; to: string; purpose: string; code: string; at: Date }): Promise<void>;
}
export class DbMessageSink implements MessageSink {
  constructor(private q: Q) {}
  async sendVerificationCode(a: { accountId: string; channel: 'sms' | 'email'; to: string; purpose: string; code: string; at: Date }) {
    await this.q.query(
      `insert into m8.sink(at,channel,account_id,recipient,purpose,body) values ($1,$2,$3,$4,$5,$6)`,
      [a.at, a.channel, a.accountId, a.to, a.purpose, `Your Dabba code is ${a.code}`],
    );
  }
}

/** Is this actor assigned to this subject? Filled by M4/M5 later; default denies everything. */
export interface AssignmentResolver {
  isAssigned(actorId: string, subjectId: string, infoType: string): Promise<boolean>;
}
export const noAssignments: AssignmentResolver = { isAssigned: async () => false };
