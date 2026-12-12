import { randomUUID } from "node:crypto";
import type { Db } from "../db.ts";
import type { NotificationBooking, Sender } from "./mail.ts";

/** Wait after failed attempts 1, 2, 3 and 4. */
export const RETRY_DELAYS_MS = [60_000, 300_000, 1_800_000, 7_200_000];
export const MAX_ATTEMPTS = 5;

const DAY = 86_400_000;
const KST_OFFSET = 9 * 3_600_000;
const STALE_MS = DAY;
const DEFAULT_BATCH = 5;
const ERROR_RETRY_MS = 60_000;
const MIN_WAKE_MS = 1_000;
const LOCK_MS = 120_000;

type Claimed = {
  id: string | number;
  booking_id: number;
  prior_attempts: number;
  attempts: number;
  created_at: Date;
  last_error: string | null;
  booking_status: "confirmed" | "cancelled";
  customer_name: string;
  phone: string;
  address: string;
  memo: string | null;
  starts_at: Date;
};

/**
 * One statement: lock due public rows (skipping rows another run holds), mark them `sending` for 2 minutes and
 * count the attempt. A row whose lock is live is not due, so overlapping runs never claim the same row.
 * The attempt count stops at MAX_ATTEMPTS; `prior_attempts` tells a row that had already used them all.
 * $4 is `now + LOCK_MS`. $5 is a random token for this run; the final write matches on it, so a run whose lock
 * expired and was re-claimed can never write, even if the new lock time happened to equal the old one.
 */
const CLAIM_SQL = `
  with due as (
    select n.id, n.booking_id, n.attempts
      from notifications n
      join bookings b on b.id = n.booking_id
     where b.source = 'public'
       and ((n.status = 'pending' and n.next_attempt_at <= $1::timestamptz)
         or (n.status = 'sending' and n.locked_until < $1::timestamptz))
     order by n.id
     limit $2
       for update of n skip locked
  )
  update notifications n
     set status = 'sending',
         attempts = least(n.attempts + 1, $3::int),
         locked_until = $4::timestamptz,
         claim_token = $5::uuid
    from due
    join bookings b on b.id = due.booking_id
    join slots s on s.id = b.slot_id
   where n.id = due.id
  returning n.id, n.booking_id, due.attempts as prior_attempts, n.attempts, n.created_at, n.last_error,
            b.status as booking_status, b.customer_name, b.phone, b.address, b.memo, s.starts_at`;

/** Public notifications sent today (KST) plus those another run is sending (claimed today), outside this batch. */
const USED_TODAY_SQL = `
  select count(*)::int as used
    from notifications n
    join bookings b on b.id = n.booking_id
   where b.source = 'public'
     and ((n.status = 'sent' and n.sent_at >= $1::timestamptz and n.sent_at < $2::timestamptz)
       or (n.status = 'sending' and n.booking_id <> all($3::int[])
           and n.locked_until - interval '2 minutes' >= $1::timestamptz
           and n.locked_until - interval '2 minutes' < $2::timestamptz))`;

/**
 * When the next public row becomes claimable: a pending row's retry time or a live lock's expiry. Null when nothing
 * is waiting, so the notifier sets no timer and an idle server leaves the database alone (Neon can scale to zero).
 */
const NEXT_WAKE_SQL = `
  select min(case when n.status = 'pending' then n.next_attempt_at else n.locked_until end) as at
    from notifications n
    join bookings b on b.id = n.booking_id
   where b.source = 'public' and n.status in ('pending', 'sending')`;

/** [start, end) of the KST calendar day containing `now`, as UTC instants. */
export function kstDay(now: Date): [Date, Date] {
  const start = Math.floor((now.getTime() + KST_OFFSET) / DAY) * DAY - KST_OFFSET;
  return [new Date(start), new Date(start + DAY)];
}

type Finish = {
  status: "pending" | "sent" | "failed" | "skipped";
  lastError: string | null;
  providerId?: string;
  sentAt?: Date;
  nextAttemptAt?: Date;
};

/**
 * Writes the outcome only while this run still holds the claim (`sending` with the token it set). If the lock
 * expired and another run re-claimed the row, this write is a late writer and does nothing. Returns whether it applied.
 */
async function finish(db: Db, bookingId: number, claimToken: string, f: Finish) {
  const { rows } = await db.query(
    `update notifications
        set status = $3, last_error = $4, locked_until = null, claim_token = null,
            provider_id = coalesce($5, provider_id),
            sent_at = coalesce($6::timestamptz, sent_at),
            next_attempt_at = coalesce($7::timestamptz, next_attempt_at)
      where booking_id = $1 and status = 'sending' and claim_token = $2::uuid
      returning 1`,
    [
      bookingId,
      claimToken,
      f.status,
      f.lastError,
      f.providerId ?? null,
      f.sentAt?.toISOString() ?? null,
      f.nextAttemptAt?.toISOString() ?? null,
    ],
  );
  return rows.length > 0;
}

type Outcome = "sent" | "retried" | "failed" | "skipped";

