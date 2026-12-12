import { describe, expect, it, vi } from "vitest";
import type { Db } from "../src/db.ts";
import type { NotificationBooking, Sender, SendResult } from "../src/notify/mail.ts";
import { createNotifier, MAX_ATTEMPTS, processOutbox, RETRY_DELAYS_MS } from "../src/notify/outbox.ts";
import { booking, NOW, useTestApp } from "./helpers.ts";

type NotificationRow = {
  booking_id: number;
  status: string;
  attempts: number;
  next_attempt_at: Date;
  locked_until: Date | null;
  claim_token: string | null;
  last_error: string | null;
  provider_id: string | null;
  sent_at: Date | null;
};

const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (ms: number) => new Date(NOW.getTime() + ms);
const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

/** A scripted fake sender that records every booking it is asked to send. */
function fakeSender(result: SendResult | ((call: number) => SendResult) = { ok: true, id: "email-1" }) {
  const calls: NotificationBooking[] = [];
  const send: Sender = async (b) => {
    calls.push(b);
    return typeof result === "function" ? result(calls.length) : result;
  };
  return { calls, send };
}

/** A sender that blocks until `release()`; `entered` resolves on the first call. */
function gatedSender(result?: SendResult) {
  const calls: NotificationBooking[] = [];
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const enteredP = new Promise<void>((r) => (entered = r));
  const send: Sender = async (b) => {
    calls.push(b);
    entered();
    await gate;
    return result ?? { ok: true, id: `email-${b.id}` };
  };
  return { calls, send, release, entered: enteredP };
}

