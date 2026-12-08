import { existsSync } from "node:fs";
import { parseOrigins } from "./cors.ts";

const DEFAULT_NOTIFY_FROM = "자연건축 예약 <onboarding@resend.dev>";

/** Reads settings from the environment (and .env if present). Fails fast on a weak JWT secret. */
export function loadConfig() {
  if (existsSync(".env")) process.loadEnvFile(".env");
  const jwtSecret = process.env.JWT_SECRET ?? "";
  if (jwtSecret.length < 32) throw new Error("JWT_SECRET must be at least 32 characters (see .env.example)");
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const to = process.env.NOTIFY_TO?.trim();
  const cap = Number(process.env.NOTIFY_DAILY_CAP?.trim());
  return {
    databaseUrl: process.env.DATABASE_URL || undefined,
    dataDir: process.env.PGLITE_DIR ?? ".data/pglite",
    jwtSecret,
    port: Number(process.env.PORT ?? 3000),
    trustProxy: Number(process.env.TRUST_PROXY ?? 0),
    corsOrigins: parseOrigins(process.env.CORS_ORIGINS),
    supabaseUrl: process.env.SUPABASE_URL?.trim().replace(/\/$/, "") || undefined,
    /** New-booking email via Resend. Null (notifier off) unless both the key and the recipient are set. */
    notify:
      apiKey && to
        ? {
            apiKey,
            to,
            from: process.env.NOTIFY_FROM?.trim() || DEFAULT_NOTIFY_FROM,
            dailyCap: Number.isInteger(cap) && cap > 0 ? cap : 50,
          }
        : null,
  };
}
