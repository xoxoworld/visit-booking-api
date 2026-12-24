import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { silentLogger } from "../src/log.ts";
import { loadConfig } from "../src/config.ts";
import { createNotifier } from "../src/notify/outbox.ts";
import type { SendResult } from "../src/notify/mail.ts";
import { booking, JWT_SECRET, NOW, useTestApp } from "./helpers.ts";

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

describe("wiring", () => {
  const kicks = vi.fn();
  const t = useTestApp({ notifier: { kick: kicks } });

  afterEach(() => kicks.mockClear());

  it("kicks only after the response has been sent", async () => {
    const sentAtKick: boolean[] = [];
    let res_: { headersSent: boolean } | undefined;
    const outer = express();
    outer.use((_req, res, next) => {
      res_ = res;
      next();
    });
    outer.use(
      createApp({
        db: t.db,
        jwtSecret: JWT_SECRET,
        now: () => NOW,
        logger: silentLogger,
        notifier: { kick: () => sentAtKick.push(res_!.headersSent) },
      }),
    );
    const slotId = await t.addSlot(24);
    await request(outer).post("/bookings").send(booking(slotId)).expect(201);
    expect(sentAtKick).toEqual([true]);
  });

  it("kicks the notifier after a new booking, not on replay", async () => {
    const slotId = await t.addSlot(24);
    for (let i = 0; i < 2; i++) {
      await t.api().post("/bookings").set("Idempotency-Key", "key-1").send(booking(slotId)).expect(i === 0 ? 201 : 200);
    }
    expect(kicks).toHaveBeenCalledTimes(1);
  });

  describe("with a real notifier", () => {
    let release: (r: SendResult) => void = () => {};
    let notifier: ReturnType<typeof createNotifier> | undefined;

    afterEach(async () => {
      release({ ok: true, id: "released" });
      await notifier?.stop();
    });

    it("answers 201 even when sending hangs", async () => {
      let entered!: () => void;
      const sendStarted = new Promise<void>((resolve) => (entered = resolve));
      const gate = new Promise<SendResult>((resolve) => (release = resolve));
      let settled = false;
      void gate.then(() => (settled = true));
      notifier = createNotifier({
        db: t.db,
        send: () => {
          entered();
          return gate;
        },
        now: () => NOW,
        dailyCap: 50,
      });
      notifier.start();
      const app = createApp({ db: t.db, jwtSecret: JWT_SECRET, now: () => NOW, logger: silentLogger, notifier });
      const slotId = await t.addSlot(24);
      await request(app).post("/bookings").send(booking(slotId)).expect(201);
      // The send really started for this booking, and it is still hanging although the 201 is out.
      await sendStarted;
      expect(settled).toBe(false);
    });
  });
});

describe("notify config", () => {
  const env = (vars: Record<string, string | undefined>) => {
    vi.stubEnv("JWT_SECRET", JWT_SECRET);
    for (const k of ["RESEND_API_KEY", "NOTIFY_TO", "NOTIFY_FROM", "NOTIFY_DAILY_CAP"]) vi.stubEnv(k, vars[k]);
  };
  afterEach(() => vi.unstubAllEnvs());

  it("is null when the key or recipient is missing or blank", () => {
    env({ RESEND_API_KEY: "  ", NOTIFY_TO: "a@example.com" });
    expect(loadConfig().notify).toBeNull();
    env({ RESEND_API_KEY: "re_x", NOTIFY_TO: "" });
    expect(loadConfig().notify).toBeNull();
  });

  it("trims values and defaults the sender and the daily cap", () => {
    env({ RESEND_API_KEY: " re_x ", NOTIFY_TO: " a@example.com ", NOTIFY_DAILY_CAP: "abc" });
    expect(loadConfig().notify).toEqual({
      apiKey: "re_x",
      to: "a@example.com",
      from: "자연건축 예약 <onboarding@resend.dev>",
      dailyCap: 50,
    });
  });

  it("accepts a positive integer cap and rejects zero or fractions", () => {
    env({ RESEND_API_KEY: "k", NOTIFY_TO: "t", NOTIFY_DAILY_CAP: "7" });
    expect(loadConfig().notify?.dailyCap).toBe(7);
    for (const bad of ["0", "-3", "1.5"]) {
      env({ RESEND_API_KEY: "k", NOTIFY_TO: "t", NOTIFY_DAILY_CAP: bad });
      expect(loadConfig().notify?.dailyCap).toBe(50);
    }
  });
});
