import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import type { Db } from "../src/db.ts";
import { booking, JWT_SECRET, useTestApp } from "./helpers.ts";

const t = useTestApp({ rateLimit: { windowMs: 60_000, max: 3 } });

describe("hardening", () => {
  it("rate-limits booking attempts per client", async () => {
    const slot = await t.addSlot(24);
    const statuses = [];
    for (let i = 0; i < 4; i++) statuses.push((await t.api().post("/bookings").send(booking(slot))).status);
    expect(statuses).toEqual([201, 409, 409, 429]);
  });

  it("answers unknown routes and broken JSON with the error format", async () => {
    expect((await t.api().get("/nope").expect(404)).body.error.code).toBe("NOT_FOUND");
    const res = await t.api().post("/bookings").set("Content-Type", "application/json").send("{bad").expect(400);
    expect(res.body.error.code).toBe("INVALID_JSON");
  });

  it("never leaks internals on unexpected errors", async () => {
    const broken: Db = {
      query: () => Promise.reject(new Error("connect ECONNREFUSED 10.0.0.5:5432 password=hunter2")),
      exec: () => Promise.resolve(),
      close: () => Promise.resolve(),
    };
    const app = createApp({ db: broken, jwtSecret: JWT_SECRET, log: () => {} });
    const res = await request(app).post("/bookings").send(booking(1)).expect(500);
    expect(res.body).toEqual({ error: { code: "INTERNAL", message: "서버 오류가 발생했습니다." } });
  });

  it("has a health check", async () => {
    expect((await t.api().get("/health").expect(200)).body).toEqual({ ok: true });
  });
});
