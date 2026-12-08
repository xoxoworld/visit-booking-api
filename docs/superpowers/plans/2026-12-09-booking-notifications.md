# Booking Notifications Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Email the operator when a public visit booking is created, through a transactional outbox with retries, idempotent sends and a daily cap, and show delivery status in the jayeon admin.

**Architecture:** The public booking insert also writes a `notifications` row in the same SQL statement. An in-process notifier, kicked after each new booking and run every 60 s, claims due rows, sends them through the Resend REST API (`fetch`, `Idempotency-Key`), and records the outcome. The admin API exposes per-booking status and a PII-free daily summary. jayeon renders both.

**Tech Stack:** Node 24, Express 5, TypeScript, PostgreSQL / PGlite, Vitest + supertest (API). Next.js 16, Vitest, Playwright (jayeon).

**Spec:** `docs/superpowers/specs/2026-12-09-booking-notifications-design.md` (this repo)

**Repos and branches:**
- Tasks 1–6: `visit-booking-api`, branch `feat/booking-notifications` (already holds the spec).
- Tasks 7–8: `jayeon-platform`, new branch `feat/booking-notifications` from `main`.

## Global Constraints

- No new runtime dependencies. Call Resend with global `fetch`: `POST https://api.resend.com/emails`, headers `Authorization: Bearer <key>`, `Content-Type: application/json`, `Idempotency-Key: booking-notification-<bookingId>`, body `{ from, to: [to], subject, html }`.
- Notification statuses are exactly `pending`, `sending`, `sent`, `failed`, `skipped`.
- Retry delays after failed attempts 1, 2, 3 and 4: 1 min, 5 min, 30 min, 2 h. At most 5 attempts in total. Claim lock: 2 min. Batch: 5 rows. Interval: 60 s. Send timeout: 10 s. Stale after 24 h.
- `last_error` codes fixed by the spec: `DAILY_CAP`, `BOOKING_CANCELLED`, `STALE`, `MAX_ATTEMPTS`. Provider failures store `"<status> <error name or statusText>"`, or `TIMEOUT` / `NETWORK`. Never store PII.
- Retry on 409, 429, 5xx, timeout and network errors. Fail at once on 400, 401, 403 and 422. Any other 4xx also fails at once.
- Daily cap: env `NOTIFY_DAILY_CAP`, default `50`. "Today" means the KST calendar date (UTC+9).
- Only `bookings.source = 'public'` rows ever get claimed or sent.
- Env vars: `RESEND_API_KEY`, `NOTIFY_TO`, `NOTIFY_FROM` (default `자연건축 예약 <onboarding@resend.dev>`), `NOTIFY_DAILY_CAP`. If the key or `NOTIFY_TO` is missing, the notifier is not started and the summary reports `enabled: false`.
- Email subject: `[자연건축] 새 방문 예약 #<id> — <M/D(요일) HH:mm>` in KST, for example `[자연건축] 새 방문 예약 #7 — 12/11(금) 13:00`. The body lists 방문 일시, 성함, 연락처, 현장 주소, 메모 (`-` if none) and the link `https://jayeon-platform.vercel.app/admin/visits`. Every interpolated value is HTML-escaped.
- Tests run on PGlite (`npm test`) and on real Postgres 17 in CI (`TEST_DATABASE_URL`). Inject a fake sender, never real network. Never connect to the hosted Neon or Supabase databases.
- jayeon copy, verbatim:
  - Badges: `발송됨` · `대기` · `재시도 n회` · `실패` · `건너뜀(하루 상한)` · `—`.
  - Summary line: `오늘 알림: 발송 n · 대기 n · 실패 n · 건너뜀 n · 남은 한도 n/<cap>`.
  - Disabled: `알림 꺼짐(설정 없음)`.
  - Demo note: `알림 상태는 예시입니다`.

## Review Focus

