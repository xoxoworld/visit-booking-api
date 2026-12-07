/**
 * Adds demo visit slots (see demoSlots: 14 days from today in KST, weekdays 10:00, 13:00 and 15:00).
 * Existing slots and bookings are kept. Usage: npm run seed-slots
 */
import { loadConfig } from "../src/config.ts";
import { migrate, openDb } from "../src/db.ts";
import { demoSlots } from "../src/demo.ts";

const config = loadConfig();
const db = await openDb(config.databaseUrl, config.dataDir);
await migrate(db);

const slots = demoSlots(new Date());
const { rows } = await db.query(
  `insert into slots (starts_at, ends_at)
   select (s->>'startsAt')::timestamptz, (s->>'endsAt')::timestamptz from jsonb_array_elements($1::jsonb) s
   on conflict (starts_at) do nothing returning id`,
  [JSON.stringify(slots)],
);
await db.close();
console.log(`slots added: ${rows.length} (of ${slots.length})`);
