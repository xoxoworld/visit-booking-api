import request from "supertest";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import type { Db } from "../src/db.ts";
import { jsonLogger, type LogEntry } from "../src/log.ts";
import { JWT_SECRET, useTestApp } from "./helpers.ts";

/** A logger that keeps entries in memory instead of writing them. */
function memoryLogger() {
  const entries: LogEntry[] = [];
  return { entries, logger: jsonLogger((entry) => entries.push(entry)) };
}

const mem = memoryLogger();
const t = useTestApp({ logger: mem.logger });

const brokenDb: Db = {
  query: () => Promise.reject(new Error("connect ECONNREFUSED 10.0.0.5:5432 password=hunter2")),
  exec: () => Promise.resolve(),
  close: () => Promise.resolve(),
};

describe("request ids", () => {
  it("gives every response a request id", async () => {
    const res = await t.api().get("/slots").expect(200);
    expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("keeps a well-formed incoming id so callers can follow one request across services", async () => {
    const res = await t.api().get("/slots").set("X-Request-Id", "jy-abc_123.4").expect(200);
    expect(res.headers["x-request-id"]).toBe("jy-abc_123.4");
  });

  it("replaces an incoming id that is too long or has odd characters", async () => {
    for (const bad of ["x".repeat(65), "has space", "semi;colon", ""]) {
      const res = await t.api().get("/slots").set("X-Request-Id", bad).expect(200);
      expect(res.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    }
  });
});

describe("access log", () => {
  it("logs successful requests as info", async () => {
    mem.entries.length = 0;
    await t.api().get("/slots").expect(200);
    expect(mem.entries.find((e) => e.msg === "request")).toMatchObject({ level: "info", path: "/slots", status: 200 });
  });

  it("writes one line per request with id, route, status and duration, without the query string", async () => {
    mem.entries.length = 0;
    await t.api().get("/slots?token=secret-ish").set("X-Request-Id", "req-1");
    const line = mem.entries.find((e) => e.msg === "request");
    expect(line).toMatchObject({ requestId: "req-1", method: "GET", path: "/slots" });
    expect(typeof line?.status).toBe("number");
    expect(typeof line?.durationMs).toBe("number");
    expect(JSON.stringify(line)).not.toContain("secret-ish");
  });

  it("logs 4xx responses as warnings", async () => {
    mem.entries.length = 0;
    await t.api().get("/nope").expect(404);
    expect(mem.entries.find((e) => e.msg === "request")).toMatchObject({ level: "warn", status: 404 });
  });

  it("does not log health checks (the keep-alive job calls them every 10 minutes)", async () => {
    mem.entries.length = 0;
    await t.api().get("/health").expect(200);
    await t.api().get("/health/ready").expect(200);
    expect(mem.entries).toEqual([]);
  });
});

describe("error log", () => {
  it("logs unexpected errors with the request id but keeps the response generic", async () => {
    const { entries, logger } = memoryLogger();
    const app = createApp({ db: brokenDb, jwtSecret: JWT_SECRET, logger });
    const res = await request(app).get("/slots").set("X-Request-Id", "req-500").expect(500);
    expect(res.body).toEqual({ error: { code: "INTERNAL", message: "서버 오류가 발생했습니다." } });
    const err = entries.find((e) => e.msg === "unhandled error");
    expect(err).toMatchObject({ level: "error", requestId: "req-500", method: "GET", path: "/slots" });
    expect((err?.err as { message: string }).message).toContain("ECONNREFUSED");
  });
});

describe("readiness", () => {
  it("reports ready when the database answers", async () => {
    expect((await t.api().get("/health/ready").expect(200)).body).toEqual({ ok: true, db: "ok" });
  });

  it("reports 503 without details when the database is down", async () => {
    const { entries, logger } = memoryLogger();
    const app = createApp({ db: brokenDb, jwtSecret: JWT_SECRET, logger });
    const res = await request(app).get("/health/ready").expect(503);
    expect(res.body).toEqual({ ok: false, db: "down" });
    expect(entries.find((e) => e.msg === "readiness check failed")).toMatchObject({ level: "error" });
  });
});

describe("jsonLogger", () => {
  it("writes one JSON object per line with time, level, message and fields", () => {
    const lines: string[] = [];
    const logger = jsonLogger(undefined, (line) => lines.push(line), () => new Date("2026-12-11T00:00:00Z"));
    logger.child({ requestId: "r1" }).info("hello", { n: 1 });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({ time: "2026-12-11T00:00:00.000Z", level: "info", msg: "hello", requestId: "r1", n: 1 });
  });

  it("turns errors into plain objects and survives values JSON cannot encode", () => {
    const lines: string[] = [];
    const logger = jsonLogger(undefined, (line) => lines.push(line));
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const err = Object.assign(new Error("boom"), { code: "23505" });
    logger.error("failed", { err, circular, big: 10n });
    const entry = JSON.parse(lines[0]!);
    expect(entry.err).toMatchObject({ name: "Error", message: "boom", code: "23505" });
    expect(entry.err.stack).toContain("boom");
    expect(entry.circular).toEqual({ self: "[Circular]" });
    expect(entry.big).toBe("10");
  });
});
