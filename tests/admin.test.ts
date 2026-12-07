import { describe, expect, it } from "vitest";
import { ADMIN, booking, NOW, useTestApp } from "./helpers.ts";

const t = useTestApp();

describe("admin auth", () => {
  it("issues a token for the right password only", async () => {
    await t.api().post("/admin/login").send(ADMIN).expect(200);
    const bad = await t.api().post("/admin/login").send({ ...ADMIN, password: "wrong" }).expect(401);
    expect(bad.body.error.code).toBe("INVALID_CREDENTIALS");
    // Same answer for an unknown email, so emails can't be probed.
    const unknown = await t.api().post("/admin/login").send({ email: "nobody@example.com", password: "x" }).expect(401);
    expect(unknown.body).toEqual(bad.body);
  });

  it("protects admin routes", async () => {
    expect((await t.api().get("/admin/bookings").expect(401)).body.error.code).toBe("UNAUTHORIZED");
    await t.api().get("/admin/bookings").auth("not-a-jwt", { type: "bearer" }).expect(401);
  });
});

describe("POST /admin/slots", () => {
  it("creates slots and skips ones that already exist", async () => {
    const token = await t.token();
    const at = (h: number) => new Date(NOW.getTime() + h * 3_600_000).toISOString();
    const slots = [
      { startsAt: at(24), endsAt: at(25) },
      { startsAt: at(26), endsAt: at(27) },
    ];
    expect((await t.api().post("/admin/slots").auth(token, { type: "bearer" }).send({ slots }).expect(201)).body).toEqual({ created: 2 });
    expect((await t.api().post("/admin/slots").auth(token, { type: "bearer" }).send({ slots }).expect(201)).body).toEqual({ created: 0 });
  });

  it("rejects a slot that ends before it starts", async () => {
    const token = await t.token();
    const startsAt = new Date(NOW.getTime() + 7_200_000).toISOString();
    const endsAt = new Date(NOW.getTime() + 3_600_000).toISOString();
    await t.api().post("/admin/slots").auth(token, { type: "bearer" }).send({ slots: [{ startsAt, endsAt }] }).expect(400);
  });
});

describe("GET /admin/bookings", () => {
  it("pages through bookings newest first with a cursor", async () => {
    const token = await t.token();
    const ids: number[] = [];
    for (let i = 0; i < 5; i++) {
      const slot = await t.addSlot(24 + i);
      ids.push((await t.api().post("/bookings").send(booking(slot)).expect(201)).body.id);
    }
    const page1 = await t.api().get("/admin/bookings?limit=2").auth(token, { type: "bearer" }).expect(200);
    const page2 = await t.api().get(`/admin/bookings?limit=2&cursor=${page1.body.nextCursor}`).auth(token, { type: "bearer" }).expect(200);
    const page3 = await t.api().get(`/admin/bookings?limit=2&cursor=${page2.body.nextCursor}`).auth(token, { type: "bearer" }).expect(200);

    const seen = [...page1.body.items, ...page2.body.items, ...page3.body.items].map((b: { id: number }) => b.id);
    expect(seen).toEqual([...ids].reverse());
    expect(page3.body.nextCursor).toBeNull();
    expect(page1.body.items[0]).toMatchObject({ customerName: "홍길동", phone: "010-1234-5678" });
  });

  it("filters by status and rejects a malformed cursor", async () => {
    const token = await t.token();
    const slot = await t.addSlot(24);
    const { body } = await t.api().post("/bookings").send(booking(slot)).expect(201);
    await t.api().post(`/admin/bookings/${body.id}/cancel`).auth(token, { type: "bearer" }).expect(200);

    const cancelled = await t.api().get("/admin/bookings?status=cancelled").auth(token, { type: "bearer" }).expect(200);
    expect(cancelled.body.items).toHaveLength(1);
    const confirmed = await t.api().get("/admin/bookings?status=confirmed").auth(token, { type: "bearer" }).expect(200);
    expect(confirmed.body.items).toHaveLength(0);
    await t.api().get("/admin/bookings?cursor=garbage").auth(token, { type: "bearer" }).expect(400);
  });
});

describe("POST /admin/bookings/:id/cancel", () => {
  it("is safe to repeat and 404s for unknown ids", async () => {
    const token = await t.token();
    const slot = await t.addSlot(24);
    const { body } = await t.api().post("/bookings").send(booking(slot)).expect(201);
    const first = await t.api().post(`/admin/bookings/${body.id}/cancel`).auth(token, { type: "bearer" }).expect(200);
    const again = await t.api().post(`/admin/bookings/${body.id}/cancel`).auth(token, { type: "bearer" }).expect(200);
    expect(again.body).toEqual(first.body);
    expect(first.body.status).toBe("cancelled");
    await t.api().post("/admin/bookings/999999/cancel").auth(token, { type: "bearer" }).expect(404);
  });
});

describe("GET /admin/request-info", () => {
  it("shows an admin how the proxy chain reaches the app (to set TRUST_PROXY)", async () => {
    const token = await t.token();
    const res = await t
      .api()
      .get("/admin/request-info")
      .auth(token, { type: "bearer" })
      .set("X-Forwarded-For", "203.0.113.7, 198.51.100.2")
      .expect(200);
    expect(res.body).toMatchObject({ trustProxy: 0, xForwardedFor: "203.0.113.7, 198.51.100.2" });
    expect(typeof res.body.ip).toBe("string");
    expect(res.body).toHaveProperty("remoteAddress");
    expect(res.body).toHaveProperty("cfConnectingIp", null);
  });

  it("is admin-only", async () => {
    await t.api().get("/admin/request-info").expect(401);
  });
});
