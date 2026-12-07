import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { migrate, openDb } from "./db.ts";

const config = loadConfig();
const db = await openDb(config.databaseUrl, config.dataDir);
await migrate(db);

const { jwtSecret, trustProxy, corsOrigins } = config;
const server = createApp({ db, jwtSecret, trustProxy, corsOrigins }).listen(config.port, () => {
  console.log(`visit-booking-api on http://localhost:${config.port} (${config.databaseUrl ? "postgres" : "pglite"})`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close(() => void db.close().then(() => process.exit(0)));
  });
}
