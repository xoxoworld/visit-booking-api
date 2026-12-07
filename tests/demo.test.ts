import { describe, expect, it } from "vitest";
import { demoSlots, resetDemo } from "../src/demo.ts";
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
    expect(await resetDemo(t.db, NOW)).toEqual({ deletedBookings: 1, deletedSlots: 1, addedSlots: expected.length });

    expect((await t.db.query("select count(*)::int as n from bookings")).rows[0]).toEqual({ n: 0 });
    const { rows } = await t.db.query<{ id: number }>("select id from slots where starts_at <= $1", [NOW.toISOString()]);
    expect(rows).toEqual([]);
    expect((await t.db.query("select 1 from slots where id = $1", [future])).rows).toHaveLength(1);
  });

  it("changes nothing when run twice", async () => {
    await resetDemo(t.db, NOW);
    expect(await resetDemo(t.db, NOW)).toEqual({ deletedBookings: 0, deletedSlots: 0, addedSlots: 0 });
  });
});
