import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import request from "supertest";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { createApp, type AppOptions } from "../src/app.ts";
import { createAdmin, type SupabaseAuth } from "../src/auth.ts";
import { silentLogger } from "../src/log.ts";
import { migrate, openDb, resetDb, type Db } from "../src/db.ts";

export const NOW = new Date("2026-12-10T00:00:00Z");
export const ADMIN = { email: "admin@example.com", password: "correct horse battery staple" };
export const JWT_SECRET = "test-secret-test-secret-test-secret!";

/** One database per test file: PGlite in memory, or a real Postgres when TEST_DATABASE_URL is set (CI). */
export function useTestApp(options: Partial<AppOptions> = {}) {
  const ctx = {} as { db: Db; app: ReturnType<typeof createApp> };

  beforeAll(async () => {
    ctx.db = await openDb(process.env.TEST_DATABASE_URL);
    await migrate(ctx.db);
  });
  beforeEach(async () => {
    await resetDb(ctx.db);
    await createAdmin(ctx.db, ADMIN.email, ADMIN.password);
    ctx.app = createApp({ db: ctx.db, jwtSecret: JWT_SECRET, now: () => NOW, logger: silentLogger, ...options });
  });
  afterAll(async () => {
    await ctx.db.close();
  });

  return {
    get db() {
      return ctx.db;
    },
    api: () => request(ctx.app),
    async token() {
      const res = await request(ctx.app).post("/admin/login").send(ADMIN).expect(200);
      return res.body.token as string;
    },
    /** Inserts a 1-hour slot starting `hoursFromNow` after NOW and returns its id. */
    async addSlot(hoursFromNow: number) {
      const start = new Date(NOW.getTime() + hoursFromNow * 3_600_000);
      const end = new Date(start.getTime() + 3_600_000);
      const { rows } = await ctx.db.query<{ id: number }>(
        "insert into slots (starts_at, ends_at) values ($1, $2) returning id",
        [start.toISOString(), end.toISOString()],
      );
      return rows[0]!.id;
    },
    /** Inserts a `source = 'seed'` booking for a slot and returns its id. */
    async addSeedBooking(slotId: number, status: "confirmed" | "cancelled" = "confirmed") {
      const { rows } = await ctx.db.query<{ id: number }>(
        `insert into bookings (slot_id, customer_name, phone, address, status, source)
         values ($1, '시드 고객', '010-0000-0000', '서울시 예시로 1', $2, 'seed') returning id`,
        [slotId, status],
      );
      return rows[0]!.id;
    },
  };
}

export const booking = (slotId: number, overrides: Record<string, unknown> = {}) => ({
  slotId,
  customerName: "홍길동",
  phone: "010-1234-5678",
  address: "경기도 화성시 예시로 1",
  memo: "창고 지붕 누수",
  ...overrides,
});

export const SUPABASE_ISSUER = "https://test.supabase.co/auth/v1";

/** A throwaway ES256 key pair standing in for Supabase: `auth` goes to createApp, `sign` mints tokens. */
export async function supabaseKeys() {
  const { publicKey, privateKey } = await generateKeyPair("ES256");
  const jwk = { ...(await exportJWK(publicKey)), alg: "ES256", use: "sig" };
  const auth: SupabaseAuth = { issuer: SUPABASE_ISSUER, jwks: createLocalJWKSet({ keys: [jwk] }) };
  return {
    auth,
    sign: (claims: Record<string, unknown>, opts: { exp?: string; issuer?: string; audience?: string } = {}) =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: "ES256" })
        .setSubject(typeof claims.sub === "string" ? claims.sub : crypto.randomUUID())
        .setIssuer(opts.issuer ?? SUPABASE_ISSUER)
        .setAudience(opts.audience ?? "authenticated")
        .setIssuedAt()
        .setExpirationTime(opts.exp ?? "1h")
        .sign(privateKey),
  };
}
