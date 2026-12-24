import { createHash } from "node:crypto";
import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { toBooking, type BookingRow } from "../bookings.ts";
import type { Db } from "../db.ts";
import { HttpError, pgCode } from "../errors.ts";
import { parse } from "../validate.ts";

const DAY = 86_400_000;

const slotsQuery = z.object({
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
});

const bookingBody = z.object({
  slotId: z.number().int().positive(),
  customerName: z.string().trim().min(1).max(50),
  phone: z.string().trim().regex(/^0\d{1,2}-?\d{3,4}-?\d{4}$/, "전화번호 형식이 올바르지 않습니다."),
  address: z.string().trim().min(1).max(200),
  memo: z.string().trim().max(1000).optional(),
});

const idempotencyKey = z.string().min(1).max(200).optional();

export function publicRoutes(db: Db, now: () => Date, bookingLimiter: RequestHandler, notifier?: { kick(): void }) {
  const router = Router();

  router.get("/slots", async (req, res) => {
    const q = parse(slotsQuery, req.query);
    const from = q.from ? new Date(q.from) : now();
    const to = q.to ? new Date(q.to) : new Date(from.getTime() + 14 * DAY);
    if (to <= from || to.getTime() - from.getTime() > 62 * DAY) {
      throw new HttpError(400, "VALIDATION_FAILED", "조회 기간은 62일 이내여야 합니다.");
    }
    const { rows } = await db.query<{ id: number; starts_at: Date; ends_at: Date; available: boolean }>(
      `select s.id, s.starts_at, s.ends_at, b.id is null as available
         from slots s
         left join bookings b on b.slot_id = s.id and b.status = 'confirmed'
        where s.starts_at > $1 and s.starts_at >= $2 and s.starts_at < $3
        order by s.starts_at`,
      [now().toISOString(), from.toISOString(), to.toISOString()],
    );
    res.json({
      slots: rows.map((r) => ({
        id: r.id,
        startsAt: new Date(r.starts_at).toISOString(),
        endsAt: new Date(r.ends_at).toISOString(),
        available: r.available,
      })),
    });
  });

  router.post("/bookings", bookingLimiter, async (req, res) => {
    const body = parse(bookingBody, req.body);
    const key = parse(idempotencyKey, req.get("Idempotency-Key"));
    const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");

    // A retried request (same key) gets the original answer instead of a second booking.
    const replay = async () => {
      if (!key) return false;
      const { rows } = await db.query<BookingRow>("select * from bookings where idempotency_key = $1", [key]);
      const existing = rows[0];
      if (!existing) return false;
      if (existing.request_hash !== hash) {
        throw new HttpError(422, "IDEMPOTENCY_KEY_REUSED", "같은 Idempotency-Key로 다른 요청을 보낼 수 없습니다.");
      }
      res.status(200).set("Idempotent-Replayed", "true").json(toBooking(existing));
      return true;
    };
    if (await replay()) return;

    const { rows: slots } = await db.query<{ starts_at: Date }>("select starts_at from slots where id = $1", [body.slotId]);
    const slot = slots[0];
    if (!slot) throw new HttpError(404, "SLOT_NOT_FOUND", "없는 예약 시간입니다.");
    if (new Date(slot.starts_at) <= now()) throw new HttpError(422, "SLOT_IN_PAST", "이미 지난 예약 시간입니다.");

    try {
      const { rows } = await db.query<BookingRow>(
        `with b as (
           insert into bookings (slot_id, customer_name, phone, address, memo, idempotency_key, request_hash, created_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8)
           returning *
         ), n as (
           insert into notifications (booking_id, status, next_attempt_at, created_at)
           select id, 'pending', $8, $8 from b
         )
         select * from b`,
        [body.slotId, body.customerName, body.phone, body.address, body.memo ?? null, key ?? null, key ? hash : null, now().toISOString()],
      );
      res.status(201).json(toBooking(rows[0]!));
      notifier?.kick();
    } catch (err) {
      // An admin deleted the slot after the check above.
      if (pgCode(err) === "23503") throw new HttpError(404, "SLOT_NOT_FOUND", "없는 예약 시간입니다.");
      if (pgCode(err) !== "23505") throw err;
      // Two requests with the same key raced: the loser replays the winner.
      if (await replay()) return;
      throw new HttpError(409, "SLOT_TAKEN", "이미 예약된 시간입니다.");
    }
  });

  return router;
}
