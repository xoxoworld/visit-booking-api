/**
 * Adds demo visit slots for the next 14 days: weekdays 10:00, 13:00 and 15:00 KST, one hour each.
 * Existing slots are kept. Usage: npm run seed-slots
 */
import { loadConfig } from "../src/config.ts";
import { migrate, openDb } from "../src/db.ts";

const config = loadConfig();
const db = await openDb(config.databaseUrl, config.dataDir);
await migrate(db);

const slots: { startsAt: string; endsAt: string }[] = [];
const today = new Date();
for (let d = 1; d <= 14; d++) {
  const day = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() + d));
  const weekday = day.getUTCDay();
  if (weekday === 0 || weekday === 6) continue;
  for (const hourKst of [10, 13, 15]) {
    const start = new Date(day.getTime() + (hourKst - 9) * 3_600_000);
    slots.push({ startsAt: start.toISOString(), endsAt: new Date(start.getTime() + 3_600_000).toISOString() });
  }
}
const { rows } = await db.query(
  `insert into slots (starts_at, ends_at)
   select (s->>'startsAt')::timestamptz, (s->>'endsAt')::timestamptz from jsonb_array_elements($1::jsonb) s
   on conflict (starts_at) do nothing returning id`,
  [JSON.stringify(slots)],
);
await db.close();
console.log(`slots added: ${rows.length} (of ${slots.length})`);
