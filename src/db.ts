import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

export type Db = {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  /** Runs one or more statements without parameters (migrations, test resets). */
  exec(sql: string): Promise<void>;
  close(): Promise<void>;
};

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");

/**
 * Real Postgres when a connection string is given, otherwise embedded PGlite (in memory, or in `dataDir`).
 * `onIdleError`: a pooled connection the server dropped while idle; the pool opens a new one.
 */
export async function openDb(url?: string, dataDir?: string, onIdleError: (err: Error) => void = () => {}): Promise<Db> {
  if (url) {
    const pool = new pg.Pool({ connectionString: url });
    pool.on("error", onIdleError); // without a listener, Neon going to sleep would crash the process
    return {
      query: async (sql, params) => ({ rows: (await pool.query(sql, params)).rows }),
      exec: async (sql) => {
        await pool.query(sql);
      },
      close: () => pool.end(),
    };
  }
  if (dataDir) mkdirSync(dataDir, { recursive: true }); // PGlite does not create parent folders
  const lite = await PGlite.create(dataDir);
  return {
    query: async <T>(sql: string, params?: unknown[]) => ({ rows: (await lite.query<T>(sql, params)).rows }),
    exec: async (sql) => {
      await lite.exec(sql);
    },
    close: () => lite.close(),
  };
}

/** Applies migrations/*.sql in name order, once each. */
export async function migrate(db: Db) {
  await db.exec(
    "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())",
  );
  const applied = new Set((await db.query<{ name: string }>("select name from schema_migrations")).rows.map((r) => r.name));
  for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort()) {
    if (applied.has(file)) continue;
    const sql = readFileSync(path.join(MIGRATIONS_DIR, file), "utf8");
    await db.exec(`begin;\n${sql}\ninsert into schema_migrations (name) values ('${file.replace(/'/g, "''")}');\ncommit;`);
  }
}

/** Empties every table (tests only). */
export async function resetDb(db: Db) {
  await db.exec("truncate bookings, slots, admins restart identity cascade");
}
