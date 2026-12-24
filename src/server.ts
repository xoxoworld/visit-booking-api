import { createRemoteJWKSet } from "jose";
import { createApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { migrate, openDb } from "./db.ts";
import { jsonLogger } from "./log.ts";
import { resendSender } from "./notify/mail.ts";
import { createNotifier } from "./notify/outbox.ts";

const config = loadConfig();
const logger = jsonLogger();
const db = await openDb(config.databaseUrl, config.dataDir, (err) =>
  // Not the whole error: pg attaches its client (host, user, cancel key) to it.
  logger.error("idle database connection lost", { message: err.message, code: (err as { code?: string }).code }),
);
await migrate(db);

const { jwtSecret, trustProxy, corsOrigins, supabaseUrl, notify } = config;
const supabase = supabaseUrl
  ? {
      issuer: `${supabaseUrl}/auth/v1`,
      jwks: createRemoteJWKSet(new URL(`${supabaseUrl}/auth/v1/.well-known/jwks.json`)),
    }
  : undefined;
const notifier = notify ? createNotifier({ db, send: resendSender(notify), dailyCap: notify.dailyCap, log: (err) => logger.error("notifier run failed", { err }) }) : undefined;
logger.info(notify ? "notifications on" : "notifications off (RESEND_API_KEY / NOTIFY_TO not set)");
const app = createApp({
  db,
  jwtSecret,
  supabase,
  trustProxy,
  corsOrigins,
  notifier,
  notify: { enabled: !!notify, dailyCap: notify?.dailyCap ?? 50 },
  logger,
});
const server = app.listen(config.port, () => {
  logger.info("listening", { port: config.port, db: config.databaseUrl ? "postgres" : "pglite" });
});
notifier?.start();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, () => {
    server.close(() => void (notifier?.stop() ?? Promise.resolve()).then(() => db.close()).then(() => process.exit(0)));
  });
}
