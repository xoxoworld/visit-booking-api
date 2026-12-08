import { describe, expect, it } from "vitest";
import { demoSlots, resetDemo, SEED_BOOKINGS } from "../src/demo.ts";
import { processOutbox } from "../src/notify/outbox.ts";
import { booking, NOW, useTestApp } from "./helpers.ts";

const HOUR = 3_600_000;

describe("demoSlots", () => {
  it("covers 14 days from today in KST: weekdays at 10, 13 and 15, one hour each", () => {
    const slots = demoSlots(new Date("2026-12-08T16:30:00Z")); // Wed 2026-12-09 01:30 KST
    expect(slots[0]!.startsAt).toBe("2026-12-09T01:00:00.000Z"); // 12/9 10:00 KST
    expect(slots).toHaveLength(30); // 12/9–12/22: 10 weekdays × 3
    for (const s of slots) expect(new Date(s.endsAt).getTime() - new Date(s.startsAt).getTime()).toBe(HOUR);
    const kstDays = new Set(slots.map((s) => new Date(new Date(s.startsAt).getTime() + 9 * HOUR).toISOString().slice(0, 10)));
    for (const weekend of ["2026-12-12", "2026-12-13", "2026-12-19", "2026-12-20"]) expect(kstDays.has(weekend)).toBe(false);
    expect([...kstDays].at(-1)).toBe("2026-12-22");
  });

  it("skips today's times that have already started", () => {
    const slots = demoSlots(new Date("2026-12-09T05:00:00Z")); // 12/9 14:00 KST
    expect(slots[0]!.startsAt).toBe("2026-12-09T06:00:00.000Z"); // 15:00 KST
  });
});

const t = useTestApp();

describe("resetDemo", () => {
  it("clears bookings and past slots, keeps future slots and refills 14 days", async () => {
    await t.addSlot(-2); // already over
    const future = await t.addSlot(24);
    await t.api().post("/bookings").send(booking(future)).expect(201);

    const expected = demoSlots(NOW).filter((s) => s.startsAt !== new Date(NOW.getTime() + 24 * HOUR).toISOString());
    expect(await resetDemo(t.db, NOW)).toEqual({ deletedBookings: 1, deletedSlots: 1, addedSlots: expected.length, seedBookings: 5, seedNotifications: 5 });

    expect((await t.db.query("select count(*)::int as n from bookings where source <> 'seed'")).rows[0]).toEqual({ n: 0 });
    const { rows } = await t.db.query<{ id: number }>("select id from slots where starts_at <= $1", [NOW.toISOString()]);
    expect(rows).toEqual([]);
    expect((await t.db.query("select 1 from slots where id = $1", [future])).rows).toHaveLength(1);
  });

  it("recreates 5 seed bookings (1 cancelled) and removes demo slots", async () => {
    await t.db.query("insert into slots (starts_at, ends_at, source) values ($1, $2, 'demo')", [
      new Date(NOW.getTime() + 100 * HOUR).toISOString(),
      new Date(NOW.getTime() + 101 * HOUR).toISOString(),
    ]);
    const result = await resetDemo(t.db, NOW);
    expect(result.seedBookings).toBe(5);
    expect((await t.db.query("select count(*)::int as n from slots where source = 'demo'")).rows[0]).toEqual({ n: 0 });
    const { rows } = await t.db.query<{ status: string; phone: string }>(
      "select status, phone from bookings where source = 'seed' order by phone",
    );
    expect(rows.map((r) => r.phone)).toEqual(SEED_BOOKINGS.map((b) => b.phone));
    expect(rows.filter((r) => r.status === "cancelled")).toHaveLength(1);
  });

  it("keeps a demo slot that sits on a demo time as a regular slot", async () => {
    const first = demoSlots(NOW)[0]!; // day 0, 10:00 KST: also a seed-booking time
    await t.db.query("insert into slots (starts_at, ends_at, source) values ($1, $2, 'demo')", [first.startsAt, first.endsAt]);
    expect((await resetDemo(t.db, NOW)).seedBookings).toBe(5);

    const slot = (await t.db.query<{ source: string }>("select source from slots where starts_at = $1", [first.startsAt])).rows;
    expect(slot).toEqual([{ source: "admin" }]);
    expect((await t.db.query("select count(*)::int as n from slots where source = 'demo'")).rows[0]).toEqual({ n: 0 });
    const { rows } = await t.db.query<{ slot_id: number; status: string; cancelled_at: Date | null }>(
      "select slot_id, status, cancelled_at from bookings where source = 'seed'",
    );
    expect(new Set(rows.map((r) => r.slot_id)).size).toBe(5);
    const cancelled = rows.filter((r) => r.status === "cancelled");
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]!.cancelled_at).not.toBeNull();
  });

  it("reset recreates seed notifications with example states", async () => {
    const result = await resetDemo(t.db, NOW);
    expect(result.seedNotifications).toBe(5);
    const { rows } = await t.db.query<{
      customer_name: string;
      status: string;
      attempts: number;
      last_error: string | null;
      sent_at: Date | null;
      next_attempt_at: Date;
    }>(
      `select b.customer_name, n.status, n.attempts, n.last_error, n.sent_at, n.next_attempt_at
         from notifications n join bookings b on b.id = n.booking_id order by b.id`,
    );
    expect(rows.map((r) => r.customer_name)).toEqual(SEED_BOOKINGS.map((b) => b.customerName));
    expect(rows.map((r) => [r.status, r.attempts, r.last_error])).toEqual([
      ["sent", 1, null],
      ["sent", 1, null],
      ["pending", 2, "503 Service Unavailable"],
      ["failed", 1, "422 validation_error"],
      ["sent", 1, null],
    ]);
    expect(rows[0]!.sent_at).toEqual(NOW);
    expect(rows[2]!.next_attempt_at).toEqual(new Date(NOW.getTime() + 30 * 60_000));

    // seed bookings are not 'public', so the outbox never touches them
    let calls = 0;
    const send = async () => {
      calls++;
      return { ok: true as const, providerId: "x" };
    };
    const later = new Date(NOW.getTime() + 2 * HOUR);
    await processOutbox(t.db, send as never, { now: later, dailyCap: 50 });
    expect(calls).toBe(0);
  });

  it("is idempotent", async () => {
    await resetDemo(t.db, NOW);
    const second = await resetDemo(t.db, NOW);
    expect(second).toEqual({ deletedBookings: 5, deletedSlots: 0, addedSlots: 0, seedBookings: 5, seedNotifications: 5 });
    expect((await t.db.query("select count(*)::int as n from bookings where source = 'seed'")).rows[0]).toEqual({ n: 5 });
  });
  });