describe("processOutbox", () => {
  const t = useTestApp();

  const row = async (bookingId: number) =>
    (await t.db.query<NotificationRow>("select * from notifications where booking_id = $1", [bookingId])).rows[0]!;

  /** A public booking through POST /bookings (which writes its pending notification). */
  const newBooking = async (hoursFromNow = 24, overrides: Record<string, unknown> = {}) => {
    const slotId = await t.addSlot(hoursFromNow);
    const res = await t.api().post("/bookings").send(booking(slotId, overrides)).expect(201);
    return res.body.id as number;
  };

  const run = (send: Sender, now: Date = NOW, dailyCap = 50) => processOutbox(t.db, send, { now, dailyCap });

  it("exports the retry schedule", () => {
    expect(RETRY_DELAYS_MS).toEqual([60_000, 300_000, 1_800_000, 7_200_000]);
    expect(MAX_ATTEMPTS).toBe(5);
  });

  it("sends a due notification once", async () => {
    const id = await newBooking(24, { memo: undefined });
    const s = fakeSender({ ok: true, id: "re_123" });

    expect(await run(s.send)).toEqual({ sent: 1, retried: 0, failed: 0, skipped: 0 });
    const created = (await t.db.query<{ created_at: Date }>("select created_at from notifications where booking_id = $1", [id])).rows[0]!
      .created_at;
    expect(s.calls).toEqual([
      {
        id,
        customerName: "홍길동",
        phone: "010-1234-5678",
        address: "경기도 화성시 예시로 1",
        memo: null,
        startsAt: at(24 * HOUR),
        notificationCreatedAt: created,
      },
    ]);
    const r = await row(id);
    expect(r).toMatchObject({ status: "sent", attempts: 1, provider_id: "re_123", last_error: null, locked_until: null });
    expect(iso(r.sent_at)).toBe(NOW.toISOString());

    expect(await run(s.send, at(10 * MIN))).toEqual({ sent: 0, retried: 0, failed: 0, skipped: 0 });
    expect(s.calls).toHaveLength(1);
  });

  it("schedules retries 1m, 5m, 30m, 2h, then fails on the 5th attempt", async () => {
    const id = await newBooking();
    const s = fakeSender((n) => ({ ok: false, retry: true, error: `503 Service Unavailable #${n}` }));

    let now = NOW;
    for (let attempt = 1; attempt <= 4; attempt++) {
      expect(await run(s.send, now)).toEqual({ sent: 0, retried: 1, failed: 0, skipped: 0 });
      expect(s.calls).toHaveLength(attempt);
      const r = await row(id);
      const due = new Date(now.getTime() + RETRY_DELAYS_MS[attempt - 1]!);
      expect(r).toMatchObject({ status: "pending", attempts: attempt, locked_until: null, last_error: `503 Service Unavailable #${attempt}` });
      expect(iso(r.next_attempt_at)).toBe(due.toISOString());

      // One second before it is due: nothing happens.
      expect(await run(s.send, new Date(due.getTime() - 1000))).toEqual({ sent: 0, retried: 0, failed: 0, skipped: 0 });
      expect(s.calls).toHaveLength(attempt);
      now = due;
    }

    expect(await run(s.send, now)).toEqual({ sent: 0, retried: 0, failed: 1, skipped: 0 });
    expect(s.calls).toHaveLength(5);
    expect(await row(id)).toMatchObject({ status: "failed", attempts: 5, locked_until: null, last_error: "503 Service Unavailable #5" });

    expect(await run(s.send, at(24 * HOUR - MIN))).toEqual({ sent: 0, retried: 0, failed: 0, skipped: 0 });
    expect(s.calls).toHaveLength(5);
  });

  it("fails at once on a non-retryable error", async () => {
    const id = await newBooking();
    const s = fakeSender({ ok: false, retry: false, error: "422 validation_error" });
    expect(await run(s.send)).toEqual({ sent: 0, retried: 0, failed: 1, skipped: 0 });
    expect(s.calls).toHaveLength(1);
    expect(await row(id)).toMatchObject({ status: "failed", attempts: 1, last_error: "422 validation_error", locked_until: null });
  });

  it("re-claims an expired lock but not a live one", async () => {
    const id = await newBooking();
    await t.db.query("update notifications set status = 'sending', attempts = 1, locked_until = $2 where booking_id = $1", [
      id,
      at(2 * MIN).toISOString(),
    ]);
    const s = fakeSender();

    expect(await run(s.send, at(MIN))).toEqual({ sent: 0, retried: 0, failed: 0, skipped: 0 });
    expect(s.calls).toHaveLength(0);
    expect(await row(id)).toMatchObject({ status: "sending", attempts: 1 });

    expect(await run(s.send, at(2 * MIN + 1000))).toEqual({ sent: 1, retried: 0, failed: 0, skipped: 0 });
    expect(s.calls).toHaveLength(1);
    expect(await row(id)).toMatchObject({ status: "sent", attempts: 2, locked_until: null });
  });

  it("fails a row whose 5th attempt lock expired", async () => {
    const id = await newBooking();
    await t.db.query(
      "update notifications set status = 'sending', attempts = 5, locked_until = $2, last_error = '503 Service Unavailable' where booking_id = $1",
      [id, at(-MIN).toISOString()],
    );
    const s = fakeSender();
    expect(await run(s.send)).toEqual({ sent: 0, retried: 0, failed: 1, skipped: 0 });
    expect(s.calls).toHaveLength(0);
    // The claim does not count past MAX_ATTEMPTS.
    expect(await row(id)).toMatchObject({ status: "failed", attempts: 5, last_error: "MAX_ATTEMPTS (503 Service Unavailable)", locked_until: null });
  });

  it("fails an expired 5th attempt without a previous error as plain MAX_ATTEMPTS", async () => {
    const id = await newBooking();
    await t.db.query("update notifications set status = 'sending', attempts = 5, locked_until = $2 where booking_id = $1", [
      id,
      at(-MIN).toISOString(),
    ]);
    expect(await run(fakeSender().send)).toEqual({ sent: 0, retried: 0, failed: 1, skipped: 0 });
    expect(await row(id)).toMatchObject({ status: "failed", last_error: "MAX_ATTEMPTS" });
  });

  it("skips cancelled and stale bookings", async () => {
    const cancelled = await newBooking(24);
    await t.api().post(`/admin/bookings/${cancelled}/cancel`).set("Authorization", `Bearer ${await t.token()}`).expect(200);
    const stale = await newBooking(48);
    await t.db.query("update notifications set created_at = $2 where booking_id = $1", [stale, at(-25 * HOUR).toISOString()]);
    const s = fakeSender();

    expect(await run(s.send)).toEqual({ sent: 0, retried: 0, failed: 0, skipped: 2 });
    expect(s.calls).toHaveLength(0);
    expect(await row(cancelled)).toMatchObject({ status: "skipped", last_error: "BOOKING_CANCELLED", locked_until: null });
    expect(await row(stale)).toMatchObject({ status: "skipped", last_error: "STALE", locked_until: null });
  });

  it("enforces the daily cap by KST date", async () => {
    const ids = [await newBooking(24), await newBooking(25), await newBooking(26)];
    const s = fakeSender();
    expect(await run(s.send, NOW, 2)).toEqual({ sent: 2, retried: 0, failed: 0, skipped: 1 });
    expect(s.calls.map((b) => b.id)).toEqual([ids[0], ids[1]]);
    expect(await row(ids[2]!)).toMatchObject({ status: "skipped", last_error: "DAILY_CAP", locked_until: null });
  });

  it("counts the cap from KST midnight, plus rows another run is sending", async () => {
    // NOW is 2026-12-10 09:00 KST. 2026-12-09T14:59Z is 23:59 KST the day before; 15:01Z is 00:01 KST today.
    const yesterday = [await newBooking(30), await newBooking(31)];
    await t.db.query(
      "update notifications set status = 'sent', attempts = 1, sent_at = '2026-12-09T14:59:00Z' where booking_id = any($1::int[])",
      [yesterday],
    );
    const due = await newBooking(24);
    const s = fakeSender();
    expect(await run(s.send, NOW, 2)).toEqual({ sent: 1, retried: 0, failed: 0, skipped: 0 });
    expect(await row(due)).toMatchObject({ status: "sent" });

    // Today so far: `due` (sent just now) plus one at 00:01 KST, so a cap of 2 is reached.
    const early = await newBooking(32);
    await t.db.query("update notifications set status = 'sent', attempts = 1, sent_at = '2026-12-09T15:01:00Z' where booking_id = $1", [
      early,
    ]);
    const capped = await newBooking(25);
    expect(await run(s.send, NOW, 2)).toEqual({ sent: 0, retried: 0, failed: 0, skipped: 1 });
    expect(await row(capped)).toMatchObject({ status: "skipped", last_error: "DAILY_CAP" });

    // A row another run is still sending (live lock, claimed today) counts too.
    const inFlight = await newBooking(33);
    await t.db.query("update notifications set status = 'sending', attempts = 1, locked_until = $2 where booking_id = $1", [
      inFlight,
      at(MIN).toISOString(),
    ]);
    const next = await newBooking(26);
    expect(await run(s.send, NOW, 3)).toEqual({ sent: 0, retried: 0, failed: 0, skipped: 1 });
    expect(await row(next)).toMatchObject({ status: "skipped", last_error: "DAILY_CAP" });
    expect(s.calls).toHaveLength(1);
  });

  it("never touches seed notifications", async () => {
    const slotId = await t.addSlot(24);
    const seed = await t.addSeedBooking(slotId);
    await t.db.query("insert into notifications (booking_id, status, next_attempt_at, created_at) values ($1, 'pending', $2, $2)", [
      seed,
      NOW.toISOString(),
    ]);
    const s = fakeSender();
    expect(await run(s.send, at(MIN))).toEqual({ sent: 0, retried: 0, failed: 0, skipped: 0 });
    expect(s.calls).toHaveLength(0);
    expect(await row(seed)).toMatchObject({ status: "pending", attempts: 0 });
  });

  it("sends once when two runs overlap", async () => {
    const id = await newBooking();
    const g = gatedSender();
    const runs = [run(g.send), run(g.send)];
    await g.entered;
    g.release();
    const results = await Promise.all(runs);
    expect(g.calls).toHaveLength(1);
    expect(results.reduce((n, r) => n + r.sent, 0)).toBe(1);
    expect(await row(id)).toMatchObject({ status: "sent", attempts: 1 });
  });

  it("ignores a late write after its lock expired and another run re-claimed the row", async () => {
    const lateResults: SendResult[] = [
      { ok: false, retry: true, error: "TIMEOUT" },
      { ok: false, retry: false, error: "422 validation_error" },
      { ok: true, id: "re_late" },
    ];
    for (const [i, late] of lateResults.entries()) {
      const id = await newBooking(40 + i);
      // Run A claims at NOW and its send stalls past the 2-minute lock.
      const a = gatedSender(late);
      const runA = run(a.send, NOW);
      await a.entered;

      // Run B re-claims the expired lock and delivers.
      const b = fakeSender({ ok: true, id: "re_b" });
      const reclaimAt = at(2 * MIN + 1000);
      expect(await run(b.send, reclaimAt)).toEqual({ sent: 1, retried: 0, failed: 0, skipped: 0 });

      // A's late outcome is not written and not counted.
      a.release();
      expect(await runA).toEqual({ sent: 0, retried: 0, failed: 0, skipped: 0 });
      const r = await row(id);
      expect(r).toMatchObject({ status: "sent", attempts: 2, provider_id: "re_b", last_error: null, locked_until: null });
      expect(iso(r.sent_at)).toBe(reclaimAt.toISOString());
    }
  });

  it("ignores a late write when a re-claim happens to set the same lock time", async () => {
    const id = await newBooking();
    const a = gatedSender({ ok: true, id: "re_late" });
    const runA = run(a.send, NOW);
    await a.entered;

    // Another run takes the row over with the same lock time (e.g. timestamps truncated to the second).
    // Only the claim token changes, so A must still be recognised as a late writer.
    await t.db.query("update notifications set claim_token = '00000000-0000-4000-8000-000000000000' where booking_id = $1", [id]);

    a.release();
    expect(await runA).toEqual({ sent: 0, retried: 0, failed: 0, skipped: 0 });
    expect(await row(id)).toMatchObject({ status: "sending", provider_id: null });
  });

  it("clears the claim token when a run finishes", async () => {
    const id = await newBooking();
    await run(fakeSender().send);
    expect(await row(id)).toMatchObject({ status: "sent", claim_token: null });
  });

  it("claims at most `batch` rows per run, oldest first", async () => {
    const ids = [await newBooking(24), await newBooking(25), await newBooking(26)];
    const s = fakeSender();
    expect(await processOutbox(t.db, s.send, { now: NOW, dailyCap: 50, batch: 2 })).toMatchObject({ sent: 2 });
    expect(s.calls.map((b) => b.id)).toEqual([ids[0], ids[1]]);
    expect(await row(ids[2]!)).toMatchObject({ status: "pending" });
  });
});

