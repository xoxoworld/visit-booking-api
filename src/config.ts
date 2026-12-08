import { existsSync } from "node:fs";
import { parseOrigins } from "./cors.ts";

/** Reads settings from the environment (and .env if present). Fails fast on a weak JWT secret. */
export function loadConfig() {
  if (existsSync(".env")) process.loadEnvFile(".env");
  const jwtSecret = process.env.JWT_SECRET ?? "";
  if (jwtSecret.length < 32) throw new Error("JWT_SECRET must be at least 32 characters (see .env.example)");
  return {
    databaseUrl: process.env.DATABASE_URL || undefined,
    dataDir: process.env.PGLITE_DIR ?? ".data/pglite",
    jwtSecret,
    port: Number(process.env.PORT ?? 3000),
    trustProxy: Number(process.env.TRUST_PROXY ?? 0),
    corsOrigins: parseOrigins(process.env.CORS_ORIGINS),
    supabaseUrl: process.env.SUPABASE_URL?.trim().replace(/\/$/, "") || undefined,
  };
}
