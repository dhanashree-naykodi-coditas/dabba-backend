import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Db } from './db.js';

export async function runMigrations(db: Db, dir = join(process.cwd(), 'migrations')) {
  const exists = await db.query(`select to_regclass('platform.migration') as t`);
  const done = new Set<string>(
    exists.rows[0].t ? (await db.query('select name from platform.migration')).rows.map((r) => r.name) : [],
  );
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    if (done.has(f)) continue;
    await db.tx(async (q) => {
      await q.query(readFileSync(join(dir, f), 'utf8'));
      await q.query('insert into platform.migration(name) values ($1)', [f]);
    });
  }
}
