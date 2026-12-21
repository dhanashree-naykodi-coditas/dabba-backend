import { loadConfig } from '../src/platform/config.js';
import { Db } from '../src/platform/db.js';
import { runMigrations } from '../src/platform/migrate.js';
const db = new Db(loadConfig().databaseUrl);
await runMigrations(db);
await db.end();
console.log('Migrations applied.');
