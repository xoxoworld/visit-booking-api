const HOUR = 3_600_000;
const KST_OFFSET = 9 * HOUR;
const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];
const ADMIN_URL = "https://jayeon-platform.vercel.app/admin/visits";
const RESEND_URL = "https://api.resend.com/emails";
const DEFAULT_TIMEOUT_MS = 10_000;
/** Non-5xx statuses worth retrying: idempotency-key conflict (request still in flight) and rate limit. 5xx is checked separately. */
const RETRY_STATUSES = new Set([409, 429]);

export type NotificationBooking = {
  id: number;
  customerName: string;
  phone: string;
  address: string;
  memo: string | null;
  startsAt: Date;
  /** `created_at` of the notification row. Part of the idempotency key so ids reused across databases do not collide. */
  notificationCreatedAt: Date;
};

export type SendResult = { ok: true; id: string } | { ok: false; retry: boolean; error: string };
export type Sender = (b: NotificationBooking) => Promise<SendResult>;

function escapeHtml(s: string) {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** "M/D(요일) HH:mm" in KST. */
function formatKst(d: Date) {
  const k = new Date(d.getTime() + KST_OFFSET);
  const hh = String(k.getUTCHours()).padStart(2, "0");
  const mm = String(k.getUTCMinutes()).padStart(2, "0");
  return `${k.getUTCMonth() + 1}/${k.getUTCDate()}(${WEEKDAYS[k.getUTCDay()]}) ${hh}:${mm}`;
}

export function bookingEmail(b: NotificationBooking): { subject: string; html: string } {
  const when = formatKst(b.startsAt);
  const rows: [string, string][] = [
    ["방문 일시", when],
    ["성함", b.customerName],
    ["연락처", b.phone],
    ["현장 주소", b.address],
    ["메모", b.memo || "-"],
  ];
  const items = rows.map(([label, value]) => `<tr><th align="left">${label}</th><td>${escapeHtml(value)}</td></tr>`).join("");
  const html =
    `<h2>새 방문 예약 #${escapeHtml(String(b.id))}</h2>` +
    `<table cellpadding="6">${items}</table>` +
    `<p><a href="${ADMIN_URL}">${ADMIN_URL}</a></p>`;
  return { subject: `[자연건축] 새 방문 예약 #${b.id} — ${when}`, html };
}

/** Provider error name from a JSON body, if any. The message is never read: it can echo PII. */
async function errorName(res: Response): Promise<string> {
  try {
    const body: unknown = await res.json();
    const name = (body as { name?: unknown } | null)?.name;
    if (typeof name === "string" && name) return name.slice(0, 64);
  } catch {
    // not JSON
  }
  return res.statusText;
}

export function resendSender(opts: {
  apiKey: string;
  from: string;
  to: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}): Sender {
  const doFetch = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return async (b) => {
    const { subject, html } = bookingEmail(b);
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const res = await doFetch(RESEND_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${opts.apiKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": `booking-notification-${b.id}-${b.notificationCreatedAt.getTime()}`,
        },
        body: JSON.stringify({ from: opts.from, to: [opts.to], subject, html }),
        signal,
      });
      if (res.ok) {
        const id = await res.json().then(
          (body: unknown) => (body as { id?: unknown } | null)?.id,
          () => undefined,
        );
        if (typeof id !== "string" || !id) return { ok: false, retry: true, error: "BAD_RESPONSE" };
        return { ok: true, id };
      }
      const name = await errorName(res);
      const error = `${res.status} ${name}`.trim();
      // Same key with a different payload: retrying the same request can never succeed.
      if (res.status === 409 && name === "invalid_idempotent_request") return { ok: false, retry: false, error };
      return { ok: false, retry: res.status >= 500 || RETRY_STATUSES.has(res.status), error };
    } catch {
      return { ok: false, retry: true, error: signal.aborted ? "TIMEOUT" : "NETWORK" };
    }
  };
}
