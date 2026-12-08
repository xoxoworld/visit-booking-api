import { describe, expect, it } from "vitest";
import { booking, NOW, useTestApp } from "./helpers.ts";

type NotificationRow = { booking_id: number; status: string; attempts: number; next_attempt_at: Date };

describe("outbox", () => {
  const t = useTestApp();
  const rows = async () =>
    (await t.db.query<NotificationRow>("select booking_id, status, attempts, next_attempt_at from notifications")).rows;

  it("creates one pending notification per new public booking", async () => {
    const slotId = await t.addSlot(24);
    const res = await t.api().post("/bookings").send(booking(slotId)).expect(201);
    const found = await rows();
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ status: "pending", attempts: 0, booking_id: res.body.id });
    expect(new Date(found[0]!.next_attempt_at).toISOString()).toBe(NOW.toISOString());
  });

  it("does not create a second notification on an idempotent replay", async () => {
    const slotId = await t.addSlot(24);
    for (let i = 0; i < 2; i++) {
      await t.api().post("/bookings").set("Idempotency-Key", "key-1").send(booking(slotId)).expect(i === 0 ? 201 : 200);
    }
    expect(await rows()).toHaveLength(1);
  });

  it("does not create notifications for seed bookings or failed bookings", async () => {
    const slotId = await t.addSlot(24);
    await t.addSeedBooking(slotId);
    expect(await rows()).toHaveLength(0);
    const res = await t.api().post("/bookings").send(booking(slotId)).expect(409);
    expect(res.body.error?.code ?? res.body.code).toBe("SLOT_TAKEN");
    expect(await rows()).toHaveLength(0);
  });

  it("deletes notifications with their booking", async () => {
    const slotId = await t.addSlot(24);
    const res = await t.api().post("/bookings").send(booking(slotId)).expect(201);
    await t.db.query("delete from bookings where id = $1", [res.body.id]);
    expect(await rows()).toHaveLength(0);
  });
});
