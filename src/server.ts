import { createRemoteJWKSet } from "jose";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { migrate, openDb } from "./db.ts";

const config = loadConfig();
const db = await openDb(config.databaseUrl, config.dataDir);
await migrate(db);

const { jwtSecret, trustProxy, corsOrigins, supabaseUrl } = config;
const supabase = supabaseUrl
  ? {
      issuer: `${supabaseUrl}/auth/v1`,
      jwks: createRemoteJWKSet(new URL(`${supabaseUrl}/auth/v1/.well-known/jwks.json`)),
    }
  : undefined;
const server = createApp({ db, jwtSecret, supabase, trustProxy, corsOrigins }).listen(config.port, () => {
  console.log(`visit-booking-api on http://localhost:${config.port} (${config.databaseUrl ? "postgres" : "pglite"})`);
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close(() => void db.close().then(() => process.exit(0)));
  });
}