1. **Two notifier runs overlap** (the kick races the interval, or two instances run during a deploy): one notification must still be sent exactly once. The test lives in Task 3.
2. **The mail provider hangs:** `POST /bookings` must still answer 201 at once. The test lives in Task 4.
3. **A customer name or memo contains HTML** (`<script>`, `&`, quotes): the email shows it as text. The test lives in Task 2.
4. **The demo account must not see PII:** the summary is counts only, and the booking list still shows seed bookings only, now with a `notification` field. The test lives in Task 5.
5. **KST midnight:** a send at 23:59 KST and one at 00:01 KST belong to different days for the cap and the summary. The tests live in Tasks 3 and 5.

---

### Task 1: Outbox table and transactional insert

**Files:**
- Create: `migrations/003_notifications.sql`
- Modify: `src/routes/public.ts` (the booking insert)
- Test: `tests/notifications.test.ts` (new)

**Interfaces:**
- Produces: table `notifications(id, booking_id unique → bookings(id) on delete cascade, status, attempts int default 0, next_attempt_at timestamptz, locked_until timestamptz null, last_error text null, provider_id text null, sent_at timestamptz null, created_at timestamptz)`, with a `status` check constraint for the five values. Add an index that serves the claim (`status, next_attempt_at`).
- `resetDb` already truncates `bookings ... cascade`, which reaches `notifications`. Confirm this.

- [ ] **Step 1: Write the failing tests** in `tests/notifications.test.ts` (describe "outbox"):
  - `creates one pending notification per new public booking`: POST a booking, then expect 1 row with `status = 'pending'`, `attempts = 0`, `next_attempt_at = NOW` (use the injected `now`), and `booking_id` = the response id.
  - `does not create a second notification on an idempotent replay`: the same `Idempotency-Key` twice still gives 1 row.
  - `does not create notifications for seed bookings or failed bookings`: `addSeedBooking` gives 0 rows. A `SLOT_TAKEN` 409 adds no row.
  - `deletes notifications with their booking`: delete the booking, then 0 rows.
- [ ] **Step 2: Run** `npx vitest run tests/notifications.test.ts`. Expect FAIL (relation `notifications` does not exist).
- [ ] **Step 3: Implement** the migration. Rewrite the insert as `with b as (insert into bookings ... returning *), n as (insert into notifications (booking_id, status, next_attempt_at, created_at) select id, 'pending', $8, $8 from b) select * from b`. Keep the `23505` handling unchanged.
- [ ] **Step 4: Run** `npm test`. Expect PASS (all files).
- [ ] **Step 5: Commit** with the message `feat: Record a pending notification with each public booking (outbox)`.

### Task 2: Email content and Resend sender

**Files:**
- Create: `src/notify/mail.ts`
- Test: `tests/mail.test.ts`

**Interfaces:**
- Produces:
  - `type NotificationBooking = { id: number; customerName: string; phone: string; address: string; memo: string | null; startsAt: Date }`
  - `bookingEmail(b: NotificationBooking): { subject: string; html: string }`
  - `type SendResult = { ok: true; id: string } | { ok: false; retry: boolean; error: string }`
  - `type Sender = (b: NotificationBooking) => Promise<SendResult>`
  - `resendSender(opts: { apiKey: string; from: string; to: string; fetch?: typeof fetch; timeoutMs?: number }): Sender`. The default timeout is 10 000 ms. It sends the Idempotency-Key from Global Constraints.