describe("createNotifier", () => {
  const t = useTestApp();

  const newBooking = async (hoursFromNow = 24) => {
    const slotId = await t.addSlot(hoursFromNow);
    return (await t.api().post("/bookings").send(booking(slotId)).expect(201)).body.id as number;
  };

  it("kick during a run triggers exactly one rerun", async () => {
    const id = await newBooking();
    const g = gatedSender();
    const now = vi.fn(() => NOW);
    const notifier = createNotifier({ db: t.db, send: g.send, now, dailyCap: 50 });

    expect(notifier.kick()).toBeUndefined();
    await g.entered;
    notifier.kick();
    notifier.kick();
    notifier.kick();
    g.release();
    await notifier.stop();

    expect(now).toHaveBeenCalledTimes(2); // the first run plus one rerun
    expect(g.calls).toHaveLength(1);
    const { rows } = await t.db.query<{ status: string }>("select status from notifications where booking_id = $1", [id]);
    expect(rows[0]!.status).toBe("sent");
  });

  it("stop waits for the running batch", async () => {
    const id = await newBooking();
    const g = gatedSender();
    const notifier = createNotifier({ db: t.db, send: g.send, now: () => NOW, dailyCap: 50 });
    notifier.start();
    await g.entered;

    let stopped = false;
    const stopping = notifier.stop().then(() => (stopped = true));
    await new Promise((r) => setTimeout(r, 20));
    expect(stopped).toBe(false);

    g.release();
    await stopping;
    const { rows } = await t.db.query<{ status: string }>("select status from notifications where booking_id = $1", [id]);
    expect(rows[0]!.status).toBe("sent");
  });

  it("kick swallows errors and logs them", async () => {
    const boom = new Error("db down");
    const broken: Db = {
      query: () => Promise.reject(boom),
      exec: () => Promise.reject(boom),
      close: () => Promise.resolve(),
    };
    const log = vi.fn();
    const notifier = createNotifier({ db: broken, send: fakeSender().send, now: () => NOW, dailyCap: 50, log });

    expect(() => notifier.kick()).not.toThrow();
    await notifier.stop();
    expect(log).toHaveBeenCalledWith(boom);

    // A throwing logger is swallowed too.
    const loud = createNotifier({ db: broken, send: fakeSender().send, now: () => NOW, dailyCap: 50, log: () => { throw new Error("log"); } });
    expect(() => loud.kick()).not.toThrow();
    await expect(loud.stop()).resolves.toBeUndefined();
  });
});

