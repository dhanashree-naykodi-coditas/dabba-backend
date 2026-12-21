import type { Q } from './db.js';

/** Put an event in the outbox. Same key twice = one event (M1-FR-021). */
export async function emit(q: Q, key: string, type: string, payload: unknown, at: Date) {
  await q.query(
    `insert into platform.outbox(key,type,payload,created_at) values ($1,$2,$3,$4) on conflict (key) do nothing`,
    [key, type, JSON.stringify(payload), at],
  );
}

/** Receiver side: run fn only the first time this receiver sees this key. */
export async function handleOnce(q: Q, receiver: string, key: string, at: Date, fn: () => Promise<void>) {
  const r = await q.query(
    `insert into platform.handled_event(receiver,key,handled_at) values ($1,$2,$3) on conflict do nothing`,
    [receiver, key, at],
  );
  if (r.rowCount === 0) return false;
  await fn();
  return true;
}

/** Receivers decide from the record's state, not arrival order: apply only a newer version. */
export const isNewer = (current: number | null, incoming: number) => current === null || incoming > current;
