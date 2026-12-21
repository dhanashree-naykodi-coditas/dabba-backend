import { alert, db, loadMeal, M4, now, type M4Ctx } from './core.js';
import { reassignCook, syncMeal } from './allocate.js';
import { getCook } from '../m3/support.js';

const TYPES = ['MealDayChanged', 'CookAvailabilityChanged', 'CookStatusChanged', 'CapacityReduced', 'RedirectOutsideArea'];

async function handle(m4: M4Ctx, type: string, p: any) {
  if (type === 'MealDayChanged') {
    const m = await loadMeal(m4, { subscriptionId: p.subscriptionId, day: p.day });
    if (m) await syncMeal(m4, m.mealDayId); // from M2's state now, not from the order events arrived
  } else if (type === 'CookAvailabilityChanged') {
    await reassignCook(m4, p.cookId, { from: p.from, to: p.to });
  } else if (type === 'CookStatusChanged') {
    const cook = await getCook(m4.m3, p.cookId);
    if (cook.status === 'suspended' || cook.status === 'left' || cook.registration_state === 'invalid') await reassignCook(m4, p.cookId);
  } else if (type === 'CapacityReduced') {
    // Which meals move when a cook lowers capacity below what is allocated is not decided (OQ-067): nothing moves; operations is told.
    await alert(m4, 'capacity_below_allocated', `${p.cookId}:${p.day}`, `cap:${p.cookId}:${p.day}:${p.capacity}`);
  } else if (type === 'RedirectOutsideArea') {
    await alert(m4, 'redirect_outside_area', p.requestId, `redirect:${p.requestId}:${p.cookId}`); // M4-FR-19: not refused
  }
}

/**
 * Handle the events M2 and M3 sent, each once (M4-FR-14). A handler that cannot finish (a setting not set, M3 unavailable)
 * leaves its event unhandled to be tried again; nothing is allocated on missing data.
 */
export async function consume(m4: M4Ctx) {
  const rows = (await db(m4).query(
    `select o.key, o.type, o.payload from platform.outbox o
     where o.type = any($1) and not exists (select 1 from platform.handled_event h where h.receiver='M4' and h.key=o.key) order by o.created_at, o.key`, [TYPES])).rows;
  let handled = 0, waiting = 0;
  for (const r of rows) {
    try {
      await handle(m4, r.type, r.payload);
      await db(m4).query(`insert into platform.handled_event(receiver,key,handled_at) values ('M4',$1,$2) on conflict do nothing`, [r.key, now(m4)]);
      handled++;
    } catch { waiting++; }
  }
  return { handled, waiting };
}
void M4;
