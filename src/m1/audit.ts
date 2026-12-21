import type { Q } from '../platform/db.js';

export const changeRecord = (q: Q, at: Date, kind: string, actor: string | null, target: string, oldV: unknown, newV: unknown) =>
  q.query(`insert into m1.change_record(at,kind,actor,target,old_value,new_value) values ($1,$2,$3,$4,$5,$6)`,
    [at, kind, actor, target, oldV === undefined ? null : JSON.stringify(oldV), newV === undefined ? null : JSON.stringify(newV)]);

/** Holds ids and reason codes only, never personal data content (M1-FR-014). */
export const accessRecord = (q: Q, at: Date, kind: string, actor: string | null, recordRef: string | null, detail: string) =>
  q.query(`insert into m1.access_record(at,kind,actor,record_ref,detail) values ($1,$2,$3,$4,$5)`, [at, kind, actor, recordRef, detail]);
