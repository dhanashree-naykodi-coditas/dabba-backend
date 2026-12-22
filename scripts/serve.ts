// Local API for the web screens (DEC-046). Also runs the background jobs the worker would run: each module reads the events meant for it.
import { loadConfig } from '../src/platform/config.js';
import { runMigrations } from '../src/platform/migrate.js';
import { createApp } from '../src/app.js';
import { createHttpServer } from '../src/http/server.js';
import { consume as m4 } from '../src/m4/events.js';
import { consume as m5 } from '../src/m5/tasks.js';
import { consume as m6 } from '../src/m6/alerts.js';
import { consume as m7 } from '../src/m7/meals.js';
import { consume as m8 } from '../src/m8/extras.js';
import { releaseExpiredHolds } from '../src/m2/subscriptions.js';
import { processDue } from '../src/m8/delivery.js';

const app = createApp(loadConfig());
await runMigrations(app.ctx.db);
const jobs: [string, () => Promise<unknown>][] = [
  ['M4', () => m4(app.m4)], ['M5', () => m5(app.m5)], ['M6', () => m6(app.m6)], ['M7', () => m7(app.m7)], ['M8', () => m8(app.m8)],
  ['M2 holds', () => releaseExpiredHolds(app.m2)], ['M8 delivery', () => processDue(app.m8)],
];
let busy = false;
setInterval(async () => {
  if (busy) return; busy = true;
  for (const [name, job] of jobs) { try { await job(); } catch (e) { console.error(`job ${name}:`, (e as Error).message); } }
  busy = false;
}, 3000);

const port = Number(process.env.PORT ?? 8787);
createHttpServer(app).listen(port, () => console.log(`Dabba local API on http://localhost:${port} (env: local)`));
