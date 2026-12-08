import { describe, expect, it } from "vitest";
import { booking, NOW, supabaseKeys, useTestApp } from "./helpers.ts";

const keys = await supabaseKeys();
const t = useTestApp({ supabase: keys.auth });

const as = async (role: "staff" | "demo") => ({ token: await keys.sign({ app_role: role }), type: "bearer" as const });
const hour = (h: number) => ({
  startsAt: new Date(NOW.getTime() + h * 3_600_000).toISOString(),
  endsAt: new Date(NOW.getTime() + (h + 1) * 3_600_000).toISOString(),
});

describe("admin slots", () => {
  it("lists slots with booking state but no customer data", async () => {
    const booked = await t.addSlot(24);
    await t.addSlot(48);
    await t.api().post("/bookings").send(booking(booked)).expect(201);
    const { token, type } = await as("staff");
    const res = await t.api().get("/admin/slots").auth(token, { type }).expect(200);
    expect(res.body.items).toHaveLength(2);
    expect(res.body.items[0]).toMatchObject({ id: booked, source: "admin", booking: { status: "confirmed" } });
    expect(res.body.items[1].booking).toBeNull();
    for (const item of res.body.items) {
      expect(item).not.toHaveProperty("customerName");
      expect(item).not.toHaveProperty("phone");
      expect(item).not.toHaveProperty("address");
      expect(item.booking ?? {}).not.toHaveProperty("customerName");
    }
  });

  it("rejects a slot that has already started (any role)", async () => {
    for (const role of ["staff", "demo"] as const) {
      const { token, type } = await as(role);
      const res = await t.api().post("/admin/slots").auth(token, { type }).send({ slots: [hour(0)] }).expect(422);
      expect(res.body.error.code).toBe("SLOT_IN_PAST");
    }
  });

  it("demo slots are tagged demo and capped at 20 future slots", async () => {
    const { token, type } = await as("demo");
    const first = await t.api().post("/admin/slots").auth(token, { type }).send({ slots: Array.from({ length: 20 }, (_, i) => hour(i + 1)) }).expect(201);
    expect(first.body).toEqual({ created: 20 });
    const more = await t.api().post("/admin/slots").auth(token, { type }).send({ slots: [hour(100)] }).expect(429);
    expect(more.body.error.code).toBe("DEMO_QUOTA");
    const sources = (await t.db.query<{ source: string }>("select distinct source from slots")).rows;
    expect(sources).toEqual([{ source: "demo" }]);
  });

  it("rejects the whole request when it would exceed the demo cap", async () => {
    const { token, type } = await as("demo");
    await t.api().post("/admin/slots").auth(token, { type }).send({ slots: Array.from({ length: 15 }, (_, i) => hour(i + 1)) }).expect(201);
    await t.api().post("/admin/slots").auth(token, { type }).send({ slots: Array.from({ length: 6 }, (_, i) => hour(i + 200)) }).expect(429);
    expect((await t.db.query("select 1 from slots")).rows).toHaveLength(15);
  });

  it("demo deletes its own empty slot only", async () => {
    const { token, type } = await as("demo");
    await t.api().post("/admin/slots").auth(token, { type }).send({ slots: [hour(5)] }).expect(201);
    const demoId = (await t.db.query<{ id: number }>("select id from slots where source = 'demo'")).rows[0]!.id;
    const adminId = await t.addSlot(30);
    const res = await t.api().delete(`/admin/slots/${adminId}`).auth(token, { type }).expect(404);
    expect(res.body.error.code).toBe("SLOT_NOT_FOUND");
    await t.api().delete(`/admin/slots/${demoId}`).auth(token, { type }).expect(204);
    expect((await t.db.query("select 1 from slots where id = $1", [demoId])).rows).toHaveLength(0);
  });

  it("a slot with any booking record cannot be deleted", async () => {
    const slotId = await t.addSlot(24);
    await t.addSeedBooking(slotId, "cancelled");
    const { token, type } = await as("staff");
    const res = await t.api().delete(`/admin/slots/${slotId}`).auth(token, { type }).expect(409);
    expect(res.body.error.code).toBe("SLOT_HAS_BOOKING");
  });

  it("staff deletes an empty slot; unknown id is 404", async () => {
    const slotId = await t.addSlot(24);
    const { token, type } = await as("staff");
    await t.api().delete(`/admin/slots/${slotId}`).auth(token, { type }).expect(204);
    await t.api().delete(`/admin/slots/${slotId}`).auth(token, { type }).expect(404);
  });
});
