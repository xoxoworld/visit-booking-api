import { beforeEach, describe, expect, it } from "vitest";
import { booking, supabaseKeys, useTestApp } from "./helpers.ts";

const keys = await supabaseKeys();
const t = useTestApp({ supabase: keys.auth });

let publicId: number;
let seedId: number;
beforeEach(async () => {
  publicId = (await t.api().post("/bookings").send(booking(await t.addSlot(24))).expect(201)).body.id;
  seedId = await t.addSeedBooking(await t.addSlot(48));
});

describe("role-scoped bookings", () => {
  it("demo lists seed bookings only; staff lists all", async () => {
    const demo = await t.api().get("/admin/bookings").auth(await keys.sign({ app_role: "demo" }), { type: "bearer" }).expect(200);
    expect(demo.body.items.map((b: { id: number }) => b.id)).toEqual([seedId]);
    expect(demo.body.items[0]).toMatchObject({ source: "seed", startsAt: expect.any(String), endsAt: expect.any(String) });
    const staff = await t.api().get("/admin/bookings").auth(await keys.sign({ app_role: "staff" }), { type: "bearer" }).expect(200);
    expect(staff.body.items).toHaveLength(2);
  });
  it("demo cannot cancel a public booking: 404 and the booking stays confirmed", async () => {
    const res = await t.api().post(`/admin/bookings/${publicId}/cancel`).auth(await keys.sign({ app_role: "demo" }), { type: "bearer" }).expect(404);
    expect(res.body.error.code).toBe("BOOKING_NOT_FOUND");
    expect((await t.db.query("select status from bookings where id = $1", [publicId])).rows[0]).toEqual({ status: "confirmed" });
  });
  it("records who cancelled", async () => {
    const token = await keys.sign({ app_role: "demo", sub: "11111111-1111-1111-1111-111111111111" });
    const res = await t.api().post(`/admin/bookings/${seedId}/cancel`).auth(token, { type: "bearer" }).expect(200);
    expect(res.body).toMatchObject({ status: "cancelled", cancelledBy: "11111111-1111-1111-1111-111111111111" });
  });
});

describe("GET /admin/request-info", () => {
  it("is closed to the demo role (its credentials are public)", async () => {
    const res = await t.api().get("/admin/request-info").auth(await keys.sign({ app_role: "demo" }), { type: "bearer" }).expect(403);
    expect(res.body.error.code).toBe("FORBIDDEN");
  });
  it("stays open to staff", async () => {
    await t.api().get("/admin/request-info").auth(await keys.sign({ app_role: "staff" }), { type: "bearer" }).expect(200);
  });
});