- [ ] **Step 1: Write the failing tests:**
  - `formats the subject in KST`: startsAt `2026-12-11T04:00:00Z`, id 7 gives subject `[자연건축] 새 방문 예약 #7 — 12/11(금) 13:00`.
  - `escapes HTML in every field`: customerName `<script>alert(1)</script>` and memo `a & "b"` → the html contains `&lt;script&gt;` and `&amp;` and `&quot;`, and never `<script>`.
  - `shows - for a missing memo and links to the admin`: the html contains `https://jayeon-platform.vercel.app/admin/visits`.
  - `sends the documented request`: a fake fetch captures the URL, method, headers (`Authorization: Bearer k`, `Idempotency-Key: booking-notification-7`) and the JSON body `{ from, to: ["ops@example.com"], subject, html }`, then returns 200 `{ id: "abc" }`. Expect `{ ok: true, id: "abc" }`.
  - `classifies failures`: a table of status → retry: 409 true, 429 true, 500 true, 503 true, 400 false, 401 false, 403 false, 422 false, 404 false. The error text starts with the status, e.g. `"503 ..."`. For a 4xx JSON body `{ name: "validation_error" }`, use the name.
  - `retries on network errors and timeouts`: a fetch that rejects gives `{ ok: false, retry: true, error: "NETWORK" }`. A fetch that never resolves with `timeoutMs: 20` gives `error: "TIMEOUT"`.
- [ ] **Step 2: Run** `npx vitest run tests/mail.test.ts`. Expect FAIL (module not found).
- [ ] **Step 3: Implement** `src/notify/mail.ts`. Use `AbortSignal.timeout(timeoutMs)` and tell a timeout apart from other rejections.
- [ ] **Step 4: Run** `npx vitest run tests/mail.test.ts`. Expect PASS.
- [ ] **Step 5: Commit** with the message `feat: Add booking email content and a Resend sender`.

### Task 3: Outbox processor and notifier loop

**Files:**
- Create: `src/notify/outbox.ts`
- Test: `tests/outbox.test.ts`

**Interfaces:**
- Consumes: `Sender` and `NotificationBooking` from Task 2, and the table from Task 1.
- Produces:
  - `processOutbox(db: Db, send: Sender, opts: { now: Date; dailyCap: number; batch?: number }): Promise<{ sent: number; retried: number; failed: number; skipped: number }>`
  - `RETRY_DELAYS_MS = [60_000, 300_000, 1_800_000, 7_200_000]`, `MAX_ATTEMPTS = 5`
  - `createNotifier(opts: { db: Db; send: Sender; now?: () => Date; dailyCap: number; intervalMs?: number; log?: (err: unknown) => void }): { kick(): void; start(): void; stop(): Promise<void> }`
    - `kick()` never throws and never returns a promise to the caller.
    - Runs are single-flight: a kick during a run schedules one more run after it.
    - `stop()` clears the interval and waits for the current run.

Processing order per claimed row, decided in code after the claim:
1. Attempts were already 5 before this claim → `failed`, `MAX_ATTEMPTS`.
2. The booking is cancelled → `skipped`, `BOOKING_CANCELLED`.
3. `created_at` is older than 24 h → `skipped`, `STALE`.
4. Today's (KST) `sent` plus `sending` count is at or over the cap → `skipped`, `DAILY_CAP`.
5. Otherwise, send.
   - On ok → `sent`, `provider_id`, `sent_at = now`.
   - On retry with attempts < 5 → `pending`, `next_attempt_at = now + RETRY_DELAYS_MS[attempts-1]`.
   - On retry with attempts = 5, or on a non-retryable failure → `failed`.
   - In every case, clear `locked_until` and store `last_error`.

The claim is one statement. It selects due public rows, `order by id limit batch for update skip locked`, and updates them to `sending`, `attempts + 1`, `locked_until = now + 2 min`. Rule 1 checks attempts before the claim, so either keep the claim from incrementing past 5 or check `attempts > 5` after the increment. Pick one approach and test it.

