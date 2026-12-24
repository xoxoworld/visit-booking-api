import express from "express";
import { cors } from "./cors.ts";
import type { SupabaseAuth } from "./auth.ts";
import type { Db } from "./db.ts";
import { errorHandler, notFound } from "./errors.ts";
import { reqLog, requestLogging, type Logger } from "./log.ts";
import { rateLimit, type RateLimitOptions } from "./rateLimit.ts";
import { adminRoutes } from "./routes/admin.ts";
import { publicRoutes } from "./routes/public.ts";

export type AppOptions = {
  db: Db;
  jwtSecret: string;
  /** Also accept Supabase login tokens (jayeon-platform admins). Omitted: only the API's own admin login works. */
  supabase?: SupabaseAuth;
  now?: () => Date;
  rateLimit?: RateLimitOptions;
  /** Number of proxies in front of the app, so req.ip is the client's address. */
  trustProxy?: number;
  /** Sites whose browsers may call the public routes (exact origins). */
  corsOrigins?: readonly string[];
  /** Told about each new booking so the email goes out right away. Omitted: nothing is kicked. */
  notifier?: { kick(): void };
  /** Notification settings, for the admin summary. */
  notify?: { enabled: boolean; dailyCap: number };
  /** Structured logger (access lines, errors). Required, so the server cannot forget it; tests pass silentLogger. */
  logger: Logger;
};

export function createApp({
  db,
  jwtSecret,
  supabase,
  now = () => new Date(),
  rateLimit: limits,
  trustProxy = 0,
  corsOrigins = [],
  notifier,
  notify,
  logger,
}: AppOptions) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", trustProxy);
  app.use(requestLogging(logger));
  app.use(cors(corsOrigins));
  app.use(express.json({ limit: "10kb" }));

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });
  // Readiness: the process is up AND the database answers. Used by the uptime check.
  app.get("/health/ready", async (_req, res) => {
    try {
      await db.query("select 1");
      res.json({ ok: true, db: "ok" });
    } catch (err) {
      reqLog(res.locals).error("readiness check failed", { err });
      res.status(503).json({ ok: false, db: "down" });
    }
  });
  // One limiter each: failed logins must not use up a visitor's booking attempts.
  const limiter = () => rateLimit(limits ?? { windowMs: 60_000, max: 10 });
  app.use(publicRoutes(db, now, limiter(), notifier));
  app.use("/admin", adminRoutes(db, jwtSecret, now, limiter(), supabase, notify));

  app.use(notFound);
  app.use(errorHandler);
  return app;
}
