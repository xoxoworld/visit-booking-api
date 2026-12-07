import { describe, expect, it } from "vitest";
import { useTestApp } from "./helpers.ts";

// The chain measured on Render (GET /admin/request-info, 2026-12-08):
//   socket ::1 (local proxy) ← X-Forwarded-For: "<client>, <Cloudflare, varies>, <Render 10.x, varies>"
// So three proxies sit in front of the app and TRUST_PROXY must be 3.
const t = useTestApp({ trustProxy: 3, rateLimit: { windowMs: 60_000, max: 2 } });

const via = (client: string, cf: string, render: string, forged?: string) =>
  [forged, client, cf, render].filter(Boolean).join(", ");

async function attempts(xffs: string[]) {
  const statuses = [];
  for (const xff of xffs) statuses.push((await t.api().post("/bookings").set("X-Forwarded-For", xff).send({})).status);
  return statuses;
}

describe("client IP behind Cloudflare + Render (TRUST_PROXY=3)", () => {
  it("counts one client as one, even when the proxy addresses change per request", async () => {
    const statuses = await attempts([
      via("203.0.113.7", "172.70.49.173", "10.24.225.13"),
      via("203.0.113.7", "162.159.110.92", "10.24.225.14"),
      via("203.0.113.7", "104.22.197.101", "10.24.225.15"),
    ]);
    expect(statuses).toEqual([400, 400, 429]);
  });

  it("cannot be dodged by sending a forged X-Forwarded-For", async () => {
    const statuses = await attempts([
      via("203.0.113.7", "172.70.49.173", "10.24.225.13", "9.9.9.1"),
      via("203.0.113.7", "172.70.49.173", "10.24.225.13", "9.9.9.2"),
      via("203.0.113.7", "172.70.49.173", "10.24.225.13", "9.9.9.3"),
    ]);
    expect(statuses).toEqual([400, 400, 429]);
  });

  it("keeps different clients on the same proxies apart", async () => {
    const statuses = await attempts([
      via("203.0.113.7", "172.70.49.173", "10.24.225.13"),
      via("203.0.113.7", "172.70.49.173", "10.24.225.13"),
      via("198.51.100.20", "172.70.49.173", "10.24.225.13"),
    ]);
    expect(statuses).toEqual([400, 400, 400]);
  });

  it("reports the client as req.ip to an admin", async () => {
    const token = await t.token();
    const res = await t
      .api()
      .get("/admin/request-info")
      .auth(token, { type: "bearer" })
      .set("X-Forwarded-For", via("203.0.113.7", "172.70.49.173", "10.24.225.13", "9.9.9.9"))
      .expect(200);
    expect(res.body.ip).toBe("203.0.113.7");
  });
});

