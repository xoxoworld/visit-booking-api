import express from "express";
import { cors } from "./cors.ts";
import type { SupabaseAuth } from "./auth.ts";
import type { Db } from "./db.ts";
import { errorHandler, notFound } from "./errors.ts";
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
  log?: (err: unknown) => void;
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
  log,
}: AppOptions) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", trustProxy);
  app.use(cors(corsOrigins));
  app.use(express.json({ limit: "10kb" }));

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });
  app.use(publicRoutes(db, now, rateLimit(limits ?? { windowMs: 60_000, max: 10 }), notifier));
  app.use("/admin", adminRoutes(db, jwtSecret, now, supabase, notify));

  app.use(notFound);
  app.use(errorHandler(log));
  return app;
}
