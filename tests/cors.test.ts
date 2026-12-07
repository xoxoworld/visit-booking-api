import { describe, expect, it } from "vitest";
import { booking, useTestApp } from "./helpers.ts";

const SITE = "https://jayeon.example";
const t = useTestApp({ corsOrigins: [SITE] });

describe("CORS", () => {
  it("lets an allowed site read slots and the replay/limit headers", async () => {
    const res = await t.api().get("/slots").set("Origin", SITE).expect(200);
    expect(res.headers["access-control-allow-origin"]).toBe(SITE);
    expect(res.headers["access-control-expose-headers"]).toBe("Idempotent-Replayed, Retry-After");
    expect(res.headers.vary).toMatch(/Origin/);
  });

  it("answers a preflight for POST /bookings with an Idempotency-Key", async () => {
    const res = await t
      .api()
      .options("/bookings")
      .set("Origin", SITE)
      .set("Access-Control-Request-Method", "POST")
      .set("Access-Control-Request-Headers", "content-type, idempotency-key")
      .expect(204);
    expect(res.headers["access-control-allow-origin"]).toBe(SITE);
    expect(res.headers["access-control-allow-methods"]).toBe("GET, POST");
    expect(res.headers["access-control-allow-headers"]).toBe("Content-Type, Idempotency-Key");
    expect(res.headers["access-control-max-age"]).toBe("600");
  });

  it("adds the header to error responses too, so the site can show the message", async () => {
    const slot = await t.addSlot(24);
    await t.api().post("/bookings").send(booking(slot)).expect(201);
    const res = await t.api().post("/bookings").set("Origin", SITE).send(booking(slot)).expect(409);
    expect(res.headers["access-control-allow-origin"]).toBe(SITE);
  });

  // Express may still answer OPTIONS itself (200 + Allow); without the CORS headers the browser blocks it.
  it("gives other sites no CORS headers, not even on a preflight", async () => {
    const res = await t.api().get("/slots").set("Origin", "https://evil.example").expect(200);
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    const pre = await t
      .api()
      .options("/bookings")
      .set("Origin", "https://evil.example")
      .set("Access-Control-Request-Method", "POST");
    expect(pre.headers["access-control-allow-origin"]).toBeUndefined();
    expect(pre.headers["access-control-allow-methods"]).toBeUndefined();
  });

  it("does not let browsers send admin tokens cross-site", async () => {
    const res = await t
      .api()
      .options("/admin/bookings")
      .set("Origin", SITE)
      .set("Access-Control-Request-Method", "GET")
      .set("Access-Control-Request-Headers", "authorization");
    expect(res.headers["access-control-allow-headers"] ?? "").not.toMatch(/authorization/i);
  });
});

describe("parseOrigins (CORS_ORIGINS)", () => {
  it("splits and trims a comma list, empty means none", async () => {
    const { parseOrigins } = await import("../src/cors.ts");
    expect(parseOrigins(" https://a.example, http://localhost:3000 ")).toEqual(["https://a.example", "http://localhost:3000"]);
    expect(parseOrigins(undefined)).toEqual([]);
    expect(parseOrigins("")).toEqual([]);
  });

  it("rejects wildcards, paths and trailing slashes", async () => {
    const { parseOrigins } = await import("../src/cors.ts");
    for (const bad of ["*", "https://a.example/", "https://a.example/path", "a.example"]) {
      expect(() => parseOrigins(bad)).toThrow();
    }
  });
});
