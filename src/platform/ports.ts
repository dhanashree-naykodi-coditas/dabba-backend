/** M8 contract used by M1 (SendVerificationCode). Implemented by M8 (src/m8/verification.ts). */
export interface MessageSink {
  sendVerificationCode(a: { accountId: string; channel: 'sms' | 'email'; to: string; purpose: string; code: string; at: Date }): Promise<void>;
}
/** Is this actor assigned to this subject? Filled by M4/M5 later; default denies everything. */
export interface AssignmentResolver {
  isAssigned(actorId: string, subjectId: string, infoType: string): Promise<boolean>;
}
export const noAssignments: AssignmentResolver = { isAssigned: async () => false };
