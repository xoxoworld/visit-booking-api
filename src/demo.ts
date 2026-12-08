import type { Db } from "./db.ts";

const HOUR = 3_600_000;
const KST_OFFSET = 9 * HOUR;
const DAYS = 14;
const HOURS_KST = [10, 13, 15];

/** Demo visit slots: 14 days from today in KST, weekdays at 10, 13 and 15 (one hour), skipping times already started. */
export function demoSlots(now: Date): { startsAt: string; endsAt: string }[] {
  const kstNow = new Date(now.getTime() + KST_OFFSET);
  const [y, m, d] = [kstNow.getUTCFullYear(), kstNow.getUTCMonth(), kstNow.getUTCDate()];
  const slots = [];
  for (let day = 0; day < DAYS; day++) {
    const weekday = new Date(Date.UTC(y, m, d + day)).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    for (const hour of HOURS_KST) {
      const start = Date.UTC(y, m, d + day, hour) - KST_OFFSET;
      if (start <= now.getTime()) continue;
      slots.push({ startsAt: new Date(start).toISOString(), endsAt: new Date(start + HOUR).toISOString() });
    }
  }
  return slots;
}

/** Sample bookings the daily reset recreates so the admin screen is never empty. `dayIndex`: which demo day (0 = first day of demoSlots), at its first (10:00 KST) time. */
export const SEED_BOOKINGS: readonly {
  customerName: string;
  phone: string;
  address: string;
  memo: string | null;
  dayIndex: number;
  cancelled?: boolean;
  /** Example notification state: sent (sent_at = reset time), pending (retry in 30 min after a 503) or failed (422). */
  notification: { status: "sent" | "pending" | "failed"; attempts: number; lastError?: string };
}[] = [
  { customerName: "김민수", phone: "010-0000-0001", address: "경기도 화성시 동탄대로 100", memo: "창고 지붕 누수", dayIndex: 0, notification: { status: "sent", attempts: 1 } },
  { customerName: "이서연", phone: "010-0000-0002", address: "경기도 평택시 중앙로 25", memo: null, dayIndex: 1, notification: { status: "sent", attempts: 1 } },
  { customerName: "박준호", phone: "010-0000-0003", address: "충청남도 천안시 서북구 공원로 8", memo: "외벽 균열 확인 요청", dayIndex: 2, notification: { status: "pending", attempts: 2, lastError: "503 Service Unavailable" } },
  { customerName: "최지은", phone: "010-0000-0004", address: "경기도 안성시 시청길 3", memo: "공장 증축 견적", dayIndex: 3, notification: { status: "failed", attempts: 1, lastError: "422 validation_error" } },
  { customerName: "정우진", phone: "010-0000-0005", address: "경기도 오산시 오산로 77", memo: "일정이 바뀌어 취소", dayIndex: 4, cancelled: true, notification: { status: "sent", attempts: 1 } },
];

/** Start time of the first demo slot (10:00 KST) of the `dayIndex`-th demo day. */
function seedStart(slots: { startsAt: string }[], dayIndex: number) {
  const days = new Map<string, string>();
  for (const { startsAt } of slots) {
    const kstDay = new Date(new Date(startsAt).getTime() + KST_OFFSET).toISOString().slice(0, 10);
    if (!days.has(kstDay)) days.set(kstDay, startsAt);
  }
  return [...days.values()][dayIndex];
}

/**
 * Daily demo reset: deletes every booking, every past slot and every slot demo visitors added,
 * refills demoSlots, then recreates the seed bookings (one per slot, one of them cancelled)
 * and one example notification per seed booking (see SEED_BOOKINGS).
 * Four statements, because sibling CTEs share one snapshot: an insert in the same statement as the
 * delete would see a demo slot at a demo time as a conflict, skip it, and lose it when the delete runs.
 * The notifications insert is separate only because it needs the new booking ids.
 * Each statement is atomic, and a failure between them is fixed by running the reset again.
 */
export async function resetDemo(db: Db, now: Date) {
  const slots = demoSlots(now);
  const { rows: deleted } = await db.query<{ deletedBookings: number; deletedSlots: number }>(
    `with b as (delete from bookings returning 1),
          s as (delete from slots where starts_at <= $1 or source = 'demo' returning 1)
     select (select count(*) from b)::int as "deletedBookings",
            (select count(*) from s)::int as "deletedSlots"`,
    [now.toISOString()],
  );
  const { rows: added } = await db.query<{ addedSlots: number }>(
    `with i as (insert into slots (starts_at, ends_at)
                select (x->>'startsAt')::timestamptz, (x->>'endsAt')::timestamptz
                  from jsonb_array_elements($1::jsonb) x
                on conflict (starts_at) do nothing
                returning 1)
     select count(*)::int as "addedSlots" from i`,
    [JSON.stringify(slots)],
  );
  const seeds = SEED_BOOKINGS.map((b) => ({ ...b, startsAt: seedStart(slots, b.dayIndex), cancelled: b.cancelled ?? false }));
  const seeded = await db.query<{ id: number; phone: string }>(
    `insert into bookings (slot_id, customer_name, phone, address, memo, status, source, cancelled_at)
     select s.id, x->>'customerName', x->>'phone', x->>'address', x->>'memo',
            case when (x->>'cancelled')::boolean then 'cancelled' else 'confirmed' end, 'seed',
            case when (x->>'cancelled')::boolean then $2::timestamptz end
       from jsonb_array_elements($1::jsonb) x
       join slots s on s.starts_at = (x->>'startsAt')::timestamptz
     returning id, phone`,
    [JSON.stringify(seeds), now.toISOString()],
  );
  const byPhone = new Map(SEED_BOOKINGS.map((b) => [b.phone, b.notification]));
  const notes = seeded.rows.map((r) => ({ bookingId: r.id, ...byPhone.get(r.phone)! }));
  const notified = await db.query(
    `insert into notifications (booking_id, status, attempts, next_attempt_at, last_error, sent_at, created_at)
     select (x->>'bookingId')::int, x->>'status', (x->>'attempts')::int,
            case when x->>'status' = 'pending' then $2::timestamptz + interval '30 minutes' else $2::timestamptz end,
            x->>'lastError',
            case when x->>'status' = 'sent' then $2::timestamptz end,
            $2::timestamptz
       from jsonb_array_elements($1::jsonb) x
     returning 1`,
    [JSON.stringify(notes), now.toISOString()],
  );
  return { ...deleted[0]!, ...added[0]!, seedBookings: seeded.rows.length, seedNotifications: notified.rows.length };
}
