import { beforeEach, describe, expect, it } from "vitest";
import { booking, supabaseKeys, useTestApp } from "./helpers.ts";

const keys = await supabaseKeys();
const t = useTestApp({ supabase: keys.auth, notify: { enabled: true, dailyCap: 5 } });
const bearer = { type: "bearer" } as const;

// NOW = 2026-12-10T00:00:00Z = 09:00 KST on 12-10. KST day: 2026-12-09T15:00Z .. 2026-12-10T15:00Z.
const TODAY_KST = "2026-12-10T03:00:00Z";
const YESTERDAY_KST = "2026-12-09T14:59:00Z";

async function publicBooking(hours: number) {
  return (await t.api().post("/bookings").send(booking(await t.addSlot(hours))).expect(201)).body.id as number;
}
async function setNotification(bookingId: number, status: string, at: string, extra: { sentAt?: string } = {}) {
  await t.db.query(
    `insert into notifications (booking_id, status, next_attempt_at, created_at, sent_at, locked_until)
     values ($1, $2, $3, $3, $4, $5)
     on conflict (booking_id) do update
       set status = excluded.status, created_at = excluded.created_at, sent_at = excluded.sent_at, locked_until = excluded.locked_until`,
    [bookingId, status, at, extra.sentAt ?? null, status === "sending" ? "2026-12-10T00:02:00Z" : null],
  );
}

let token: string;
beforeEach(async () => {
  token = await t.token();
});

describe("notification status in the admin list", () => {
  it("includes notification status in the admin list", async () => {
    const withRow = await publicBooking(24);
    const slot = await t.addSlot(48);
    const { rows } = await t.db.query<{ id: number }>(
      "insert into bookings (slot_id, customer_name, phone, address) values ($1, 'a', 'b', 'c') returning id",
      [slot],
    );
    const res = await t.api().get("/admin/bookings").auth(token, bearer).expect(200);
    const byId = new Map(res.body.items.map((b: { id: number }) => [b.id, b]));
    expect(byId.get(withRow)).toMatchObject({
      notification: { status: "pending", attempts: 0, lastError: null, sentAt: null },
    });
    expect(byId.get(rows[0]!.id)).toMatchObject({ notification: null });
  });

  it("demo list still shows only seed bookings, with their notification", async () => {
    await publicBooking(24);
    const seedId = await t.addSeedBooking(await t.addSlot(48));
    await setNotification(seedId, "sent", TODAY_KST, { sentAt: TODAY_KST });
    const demo = await t.api().get("/admin/bookings").auth(await keys.sign({ app_role: "demo" }), bearer).expect(200);
    expect(demo.body.items.map((b: { id: number }) => b.id)).toEqual([seedId]);
    expect(demo.body.items[0].notification).toMatchObject({ status: "sent", attempts: 0, sentAt: TODAY_KST.replace("Z", ".000Z") });
  });
});

describe("GET /admin/notifications/summary", () => {
  it("counts today's public notifications in KST", async () => {
    const ids = [] as number[];
    for (let i = 1; i <= 8; i++) ids.push(await publicBooking(i * 2));
    await setNotification(ids[0]!, "sent", TODAY_KST, { sentAt: TODAY_KST });
    await setNotification(ids[1]!, "sent", TODAY_KST, { sentAt: TODAY_KST });
    await setNotification(ids[2]!, "sending", TODAY_KST);
    await setNotification(ids[3]!, "pending", TODAY_KST);
    await setNotification(ids[4]!, "failed", TODAY_KST);
    await setNotification(ids[5]!, "skipped", TODAY_KST);
    // ids[7] keeps its natural pending row from the booking API.
    await setNotification(ids[6]!, "sent", YESTERDAY_KST, { sentAt: YESTERDAY_KST });
    const seedId = await t.addSeedBooking(await t.addSlot(60));
    await setNotification(seedId, "sent", TODAY_KST, { sentAt: TODAY_KST });

    const res = await t.api().get("/admin/notifications/summary").auth(token, bearer).expect(200);
    expect(res.body).toEqual({
      enabled: true,
      dailyCap: 5,
      today: { sent: 2, pending: 3, failed: 1, skipped: 1 },
      remainingToday: 2,
    });
  });

  it("counts every waiting notification as pending, even one created before today", async () => {
    const ids = [] as number[];
    for (let i = 1; i <= 3; i++) ids.push(await publicBooking(i * 2));
    await setNotification(ids[0]!, "pending", YESTERDAY_KST); // still retrying since yesterday
    await setNotification(ids[1]!, "sending", YESTERDAY_KST);
    await setNotification(ids[2]!, "failed", YESTERDAY_KST); // yesterday's failure is not today's
    const res = await t.api().get("/admin/notifications/summary").auth(token, bearer).expect(200);
    expect(res.body.today).toEqual({ sent: 0, pending: 2, failed: 0, skipped: 0 });
  });

  it("never reports a negative remainder", async () => {
    for (let i = 1; i <= 7; i++) {
      await setNotification(await publicBooking(i * 2), "sent", TODAY_KST, { sentAt: TODAY_KST });
    }
    const res = await t.api().get("/admin/notifications/summary").auth(token, bearer).expect(200);
    expect(res.body.today.sent).toBe(7);
    expect(res.body.remainingToday).toBe(0);
  });

  it("is available to the demo role and contains no PII", async () => {
    await publicBooking(24);
    const res = await t.api().get("/admin/notifications/summary").auth(await keys.sign({ app_role: "demo" }), bearer).expect(200);
    expect(Object.keys(res.body).sort()).toEqual(["dailyCap", "enabled", "remainingToday", "today"]);
    expect(Object.keys(res.body.today).sort()).toEqual(["failed", "pending", "sent", "skipped"]);
  });
});

describe("without notify config", () => {
  const bare = useTestApp({});
  it("summary reports enabled: false without notify config", async () => {
    const res = await bare.api().get("/admin/notifications/summary").auth(await bare.token(), bearer).expect(200);
    expect(res.body).toEqual({
      enabled: false,
      dailyCap: 50,
      today: { sent: 0, pending: 0, failed: 0, skipped: 0 },
      remainingToday: 50,
    });
  });
});
