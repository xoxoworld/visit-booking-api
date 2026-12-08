import { Router } from "express";
import { z } from "zod";
import { login, requireAdmin, type SupabaseAuth } from "../auth.ts";
import { toBooking, type BookingRow } from "../bookings.ts";
import type { Db } from "../db.ts";
import { HttpError } from "../errors.ts";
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

export function adminRoutes(db: Db, jwtSecret: string, now: () => Date, supabase?: SupabaseAuth) {
  const router = Router();

  router.post("/login", async (req, res) => {
    const { email, password } = parse(loginBody, req.body);
    res.json({ token: await login(db, jwtSecret, email, password) });
  });

  router.use(requireAdmin(jwtSecret, supabase));

  // What the proxies in front of the app send, so TRUST_PROXY can be set from evidence:
  // the rate limiter keys on req.ip, which must be the client's address, not a proxy's.
  router.get("/request-info", (req, res) => {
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

  router.post("/slots", async (req, res) => {
    const { slots } = parse(slotsBody, req.body);
    const { rows } = await db.query(
      `insert into slots (starts_at, ends_at)
       select (s->>'startsAt')::timestamptz, (s->>'endsAt')::timestamptz
         from jsonb_array_elements($1::jsonb) as s
       on conflict (starts_at) do nothing
       returning id`,
      [JSON.stringify(slots)],
    );
    res.status(201).json({ created: rows.length });
  });

  router.get("/bookings", async (req, res) => {
    const q = parse(listQuery, req.query);
    const before = q.cursor ? decodeCursor(q.cursor) : null;
    const { rows } = await db.query<BookingRow>(
      `select * from bookings
        where ($1::text is null or status = $1)
          and ($2::int is null or id < $2)
        order by id desc
        limit $3`,
      [q.status ?? null, before, q.limit + 1],
    );
    const items = rows.slice(0, q.limit);
    const last = items.at(-1);
    res.json({
      items: items.map(toBooking),
      nextCursor: rows.length > q.limit && last ? encodeCursor(last.id) : null,
    });
  });

  router.post("/bookings/:id/cancel", async (req, res) => {
    const id = parse(z.coerce.number().int().positive(), req.params.id);
    const { rows } = await db.query<BookingRow>(
      `update bookings set status = 'cancelled', cancelled_at = $2
        where id = $1 and status = 'confirmed'
        returning *`,
      [id, now().toISOString()],
    );
    const booking = rows[0] ?? (await db.query<BookingRow>("select * from bookings where id = $1", [id])).rows[0];
    if (!booking) throw new HttpError(404, "BOOKING_NOT_FOUND", "없는 예약입니다.");
    res.json(toBooking(booking));
  });

  return router;
}
