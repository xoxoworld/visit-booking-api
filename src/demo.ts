import type { Db } from "./db.ts";

const HOUR = 3_600_000;
const KST_OFFSET = 9 * HOUR;
const DAYS = 14;
const HOURS_KST = [10, 13, 15];

/** Demo visit slots: 14 days from today in KST, weekdays at 10, 13 and 15 (one hour), skipping times already started. */
export function demoSlots(now: Date): { startsAt: string; endsAt: string }[] {
  const kstNow = new Date(now.getTime() + KST_OFFSET);
  const [y, m, d] = [kstNow.getUTCFullYear(), kstNow.getUTCMonth(), kstNow.getUTCDate()];
  const slots = [];
  for (let day = 0; day < DAYS; day++) {
    const weekday = new Date(Date.UTC(y, m, d + day)).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    for (const hour of HOURS_KST) {
      const start = Date.UTC(y, m, d + day, hour) - KST_OFFSET;
      if (start <= now.getTime()) continue;
      slots.push({ startsAt: new Date(start).toISOString(), endsAt: new Date(start + HOUR).toISOString() });
    }
  }
  return slots;
}

/**
 * Daily demo reset: deletes every booking and past slot, then adds demoSlots.
 * One statement (data-modifying CTEs), so it is atomic even over a pool where
 * consecutive queries may use different connections.
 */
export async function resetDemo(db: Db, now: Date) {
  const { rows } = await db.query<{ deletedBookings: number; deletedSlots: number; addedSlots: number }>(
    `with b as (delete from bookings returning 1),
          s as (delete from slots where starts_at <= $1 returning 1),
          i as (insert into slots (starts_at, ends_at)
                select (x->>'startsAt')::timestamptz, (x->>'endsAt')::timestamptz
                  from jsonb_array_elements($2::jsonb) x
                on conflict (starts_at) do nothing
                returning 1)
     select (select count(*) from b)::int as "deletedBookings",
            (select count(*) from s)::int as "deletedSlots",
            (select count(*) from i)::int as "addedSlots"`,
    [now.toISOString(), JSON.stringify(demoSlots(now))],
  );
  return rows[0]!;
}