- [ ] **Step 1: Write the failing tests.** Use the `useTestApp` db, a public booking made through `POST /bookings`, and a scripted fake sender that records its calls.
  - `sends a due notification once`: one process run gives `sent`, `provider_id` and `sent_at`. A second run makes no new call.
  - `schedules retries 1m, 5m, 30m, 2h, then fails on the 5th attempt`: the sender always returns retry. Step `now` forward. Check `next_attempt_at` after each run and that a run before it is due does nothing. After the 5th attempt the row is `failed` with the last error.
  - `fails at once on a non-retryable error`: one call, `failed`, attempts 1.
  - `re-claims an expired lock but not a live one`: set a row to `sending` with `locked_until` in the future, and the run skips it. After it expires, the run sends it.
  - `fails a row whose 5th attempt lock expired`: attempts 5, `sending`, lock expired → `failed`, `MAX_ATTEMPTS`, and no send.
  - `skips cancelled and stale bookings`: cancel after creation → `skipped` with `BOOKING_CANCELLED` and no send. `created_at` 25 h ago → `STALE`.
  - `enforces the daily cap by KST date`: with cap 2, three due rows give 2 sent and 1 `skipped` with `DAILY_CAP`. Also check that sends dated at 23:59 KST the day before do not count today, by inserting `sent` rows with `sent_at` = 14:59Z of the previous UTC day.
  - `never touches seed notifications`: insert a `pending` notification for a seed booking. It stays `pending` and gets no call.
  - `sends once when two runs overlap`: the sender awaits a gate. Start `processOutbox` twice concurrently, release the gate, and expect exactly 1 call.
  - Notifier: `kick during a run triggers exactly one rerun`, `stop waits for the running batch`, `kick swallows errors and logs them`.
- [ ] **Step 2: Run** `npx vitest run tests/outbox.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement** `src/notify/outbox.ts`.
- [ ] **Step 4: Run** `npm test`. Expect PASS. If the overlap test is flaky on PGlite, the claim is wrong. Fix it there; do not retry the test.
- [ ] **Step 5: Commit** with the message `feat: Process the notification outbox with retries, locks and a daily cap`.

### Task 4: Wiring, configuration and deploy files

**Files:**
- Modify: `src/config.ts`, `src/app.ts`, `src/routes/public.ts`, `src/server.ts`, `render.yaml`, `.env.example`
- Test: `tests/notifications.test.ts` (describe "wiring"), plus a config test where config is already tested (otherwise in this file)

**Interfaces:**
- Consumes: `createNotifier` and `resendSender`.
- Produces:
  - Config fields `notify: { apiKey: string; to: string; from: string; dailyCap: number } | null`.
    - Values are trimmed, and a blank value counts as unset.
    - It is null when the key or `to` is missing.
    - `dailyCap` must be a positive integer; otherwise use 50.
  - `AppOptions.notifier?: { kick(): void }` and `AppOptions.notify?: { enabled: boolean; dailyCap: number }`, the latter for Task 5's summary.
  - `publicRoutes` calls `notifier?.kick()` after sending the 201 for a newly created booking, and not on replay.

- [ ] **Step 1: Write the failing tests:**
  - `kicks the notifier after a new booking, not on replay`: a spy notifier. One booking gives 1 kick. The same key again still gives 1.
  - `answers 201 even when sending hangs`: create the app with a real `createNotifier` whose sender never resolves. `POST /bookings` returns 201 within the test's default timeout. Stop the notifier in `afterEach`. Its wait must not hang the test, so give `stop()` a bounded wait or abort the sender via the gate.
  - Config: blank `RESEND_API_KEY` gives `notify: null`. `NOTIFY_DAILY_CAP=abc` gives 50. `NOTIFY_FROM` unset gives the default sender.
- [ ] **Step 2: Run** the tests. Expect FAIL.
- [ ] **Step 3: Implement.**
  - In `server.ts`: when `config.notify` is set, create `resendSender` and `createNotifier`, call `start()`, pass it into `createApp`, and call `stop()` on SIGINT/SIGTERM before `db.close()`.
  - Log one line at startup: `notifications: on` or `notifications: off (RESEND_API_KEY / NOTIFY_TO not set)`.
  - Add `RESEND_API_KEY` and `NOTIFY_TO` to `render.yaml` as `sync: false`, and `NOTIFY_DAILY_CAP` with value `"50"`.
  - Document all four variables in `.env.example`.
- [ ] **Step 4: Run** `npm test && npm run typecheck && npm run build`. Expect PASS.
- [ ] **Step 5: Commit** with the message `feat: Start the notifier when Resend is configured and kick it after each booking`.

### Task 5: Admin API — status per booking and daily summary

**Files:**
- Modify: `src/routes/admin.ts`, `src/bookings.ts`, `src/app.ts` (pass `notify` through)
- Test: `tests/notificationsAdmin.test.ts`

**Interfaces:**
- Produces:
  - Each `GET /admin/bookings` item gains `notification: { status; attempts: number; lastError: string | null; sentAt: string | null } | null`, through a left join.
  - `GET /admin/notifications/summary` → `{ enabled: boolean; dailyCap: number; today: { sent: number; pending: number; failed: number; skipped: number }; remainingToday: number }`.
    - Counts cover public notifications only, for the KST date.
    - `sent` is counted by `sent_at`. `pending` includes `sending`. `failed` and `skipped` are counted by `created_at`.
    - `remainingToday = max(0, dailyCap − sent today − sending now)`.
    - Allowed for every role, including demo.
    - When the app has no `notify` option: `enabled: false, dailyCap: 50`.

- [ ] **Step 1: Write the failing tests:**
  - `includes notification status in the admin list`, for a public booking (`pending`, attempts 0). A pre-existing booking without a row gives `notification: null`.
  - `summary counts today's public notifications in KST`: seed rows across statuses, plus a `sent` row from yesterday (KST) and a seed-booking notification. Neither of the last two counts. Check `remainingToday`.
  - `summary is available to the demo role and contains no PII`: with a Supabase demo token (existing helpers in `tests/supabaseAuth.test.ts` / `roles.test.ts`) → 200. The JSON keys are exactly `enabled, dailyCap, today, remainingToday`.
  - `demo list still shows only seed bookings, with their notification`.
  - `summary reports enabled: false without notify config`.
