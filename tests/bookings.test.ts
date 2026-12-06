import { describe, expect, it } from "vitest";
import { booking, useTestApp } from "./helpers.ts";

const t = useTestApp();

describe("POST /bookings", () => {
  it("books a free slot", async () => {
    const slot = await t.addSlot(24);
    const res = await t.api().post("/bookings").send(booking(slot)).expect(201);
    expect(res.body).toMatchObject({ id: expect.any(Number), slotId: slot, status: "confirmed" });
    expect(res.body).not.toHaveProperty("idempotencyKey");
  });

  it("rejects a second booking for the same slot with 409", async () => {
    const slot = await t.addSlot(24);
    await t.api().post("/bookings").send(booking(slot)).expect(201);
    const res = await t.api().post("/bookings").send(booking(slot, { customerName: "김철수" })).expect(409);
    expect(res.body.error.code).toBe("SLOT_TAKEN");
  });

  it("lets exactly one of many simultaneous requests win the slot", async () => {
    const slot = await t.addSlot(24);
    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        t.api().post("/bookings").send(booking(slot, { customerName: `고객${i}` })),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([201, ...Array(9).fill(409)]);
    const { rows } = await t.db.query("select count(*)::int as n from bookings where slot_id = $1", [slot]);
    expect(rows[0]).toEqual({ n: 1 });
  });

  it("returns 404 for an unknown slot and 422 for a slot that already started", async () => {
    expect((await t.api().post("/bookings").send(booking(999_999)).expect(404)).body.error.code).toBe("SLOT_NOT_FOUND");
    const past = await t.addSlot(-1);
    expect((await t.api().post("/bookings").send(booking(past)).expect(422)).body.error.code).toBe("SLOT_IN_PAST");
  });

  it("validates the body and reports every bad field", async () => {
    const res = await t.api().post("/bookings").send({ slotId: "x", phone: "123" }).expect(400);
    expect(res.body.error.code).toBe("VALIDATION_FAILED");
    const fields = res.body.error.details.map((d: { path: string }) => d.path).sort();
    expect(fields).toEqual(["address", "customerName", "phone", "slotId"]);
  });

  describe("Idempotency-Key", () => {
    it("replays the original response when the same request is retried", async () => {
      const slot = await t.addSlot(24);
      const first = await t.api().post("/bookings").set("Idempotency-Key", "k-1").send(booking(slot)).expect(201);
      const retry = await t.api().post("/bookings").set("Idempotency-Key", "k-1").send(booking(slot)).expect(200);
      expect(retry.body).toEqual(first.body);
      expect(retry.headers["idempotent-replayed"]).toBe("true");
    });

    it("refuses to reuse a key for a different request", async () => {
      const slot = await t.addSlot(24);
      await t.api().post("/bookings").set("Idempotency-Key", "k-2").send(booking(slot)).expect(201);
      const res = await t.api()
        .post("/bookings")
        .set("Idempotency-Key", "k-2")
        .send(booking(slot, { memo: "다른 내용" }))
        .expect(422);
      expect(res.body.error.code).toBe("IDEMPOTENCY_KEY_REUSED");
    });
  });
});

describe("GET /slots", () => {
  it("lists upcoming slots in order with availability", async () => {
    const later = await t.addSlot(48);
    const sooner = await t.addSlot(24);
    await t.addSlot(-2); // already past: hidden
    await t.api().post("/bookings").send(booking(sooner)).expect(201);

    const res = await t.api().get("/slots").expect(200);
    expect(res.body.slots.map((s: { id: number; available: boolean }) => [s.id, s.available])).toEqual([
      [sooner, false],
      [later, true],
    ]);
  });

  it("frees a slot again when its booking is cancelled", async () => {
    const slot = await t.addSlot(24);
    const { body } = await t.api().post("/bookings").send(booking(slot)).expect(201);
    await t.api().post(`/admin/bookings/${body.id}/cancel`).auth(await t.token(), { type: "bearer" }).expect(200);
    await t.api().post("/bookings").send(booking(slot)).expect(201);
  });
});
