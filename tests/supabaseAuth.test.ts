import { errors, SignJWT, UnsecuredJWT } from "jose";
import { describe, expect, it } from "vitest";
import { SUPABASE_ISSUER, supabaseKeys, useTestApp } from "./helpers.ts";

const keys = await supabaseKeys();
const t = useTestApp({ supabase: keys.auth });

describe("Supabase tokens", () => {
  it("accepts a Supabase token with a known role", async () => {
    const token = await keys.sign({ app_role: "staff" });
    await t.api().get("/admin/bookings").auth(token, { type: "bearer" }).expect(200);
  });
  it.each([
    ["no app_role", {}, 403],
    ["unknown app_role", { app_role: "admin" }, 403],
  ])("rejects a token with %s", async (_n, claims, status) => {
    const res = await t.api().get("/admin/bookings").auth(await keys.sign(claims), { type: "bearer" }).expect(status);
    expect(res.body.error.code).toBe(status === 403 ? "FORBIDDEN" : "UNAUTHORIZED");
  });
  it("rejects expired, wrong-issuer, foreign-key and unsigned tokens with 401", async () => {
    const other = await supabaseKeys();
    const bad = [
      await keys.sign({ app_role: "owner" }, { exp: "-1m" }),
      await keys.sign({ app_role: "owner" }, { issuer: "https://evil.supabase.co/auth/v1" }),
      await other.sign({ app_role: "owner" }),
      new UnsecuredJWT({ app_role: "owner" }).setIssuer(SUPABASE_ISSUER).setAudience("authenticated").encode(),
    ];
    for (const token of bad) await t.api().get("/admin/bookings").auth(token, { type: "bearer" }).expect(401);
  });
  it("rejects a forged HS256 token with Supabase-format claims and a wrong-audience ES256 token with 401", async () => {
    const forged = await new SignJWT({ app_role: "owner" })
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(crypto.randomUUID())
      .setIssuer(SUPABASE_ISSUER)
      .setAudience("authenticated")
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(new TextEncoder().encode("some-other-secret-some-other-secret!"));
    const wrongAud = await keys.sign({ app_role: "owner" }, { audience: "anon" });
    for (const token of [forged, wrongAud]) await t.api().get("/admin/bookings").auth(token, { type: "bearer" }).expect(401);
  });
  it("still accepts the API's own HS256 admin token", async () => {
    await t.api().get("/admin/bookings").auth(await t.token(), { type: "bearer" }).expect(200);
  });
});

describe("without SUPABASE_URL", () => {
  const plain = useTestApp();
  it("rejects a Supabase token with 401", async () => {
    const token = await keys.sign({ app_role: "owner" });
    await plain.api().get("/admin/bookings").auth(token, { type: "bearer" }).expect(401);
  });
});

describe("when the key server is unreachable", () => {
  describe.each([
    ["a JWKS timeout", new errors.JWKSTimeout()],
    ["a network error", new TypeError("fetch failed")],
  ])("%s", (_n, err) => {
    const down = useTestApp({
      supabase: {
        issuer: SUPABASE_ISSUER,
        jwks: async () => {
          throw err;
        },
      },
    });
    it("answers 503 AUTH_UNAVAILABLE, not 401", async () => {
      const token = await keys.sign({ app_role: "owner" });
      const res = await down.api().get("/admin/bookings").auth(token, { type: "bearer" }).expect(503);
      expect(res.body.error.code).toBe("AUTH_UNAVAILABLE");
    });
  });
});
