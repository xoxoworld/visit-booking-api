/**
 * Daily demo reset (GitHub Actions, 04:00 KST): deletes all bookings, past slots and demo-added slots,
 * refills the next 14 days and recreates the 5 seed bookings. Usage: npm run reset-demo
 */
import { loadConfig } from "../src/config.ts";
import { migrate, openDb } from "../src/db.ts";
import { resetDemo } from "../src/demo.ts";

const config = loadConfig();
const db = await openDb(config.databaseUrl, config.dataDir);
await migrate(db);
const result = await resetDemo(db, new Date());
await db.close();
console.log("demo reset:", result);
