import { Router, type RequestHandler, type Response } from "express";
import { z } from "zod";
import { actorOf, login, requireAdmin, type SupabaseAuth } from "../auth.ts";
import { toAdminBooking, type AdminBookingRow } from "../bookings.ts";
import type { Db } from "../db.ts";
import { HttpError, pgCode } from "../errors.ts";
import { kstDay } from "../notify/outbox.ts";
import { parse } from "../validate.ts";

const loginBody = z.object({ email: z.email(), password: z.string().min(1).max(200) });

const slotsBody = z.object({
  slots: z
    .array(
      z
        .object({ startsAt: z.iso.datetime({ offset: true }), endsAt: z.iso.datetime({ offset: true }) })
        .refine((s) => new Date(s.endsAt) > new Date(s.startsAt), { message: "endsAt은 startsAt보다 뒤여야 합니다." }),
    )
    .min(1)
    .max(200),
});

const DAY = 86_400_000;
const DEMO_SLOT_LIMIT = 20;

const slotsQuery = z.object({
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
});

const listQuery = z.object({
  status: z.enum(["confirmed", "cancelled"]).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().optional(),
});

// Keyset pagination: the cursor is the last id seen, opaque to clients.
const encodeCursor = (id: number) => Buffer.from(JSON.stringify({ id })).toString("base64url");
function decodeCursor(cursor: string) {
  try {
    const { id } = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (Number.isInteger(id) && id > 0) return id as number;
  } catch {
    /* fall through */
  }
  throw new HttpError(400, "INVALID_CURSOR", "cursor 값이 올바르지 않습니다.");
}

const DEFAULT_DAILY_CAP = 50;