export async function processOutbox(
  db: Db,
  send: Sender,
  opts: { now: Date; dailyCap: number; batch?: number },
): Promise<{ sent: number; retried: number; failed: number; skipped: number }> {
  const { now, dailyCap } = opts;
  const result = { sent: 0, retried: 0, failed: 0, skipped: 0 };
  const lockedUntil = new Date(now.getTime() + LOCK_MS).toISOString();
  const claimToken = randomUUID();
  const claimed = (
    await db.query<Claimed>(CLAIM_SQL, [
      now.toISOString(),
      opts.batch ?? DEFAULT_BATCH,
      MAX_ATTEMPTS,
      lockedUntil,
      claimToken,
    ])
  ).rows.sort((a, b) => Number(a.id) - Number(b.id));
  const batchIds = claimed.map((r) => r.booking_id);
  const [dayStart, dayEnd] = kstDay(now);

  for (const r of claimed) {
    const done = async (outcome: Outcome, f: Finish) => {
      if (await finish(db, r.booking_id, claimToken, f)) result[outcome]++;
    };
    if (r.prior_attempts >= MAX_ATTEMPTS) {
      await done("failed", { status: "failed", lastError: r.last_error ? `MAX_ATTEMPTS (${r.last_error})` : "MAX_ATTEMPTS" });
      continue;
    }
    if (r.booking_status === "cancelled") {
      await done("skipped", { status: "skipped", lastError: "BOOKING_CANCELLED" });
      continue;
    }
    if (now.getTime() - new Date(r.created_at).getTime() > STALE_MS) {
      await done("skipped", { status: "skipped", lastError: "STALE" });
      continue;
    }
    const { used } = (
      await db.query<{ used: number }>(USED_TODAY_SQL, [dayStart.toISOString(), dayEnd.toISOString(), batchIds])
    ).rows[0]!;
    if (used >= dailyCap) {
      await done("skipped", { status: "skipped", lastError: "DAILY_CAP" });
      continue;
    }

    const b: NotificationBooking = {
      id: r.booking_id,
      customerName: r.customer_name,
      phone: r.phone,
      address: r.address,
      memo: r.memo,
      startsAt: new Date(r.starts_at),
      notificationCreatedAt: new Date(r.created_at),
    };
    const res = await send(b);
    if (res.ok) {
      await done("sent", { status: "sent", lastError: null, providerId: res.id, sentAt: now });
    } else if (res.retry && r.attempts < MAX_ATTEMPTS) {
      const nextAttemptAt = new Date(now.getTime() + RETRY_DELAYS_MS[r.attempts - 1]!);
      await done("retried", { status: "pending", lastError: res.error, nextAttemptAt });
    } else {
      await done("failed", { status: "failed", lastError: res.error });
    }
  }
  return result;
}

export function createNotifier(opts: {
  db: Db;
  send: Sender;
  now?: () => Date;
  dailyCap: number;
  log?: (err: unknown) => void;
  /** Injected in tests; defaults to setTimeout / clearTimeout. */
  timers?: { set(fn: () => void, ms: number): unknown; clear(handle: unknown): void };
}): { kick(): void; start(): void; stop(): Promise<void> } {
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? ((err: unknown) => console.error("notifier run failed:", err));
  let running: Promise<void> | null = null;
  let again = false;
  const timers = opts.timers ?? {
    set: (fn: () => void, ms: number) => setTimeout(fn, ms).unref(),
    clear: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
  };
  let timer: unknown;
  let started = false;
  let stopped = false;
  const safeLog = (err: unknown) => {
    try {
      log(err);
    } catch {
      // a failing logger must not break the loop
    }
  };

  /** One timer at most, set for the next due row; none when nothing waits. A failed run retries after a minute. */
  const schedule = async (failed: boolean) => {
    if (timer !== undefined) timers.clear(timer);
    timer = undefined;
    let wait: number | null = ERROR_RETRY_MS;
    if (!failed) {
      try {
        const { at } = (await opts.db.query<{ at: Date | null }>(NEXT_WAKE_SQL)).rows[0]!;
        wait = at ? Math.max(MIN_WAKE_MS, new Date(at).getTime() - now().getTime()) : null;
      } catch (err) {
        safeLog(err);
      }
    }
    if (wait !== null && !stopped) timer = timers.set(kick, wait);
  };

  // Single-flight: `running` is cleared in the same synchronous step as the last `again` check,
  // so a kick can never land between them and be lost.
  const loop = async () => {
    do {
      again = false;
      let failed = false;
      try {
        await processOutbox(opts.db, opts.send, { now: now(), dailyCap: opts.dailyCap });
      } catch (err) {
        failed = true;
        safeLog(err);
      }
      await schedule(failed);
    } while (again);
    running = null;
  };

  const kick = () => {
    if (running) {
      again = true;
      return;
    }
    running = loop();
  };

  return {
    kick,
    /** Runs once now (catching rows left over from before a restart); later runs come from kicks and the wake-up timer. */
    start() {
      if (started) return;
      started = true;
      kick();
    },
    /** Waits for the running batch, then drops the wake-up timer; later kicks still run but set no timer. */
    async stop() {
      await running;
      stopped = true;
      if (timer !== undefined) timers.clear(timer);
      timer = undefined;
    },
  };
}
