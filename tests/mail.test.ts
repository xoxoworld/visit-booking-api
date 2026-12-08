import { describe, expect, it } from "vitest";
import { bookingEmail, resendSender, type NotificationBooking } from "../src/notify/mail.ts";

const base: NotificationBooking = {
  id: 7,
  customerName: "김민수",
  phone: "010-0000-0001",
  address: "경기도 화성시 동탄대로 100",
  memo: null,
  startsAt: new Date("2026-12-11T04:00:00Z"),
  notificationCreatedAt: new Date("2026-12-09T01:02:03.456Z"),
};

describe("bookingEmail", () => {
  it("formats the subject in KST", () => {
    expect(bookingEmail(base).subject).toBe("[자연건축] 새 방문 예약 #7 — 12/11(금) 13:00");
  });

  it("escapes HTML in every field", () => {
    const { html } = bookingEmail({
      ...base,
      customerName: "<script>alert(1)</script>",
      memo: 'a & "b"',
    });
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&amp;");
    expect(html).toContain("&quot;");
    expect(html).not.toContain("<script>");
  });

  it("shows - for a missing memo and links to the admin", () => {
    const { html } = bookingEmail(base);
    expect(html).toContain("https://jayeon-platform.vercel.app/admin/visits");
    expect(html).toMatch(/메모[^]*?>-</);
  });
});

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const opts = { apiKey: "k", from: "noreply@example.com", to: "ops@example.com" };

describe("resendSender", () => {
  it("sends the documented request", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seen = { url: String(url), init: init! };
      return json(200, { id: "abc" });
    }) as typeof globalThis.fetch;
    const result = await resendSender({ ...opts, fetch })(base);
    expect(result).toEqual({ ok: true, id: "abc" });
    expect(seen!.url).toBe("https://api.resend.com/emails");
    expect(seen!.init.method).toBe("POST");
    expect(seen!.init.headers).toMatchObject({
      Authorization: "Bearer k",
      "Content-Type": "application/json",
      "Idempotency-Key": `booking-notification-7-${base.notificationCreatedAt.getTime()}`,
    });
    const { subject, html } = bookingEmail(base);
    expect(JSON.parse(seen!.init.body as string)).toEqual({
      from: "noreply@example.com",
      to: ["ops@example.com"],
      subject,
      html,
    });
  });

  it.each([
    [409, true],
    [429, true],
    [500, true],
    [503, true],
    [400, false],
    [401, false],
    [403, false],
    [422, false],
    [404, false],
  ])("classifies status %i as retry=%s", async (status, retry) => {
    const fetch = (async () => new Response("", { status, statusText: "Whatever" })) as typeof globalThis.fetch;
    const result = await resendSender({ ...opts, fetch })(base);
    expect(result).toMatchObject({ ok: false, retry });
    expect((result as { error: string }).error.startsWith(`${status} `)).toBe(true);
  });

  it("fails without retry on a 409 invalid_idempotent_request", async () => {
    const fetch = (async () => json(409, { name: "invalid_idempotent_request", message: "x" })) as typeof globalThis.fetch;
    expect(await resendSender({ ...opts, fetch })(base)).toEqual({
      ok: false,
      retry: false,
      error: "409 invalid_idempotent_request",
    });
  });

  it("still retries other 409 responses", async () => {
    const fetch = (async () => json(409, { name: "concurrent_idempotent_requests", message: "x" })) as typeof globalThis.fetch;
    expect(await resendSender({ ...opts, fetch })(base)).toEqual({
      ok: false,
      retry: true,
      error: "409 concurrent_idempotent_requests",
    });
  });

  it("uses the provider error name for a 4xx JSON body", async () => {
    const fetch = (async () => json(422, { name: "validation_error", message: "bad 010-0000-0001" })) as typeof globalThis.fetch;
    const result = await resendSender({ ...opts, fetch })(base);
    expect(result).toEqual({ ok: false, retry: false, error: "422 validation_error" });
  });

  it("reports an unparsable 200 as BAD_RESPONSE", async () => {
    const fetch = (async () => new Response("not json", { status: 200 })) as typeof globalThis.fetch;
    expect(await resendSender({ ...opts, fetch })(base)).toEqual({ ok: false, retry: true, error: "BAD_RESPONSE" });
  });

  it("reports a 200 without a string id as BAD_RESPONSE", async () => {
    const fetch = (async () => json(200, { ok: true })) as typeof globalThis.fetch;
    expect(await resendSender({ ...opts, fetch })(base)).toEqual({ ok: false, retry: true, error: "BAD_RESPONSE" });
  });

  it("retries on network errors", async () => {
    const fetch = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof globalThis.fetch;
    expect(await resendSender({ ...opts, fetch })(base)).toEqual({ ok: false, retry: true, error: "NETWORK" });
  });

  it("retries on timeouts", async () => {
    const fetch = ((_url: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
      })) as typeof globalThis.fetch;
    expect(await resendSender({ ...opts, fetch, timeoutMs: 20 })(base)).toEqual({ ok: false, retry: true, error: "TIMEOUT" });
  });
});