export function adminRoutes(
  db: Db,
  jwtSecret: string,
  now: () => Date,
  loginLimiter: RequestHandler,
  supabase?: SupabaseAuth,
  notify: { enabled: boolean; dailyCap: number } = { enabled: false, dailyCap: DEFAULT_DAILY_CAP },
) {
  const router = Router();

  router.post("/login", loginLimiter, async (req, res) => {
    const { email, password } = parse(loginBody, req.body);
    res.json({ token: await login(db, jwtSecret, email, password) });
  });

  router.use(requireAdmin(jwtSecret, supabase));

  // What the proxies in front of the app send, so TRUST_PROXY can be set from evidence:
  // the rate limiter keys on req.ip, which must be the client's address, not a proxy's.
  router.get("/request-info", (req, res) => {
    if (actorOf(res).role === "demo") throw new HttpError(403, "FORBIDDEN", "권한이 없습니다.");
    const header = (name: string) => req.get(name) ?? null;
    res.json({
      ip: req.ip,
      ips: req.ips,
      trustProxy: req.app.get("trust proxy"),
      remoteAddress: req.socket.remoteAddress ?? null,
      xForwardedFor: header("x-forwarded-for"),
      cfConnectingIp: header("cf-connecting-ip"),
      trueClientIp: header("true-client-ip"),
      xRealIp: header("x-real-ip"),
    });
  });

  router.get("/slots", async (req, res) => {
    const q = parse(slotsQuery, req.query);
    const from = q.from ? new Date(q.from) : now();
    const to = q.to ? new Date(q.to) : new Date(from.getTime() + 14 * DAY);
    if (to <= from || to.getTime() - from.getTime() > 62 * DAY) {
      throw new HttpError(400, "VALIDATION_FAILED", "조회 기간은 62일 이내여야 합니다.");
    }
    const { rows } = await db.query<{
      id: number;
      starts_at: Date;
      ends_at: Date;
      source: "admin" | "demo";
      booking_id: number | null;
      booking_status: "confirmed" | "cancelled" | null;
    }>(
      `select s.id, s.starts_at, s.ends_at, s.source, b.id as booking_id, b.status as booking_status
         from slots s
         left join lateral (
           select id, status from bookings where slot_id = s.id
            order by (status = 'confirmed') desc, id desc limit 1
         ) b on true
        where s.starts_at >= $1 and s.starts_at < $2
        order by s.starts_at`,
      [from.toISOString(), to.toISOString()],
    );
    res.json({
      items: rows.map((r) => ({
        id: r.id,
        startsAt: r.starts_at.toISOString(),
        endsAt: r.ends_at.toISOString(),
        source: r.source,
        booking: r.booking_id === null ? null : { id: r.booking_id, status: r.booking_status },
      })),
    });
  });

  router.post("/slots", async (req, res) => {
    const { slots } = parse(slotsBody, req.body);
    if (slots.some((s) => new Date(s.startsAt) <= now())) {
      throw new HttpError(422, "SLOT_IN_PAST", "이미 시작했거나 지난 시간은 추가할 수 없습니다.");
    }
    const demo = actorOf(res).role === "demo";
    // Quota check and insert in one statement: over the cap inserts nothing.
    const { rows } = await db.query<{ created: number; over: boolean }>(
      `with input as (
         select (s->>'startsAt')::timestamptz as starts_at, (s->>'endsAt')::timestamptz as ends_at
           from jsonb_array_elements($1::jsonb) as s
       ),
       quota as (
         select ($2::boolean and (select count(*) from slots where source = 'demo' and starts_at > $3::timestamptz)
                                  + (select count(*) from input) > $5::int) as over
       ),
       ins as (
         insert into slots (starts_at, ends_at, source)
         select starts_at, ends_at, $4::text from input
          where not (select over from quota)
         on conflict (starts_at) do nothing
         returning id
       )
       select (select count(*) from ins)::int as created, (select over from quota) as over`,
      [JSON.stringify(slots), demo, now().toISOString(), demo ? "demo" : "admin", DEMO_SLOT_LIMIT],
    );
    if (rows[0]!.over) {
      throw new HttpError(429, "DEMO_QUOTA", `데모 계정은 시간을 최대 ${DEMO_SLOT_LIMIT}개까지만 추가할 수 있습니다.`);
    }
    res.status(201).json({ created: rows[0]!.created });
  });

  router.delete("/slots/:id", async (req, res) => {
    const id = parse(z.coerce.number().int().positive(), req.params.id);
    const demo = actorOf(res).role === "demo";
    const hasBooking = () => new HttpError(409, "SLOT_HAS_BOOKING", "예약 기록이 있는 시간은 삭제할 수 없습니다.");
    const deleted = await db.query(
      `delete from slots s
        where s.id = $1 and ($2::boolean = false or s.source = 'demo')
          and not exists (select 1 from bookings where slot_id = s.id)
        returning s.id`,
      [id, demo],
    ).catch((err) => {
      // A booking was committed while the delete waited for it.
      throw pgCode(err) === "23503" ? hasBooking() : err;
    });
    if (deleted.rows.length > 0) return void res.status(204).end();
    const slot = (await db.query<{ source: string }>("select source from slots where id = $1", [id])).rows[0];
    if (!slot || (demo && slot.source !== "demo")) throw new HttpError(404, "SLOT_NOT_FOUND", "없는 시간입니다.");
    throw hasBooking();
  });

  // demo sees and cancels only seed bookings; everyone else sees all.
  const seedOnly = (res: Response) => actorOf(res).role === "demo";
  const select = `select b.*, s.starts_at, s.ends_at,
         n.status as n_status, n.attempts as n_attempts, n.last_error as n_last_error, n.sent_at as n_sent_at
    from bookings b
    join slots s on s.id = b.slot_id
    left join notifications n on n.booking_id = b.id`;

  router.get("/bookings", async (req, res) => {
    const q = parse(listQuery, req.query);
    const before = q.cursor ? decodeCursor(q.cursor) : null;
    const { rows } = await db.query<AdminBookingRow>(
      `${select}
        where ($1::text is null or b.status = $1)
          and ($2::int is null or b.id < $2)
          and ($4::boolean = false or b.source = 'seed')
        order by b.id desc
        limit $3`,
      [q.status ?? null, before, q.limit + 1, seedOnly(res)],
    );
    const items = rows.slice(0, q.limit);
    const last = items.at(-1);
    res.json({
      items: items.map(toAdminBooking),
      nextCursor: rows.length > q.limit && last ? encodeCursor(last.id) : null,
    });
  });

  // Counts only (no PII), so every role may read it, demo included.
  router.get("/notifications/summary", async (_req, res) => {
    const [start, end] = kstDay(now());
    const { rows } = await db.query<{ sent: number; pending: number; sending: number; failed: number; skipped: number }>(
      `select
         count(*) filter (where n.status = 'sent' and n.sent_at >= $1::timestamptz and n.sent_at < $2::timestamptz)::int as sent,
         -- Waiting is a current state, not a daily total: a notification still retrying since yesterday is waiting now.
         count(*) filter (where n.status in ('pending', 'sending'))::int as pending,
         count(*) filter (where n.status = 'sending')::int as sending,
         count(*) filter (where n.status = 'failed' and n.created_at >= $1::timestamptz and n.created_at < $2::timestamptz)::int as failed,
         count(*) filter (where n.status = 'skipped' and n.created_at >= $1::timestamptz and n.created_at < $2::timestamptz)::int as skipped
       from notifications n join bookings b on b.id = n.booking_id
      where b.source = 'public'`,
      [start.toISOString(), end.toISOString()],
    );
    const c = rows[0]!;
    res.json({
      enabled: notify.enabled,
      dailyCap: notify.dailyCap,
      today: { sent: c.sent, pending: c.pending, failed: c.failed, skipped: c.skipped },
      remainingToday: Math.max(0, notify.dailyCap - c.sent - c.sending),
    });
  });

  router.post("/bookings/:id/cancel", async (req, res) => {
    const id = parse(z.coerce.number().int().positive(), req.params.id);
    const demo = seedOnly(res);
    await db.query(
      `update bookings set status = 'cancelled', cancelled_at = $2, cancelled_by = $3
        where id = $1 and status = 'confirmed' and ($4::boolean = false or source = 'seed')`,
      [id, now().toISOString(), actorOf(res).id, demo],
    );
    const booking = (
      await db.query<AdminBookingRow>(`${select} where b.id = $1 and ($2::boolean = false or b.source = 'seed')`, [id, demo])
    ).rows[0];
    if (!booking) throw new HttpError(404, "BOOKING_NOT_FOUND", "없는 예약입니다.");
    res.json(toAdminBooking(booking));
  });

  return router;
}
