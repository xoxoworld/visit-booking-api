/**
 * Creates an admin account.
 * Usage: ADMIN_PASSWORD='...' npm run create-admin -- admin@example.com
 */
import { createAdmin } from "../src/auth.ts";
import { loadConfig } from "../src/config.ts";
import { migrate, openDb } from "../src/db.ts";

const email = process.argv[2];
const password = process.env.ADMIN_PASSWORD ?? "";
if (!email || password.length < 12) {
  console.error("Usage: ADMIN_PASSWORD='<12+ chars>' npm run create-admin -- <email>");
  process.exit(1);
}
const config = loadConfig();
const db = await openDb(config.databaseUrl, config.dataDir);
await migrate(db);
await createAdmin(db, email, password);
await db.close();
console.log(`admin created: ${email}`);