describe("createNotifier wake-up timer", () => {
  const t = useTestApp();

  const newBooking = async (hoursFromNow = 24) => {
    const slotId = await t.addSlot(hoursFromNow);
    return (await t.api().post("/bookings").send(booking(slotId)).expect(201)).body.id as number;
  };

  const status = async (id: number) =>
    (await t.db.query<{ status: string }>("select status from notifications where booking_id = $1", [id])).rows[0]!.status;

  /** Records the one-shot timers the notifier sets instead of scheduling them. */
  const fakeTimers = () => {
    const set: number[] = [];
    let cleared = 0;
    let pending: (() => void) | undefined;
    return {
      set,
      cleared: () => cleared,
      fire: () => pending?.(),
      timers: {
        set: (fn: () => void, ms: number) => {
          set.push(ms);
          pending = fn;
          return set.length;
        },
        clear: () => {
          cleared++;
        },
      },
    };
  };

  it("sets no timer when nothing is waiting, so an idle server stops querying the database", async () => {
    const ft = fakeTimers();
    const notifier = createNotifier({ db: t.db, send: fakeSender().send, now: () => NOW, dailyCap: 50, timers: ft.timers });
    notifier.start();
    await notifier.stop();
    expect(ft.set).toEqual([]);
  });

  it("sends a new booking and then sets no timer", async () => {
    const id = await newBooking();
    const ft = fakeTimers();
    const notifier = createNotifier({ db: t.db, send: fakeSender().send, now: () => NOW, dailyCap: 50, timers: ft.timers });
    notifier.kick();
    await notifier.stop();
    expect(await status(id)).toBe("sent");
    expect(ft.set).toEqual([]);
  });

  it("wakes up exactly when a retry is due, and sends it then", async () => {
    const id = await newBooking();
    const ft = fakeTimers();
    let clock = NOW;
    const s = fakeSender((call) => (call === 1 ? { ok: false, retry: true, error: "HTTP_503" } : { ok: true, id: "email-2" }));
    const notifier = createNotifier({ db: t.db, send: s.send, now: () => clock, dailyCap: 50, timers: ft.timers });
    notifier.kick();
    await notifier.stop();
    expect(ft.set).toEqual([RETRY_DELAYS_MS[0]]);

    clock = at(RETRY_DELAYS_MS[0]!);
    ft.fire();
    await notifier.stop();
    expect(s.calls).toHaveLength(2);
    expect(await status(id)).toBe("sent");
    expect(ft.set).toHaveLength(1); // nothing left, no new timer
  });

  it("wakes up when another run's lock expires", async () => {
    const id = await newBooking();
    await t.db.query("update notifications set status = 'sending', locked_until = $2 where booking_id = $1", [id, at(2 * MIN)]);
    const ft = fakeTimers();
    const notifier = createNotifier({ db: t.db, send: fakeSender().send, now: () => NOW, dailyCap: 50, timers: ft.timers });
    notifier.kick();
    await notifier.stop();
    expect(ft.set).toEqual([2 * MIN]);
  });

  it("waits at least a second, even for work that is already due", async () => {
    const id = await newBooking();
    await t.db.query("update notifications set status = 'sending', locked_until = $2 where booking_id = $1", [id, at(100)]);
    const ft = fakeTimers();
    const notifier = createNotifier({ db: t.db, send: fakeSender().send, now: () => NOW, dailyCap: 50, timers: ft.timers });
    notifier.kick();
    await notifier.stop();
    expect(ft.set).toEqual([1_000]);
  });

  it("ignores seed notifications when deciding when to wake", async () => {
    const id = await newBooking();
    await t.db.query("update bookings set source = 'seed' where id = $1", [id]);
    const ft = fakeTimers();
    const notifier = createNotifier({ db: t.db, send: fakeSender().send, now: () => NOW, dailyCap: 50, timers: ft.timers });
    notifier.kick();
    await notifier.stop();
    expect(ft.set).toEqual([]);
    expect(await status(id)).toBe("pending");
  });

  it("retries after a minute when the database fails", async () => {
    const boom = new Error("db down");
    const broken: Db = { query: () => Promise.reject(boom), exec: () => Promise.reject(boom), close: () => Promise.resolve() };
    const ft = fakeTimers();
    const notifier = createNotifier({ db: broken, send: fakeSender().send, now: () => NOW, dailyCap: 50, log: () => {}, timers: ft.timers });
    notifier.kick();
    await notifier.stop();
    expect(ft.set).toEqual([MIN]);
  });

  it("stop clears a pending wake-up, and a late run after stop sets none", async () => {
    await newBooking();
    const ft = fakeTimers();
    const send = fakeSender({ ok: false, retry: true, error: "HTTP_503" }).send;
    const notifier = createNotifier({ db: t.db, send, now: () => NOW, dailyCap: 50, timers: ft.timers });
    notifier.kick();
    await notifier.stop();
    expect(ft.set).toEqual([RETRY_DELAYS_MS[0]]);
    expect(ft.cleared()).toBeGreaterThan(0);

    ft.fire();
    await notifier.stop();
    expect(ft.set).toHaveLength(1);
  });
});