- [ ] **Step 2: Run** the tests. Expect FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** `npm test`. Expect PASS.
- [ ] **Step 5: Commit** with the message `feat: Expose notification status and a daily summary to admins`.

### Task 6: Demo seed notifications and API docs

**Files:**
- Modify: `src/demo.ts`, `README.md`
- Test: `tests/demo.test.ts`

**Interfaces:**
- Produces:
  - `resetDemo` also inserts one notification per seed booking.
  - The return value gains `seedNotifications: number`.
  - Example states by `SEED_BOOKINGS` order:
    - 김민수: `sent`, attempts 1, `sent_at` = the reset time.
    - 이서연: `sent`, attempts 1.
    - 박준호: `pending`, attempts 2, `last_error = '503 Service Unavailable'`, `next_attempt_at` = reset time + 30 min.
    - 최지은: `failed`, attempts 1, `last_error = '422 validation_error'`.
    - 정우진 (cancelled): `sent`, attempts 1.

- [ ] **Step 1: Write the failing test** `reset recreates seed notifications with example states`: run `resetDemo`, then assert the five rows by customer name, and `seedNotifications: 5`. Also check that `processOutbox` with a recording sender afterwards makes 0 calls.
- [ ] **Step 2: Run** `npx vitest run tests/demo.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement.** Add a fourth statement after the seed bookings insert. Keep the three-statement comment accurate.
- [ ] **Step 4: Update `README.md`:**
  - Add a "새 예약 알림" section describing the outbox, the retries, the cap and the env vars.
  - Add the `notification` field and the summary endpoint to the API section.
  - Run `npm test`. Expect PASS.
- [ ] **Step 5: Commit** with the message `feat: Seed example notification states in the demo reset; document notifications`.

### Task 7: jayeon — client types and components

Work in `jayeon-platform` on branch `feat/booking-notifications`, created from `main`.

**Files:**
- Modify: `lib/admin/visits.ts`
- Create: `lib/admin/notifications.ts`, `components/admin/NotificationBadge.tsx`, `components/admin/NotificationSummary.tsx`
- Test: `tests/unit/adminNotifications.test.ts` (follow the naming and location of the existing `adminVisits` unit test)

**Interfaces:**
- Consumes: the API shapes from Task 5.
- Produces:
  - Type `AdminNotification = { status: "pending" | "sending" | "sent" | "failed" | "skipped"; attempts: number; lastError: string | null; sentAt: string | null }`.
  - `AdminBooking.notification: AdminNotification | null`.
  - Type `NotificationSummary` matching the API.
  - Client method `notificationSummary(): Promise<NotificationSummary>`.
  - `notificationLabel(n: AdminNotification | null): { text: string; detail: string | null }`:
    - `sent` → `발송됨`.
    - `pending` or `sending` with attempts 0 → `대기`.
    - `pending` or `sending` with attempts ≥ 1 → `재시도 n회` (n = attempts), detail = lastError.
    - `failed` → `실패`, detail = lastError.
    - `skipped` with `DAILY_CAP` → `건너뜀(하루 상한)`. Other skip reasons → `건너뜀`, detail = the code.
    - null → `—`.
  - `summaryText(s: NotificationSummary): string`: the verbatim summary line, or `알림 꺼짐(설정 없음)` when disabled.

- [ ] **Step 1: Write the failing unit tests** for `notificationLabel` (every branch) and `summaryText` (enabled: `오늘 알림: 발송 3 · 대기 1 · 실패 0 · 건너뜀 2 · 남은 한도 47/50`; disabled).
- [ ] **Step 2: Run** `npx vitest run tests/unit/adminNotifications.test.ts`. Expect FAIL.
- [ ] **Step 3: Implement** the helpers and the two presentational components:
  - The badge shows the text, plus the detail in small text beneath it.
  - The summary is a `<p className="admin-note">` with `role="status"`.
  - Reuse the existing badge styling from `StatusBadge` or the admin stylesheet.
- [ ] **Step 4: Run** `npm run test:unit`, or the repo's unit-test script, and typecheck. Expect PASS.
- [ ] **Step 5: Commit** with the message `feat(admin): Add notification status and summary helpers`.

### Task 8: jayeon — page integration, fake API and E2E

**Files:**
- Modify: `components/admin/VisitBookingTable.tsx`, `app/admin/(panel)/visits/page.tsx`, `tests/e2e/fake-visit-api.mjs`, `tests/e2e/admin-visits.spec.ts`, `README.md`

**Interfaces:**
- Consumes: Task 7.

- [ ] **Step 1: Extend the fake API and write the failing E2E tests:**
  - Fake API:
    - Give the seed bookings `notification` values that mirror Task 6's states.
    - Add `GET /admin/notifications/summary`, returning `{ enabled: true, dailyCap: 50, today: { sent: 3, pending: 1, failed: 1, skipped: 0 }, remainingToday: 47 }`.
    - Add a control flag `failSummaryStatus`.
  - Tests:
    - `shows notification status per booking`: 김민수's row contains `발송됨`. 박준호's row contains `재시도 2회` and `503 Service Unavailable`.
    - `shows today's notification summary`: `오늘 알림: 발송 3 · 대기 1 · 실패 1 · 건너뜀 0 · 남은 한도 47/50`.
    - `keeps the list when the summary fails`: with `failSummaryStatus: 503`, the rows are still visible and the summary text is absent.
    - The demo note includes `알림 상태는 예시입니다`.
- [ ] **Step 2: Run** `npx playwright test tests/e2e/admin-visits.spec.ts`. Expect FAIL.
- [ ] **Step 3: Implement:**
  - Add the `알림` column, placed after `상태`.
  - Render the summary inside its own Suspense/try block, so a failure hides only the summary.
  - For the demo role, append ` · 알림 상태는 예시입니다` to the existing demo note, or render it as a second sentence.
  - Update the README's 관리자 예약 관리 section with one paragraph on notifications.
- [ ] **Step 4: Run** the full checks the repo's CI runs: lint/typecheck, unit tests, and `npx playwright test`. Expect PASS.
- [ ] **Step 5: Commit** with the message `feat(admin): Show booking notification status and today's summary`.
