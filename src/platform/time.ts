// One place for "business day" and cutoff instants (DEC-021). Days are 'YYYY-MM-DD' strings in the business time zone.

function offsetMinutes(at: Date, tz: string): number {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60000);
}

export const businessDay = (at: Date, tz: string) => new Date(at.getTime() + offsetMinutes(at, tz) * 60000).toISOString().slice(0, 10);

export function addDays(day: string, n: number) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
/** Monday = 0 … Sunday = 6. */
export const weekdayIndex = (day: string) => (new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7;

/** The instant a wall-clock time on a business day happens in the business time zone. */
export function wallToUtc(day: string, hhmm: string, tz: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, h, mi);
  let t = guess - offsetMinutes(new Date(guess), tz) * 60000;
  const second = guess - offsetMinutes(new Date(t), tz) * 60000;
  if (second !== t) t = second;
  return new Date(t);
}

/** A cutoff is "a time, N days before the day it protects" (M1 kind 'cutoff'). */
export const cutoffInstant = (day: string, c: { time: string; days_before: number }, tz: string) =>
  wallToUtc(addDays(day, -c.days_before), c.time, tz);

/** Same day-of-month n months later; clamped to the month's last day. */
export function addMonths(day: string, n: number) {
  const [y, m, d] = day.split('-').map(Number);
  const last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m - 1 + n, Math.min(d, last))).toISOString().slice(0, 10);
}
export const WEEKDAY_NAMES = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
