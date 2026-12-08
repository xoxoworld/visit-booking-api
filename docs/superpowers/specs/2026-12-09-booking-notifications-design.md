# 새 방문 예약 이메일 알림 — 설계

날짜: 2026-12-09 · 저장소: visit-booking-api(주), jayeon-platform(관리자 화면)

## 왜 만드나

visit-booking-api는 jayeon-platform의 방문 예약 화면이 실제로 쓰는 API다. 지금은 새 예약이 들어와도 직원이 관리자 화면을 열어 봐야만 안다. 실제 운영하는 서비스라면 꼭 있어야 할 "새 예약 알림"을 넣어, 포트폴리오에서 **외부 서비스(메일)가 느리거나 실패해도 예약은 안전하고, 알림은 결국 한 번만 나간다**는 것을 보여 준다.

## 목표

- 공개 예약(`source = 'public'`)이 새로 생기면 직원(운영자 본인 메일 주소 하나)에게 이메일을 보낸다.
- 예약 저장과 "보낼 알림" 기록을 같은 SQL 문장에서 함께 저장한다(Outbox). 예약이 저장됐는데 알림 기록이 없는 상태는 생기지 않는다.
- 메일 발송이 실패하면 간격을 늘려 다시 시도하고, 같은 예약에 메일이 두 번 가지 않게 한다.
- 메일 서버가 느리거나 죽어 있어도 예약 응답은 느려지지 않는다.
- 채용 담당자(공개 데모 계정)가 메일함 없이도 알림 시스템이 동작하는 것을 관리자 화면에서 볼 수 있다.

## 하지 않는 것

- 방문자에게 보내는 확인 메일. 공개 데모에서는 아무나 남의 주소를 넣을 수 있어 악용될 수 있고, 도메인 인증 없이는 본인 주소로만 보낼 수 있다.
- 예약 취소 · 시간 변경 알림, 카카오톡 · SMS 등 다른 채널.
- 메일 템플릿 엔진, 수신자 여러 명, 수신 거부 관리.
- 별도 워커 서버, 메시지 큐.

## 실패로 보는 것 (기술적으로 동작해도)

- 예약 요청이 메일 발송 때문에 느려지거나 실패한다.
- 같은 예약 알림 메일이 두 번 온다.
- 데모 계정이 화면이나 API에서 실제 방문자의 이름 · 연락처 · 주소를 보게 된다.
- 공개 데모에 예약을 쏟아부으면 운영자 메일함에 하루 상한을 넘는 메일이 온다.
- 시드(데모) 예약 때문에 실제 메일이 나간다.

## 정해진 것

| 항목 | 결정 |
| --- | --- |
| 받는 사람 | 운영자 메일 한 곳(`NOTIFY_TO`) |
| 공개 데모 | 실제 메일 발송 (사용자 결정 "A") + 하루 상한 |
| 발송 방식 | API 서버 안에서 발송: 예약 직후 즉시 시도 + 서버가 깨어 있는 동안 1분마다 미발송분 처리 (사용자 결정 "1번") |
| 발송 서비스 | Resend REST API를 `fetch`로 호출 (SDK 없음) |
| 데모 노출 | 관리자 화면의 알림 발송 현황(개인정보 없는 숫자) + 시드 예약의 알림 상태 예시 |

### 검토한 방식

1. **API 서버 안에서 발송 (선택)**: 몇 초 안에 도착, 추가 인프라 없음, 재시도 · 중복 방지가 API 코드와 테스트 안에 있다. 무료 Render가 잠들면 재시도도 멈추지만 낮에는 keep-alive가 깨워 두고, 밤에는 예약 요청이 서버를 깨운다.
2. GitHub Actions 주기 발송: 서버가 잠들어도 동작하지만 10분 이상 늦고 cron이 밀리며, 메일 키를 GitHub에도 둬야 한다.
3. 요청 안에서 바로 발송(Outbox 없음): 메일이 느리면 예약도 느려지고 실패하면 알림이 사라진다. 이 기능의 목적과 반대라 제외.

## 설계

### A. 데이터 (API, `migrations/003_notifications.sql`)

`notifications` 테이블, 예약 하나당 알림 하나:

| 열 | 뜻 |
| --- | --- |
| `id` | PK |
| `booking_id` | `bookings(id)` 참조, **unique**, `on delete cascade` (데모 초기화로 예약이 지워지면 함께 지워짐) |
| `status` | `pending` · `sending` · `sent` · `failed` · `skipped` |
| `attempts` | 지금까지 시도 횟수 |
| `next_attempt_at` | 다음 시도 가능 시각 |
| `locked_until` | `sending` 상태의 점유 만료 시각 (서버가 발송 중 죽으면 이 시각 뒤에 다시 집어 감) |
| `last_error` | 마지막 실패 이유 (짧은 코드 + 메시지, 개인정보 없음) |
| `provider_id` | Resend가 돌려준 메일 id |
| `sent_at`, `created_at` | |

- **Outbox**: 공개 예약 insert를 CTE로 바꿔, 같은 문장에서 `notifications`에 `pending` 행을 넣는다. 멱등성 키 재요청(replay)은 insert가 없으므로 알림도 새로 생기지 않는다.
- 관리자 예약 목록 조회는 `notifications`를 left join 한다.
- 마이그레이션 전에 있던 예약에는 알림 행을 만들지 않는다(backfill 없음). 화면에는 `—`로 보인다.

### B. 발송기 (API, `src/notify/`)

- **깨어 있게 하는 장치**: 이미 있다. API 저장소의 `.github/workflows/demo.yml`이 08:00~21:50(KST) 10분마다 `/health`를 불러 서버를 깨워 둔다. 새로 만들 것은 없다.
- **즉시 시도**: 예약 응답을 보낸 뒤 발송기를 깨운다(`kick()`). 응답을 기다리게 하지 않고, 오류는 로그만 남긴다.
- **주기 처리**: 서버가 떠 있는 동안 60초마다 한 번 돈다. 종료 신호(SIGTERM)에 멈춘다.
- **집어 오기(claim)**: 한 번에 최대 5건. 대상은 `booking.source = 'public'`이면서 (`pending`이고 `next_attempt_at <= now`) 또는 (`sending`이고 `locked_until < now`).
- **보내기 전에 거르는 것** (집은 뒤, 발송 전에 판단해 바로 끝 상태로 바꾼다. 모두 *빌더 판단으로 정함*):
  - 그사이 예약이 취소됐으면 → `skipped`(`last_error = 'BOOKING_CANCELLED'`). 취소된 예약에 "새 예약" 메일은 혼란만 준다.
  - 알림이 만들어진 지 24시간이 넘었으면 → `skipped`(`STALE`). 키 없이 쌓여 있던 알림이 나중에 키를 넣었을 때 한꺼번에 나가지 않게 하고, Resend 멱등성 키의 24시간 범위 안에서만 보낸다.
  - 이미 5번 시도한 알림이 `sending`에서 점유만 만료됐으면(5번째 시도 중 서버가 죽음) → `failed`(`MAX_ATTEMPTS`). 시도는 최대 5번이다. 집을 때 한 문장으로 `status = 'sending'`, `attempts + 1`, `locked_until = now + 2분`을 쓴다. 여러 실행이 겹쳐도 같은 행을 두 번 집지 않아야 한다(Postgres에서는 `for update skip locked`; PGlite에서도 테스트가 통과해야 한다).
- **하루 상한**: `NOTIFY_DAILY_CAP`(기본 50). 오늘(KST 날짜) `sent` + `sending`인 공개 알림 수가 상한 이상이면, 집은 알림을 보내지 않고 `skipped`(`last_error = 'DAILY_CAP'`)로 바꾼다. 다음 날로 미루지 않는다 — 미루면 상한을 넘긴 메일이 다음 날 한꺼번에 온다. 상한에 걸린 예약은 관리자 화면의 "건너뜀(하루 상한)" 배지와 현황 숫자로 알 수 있고, 별도 경보는 만들지 않는다. 상한은 한 묶음(최대 5건) 단위로 확인하므로 동시에 처리될 때 몇 건 넘을 수 있다 — 서버가 한 대라 허용한다(*빌더 판단*). "오늘"은 KST 날짜이고, `sent`는 `sent_at`, `sending`은 집은 시각 기준으로 센다.
- **발송**: `POST https://api.resend.com/emails`, 헤더 `Authorization: Bearer <RESEND_API_KEY>`, `Idempotency-Key: booking-notification-<booking_id>`. Resend는 이 키를 24시간 기억하고, 같은 키의 재시도에 첫 성공 응답을 돌려준다. 재시도 일정 전체(약 2시간 36분)가 24시간 안이므로 "보냈는데 응답만 못 받은" 경우에도 메일은 한 번만 나간다.
- **결과 처리**:
  - 2xx → `sent`, `provider_id`, `sent_at`.
  - 429 · 5xx · 네트워크 오류 · 타임아웃(10초) · 409(같은 키 요청이 아직 처리 중) → 재시도. 1 · 2 · 3 · 4번째 실패 뒤 각각 1분 · 5분 · 30분 · 2시간 후 다시 시도하고, 5번째 시도도 실패하면 `failed`.
  - 400 · 401 · 403 · 422 → 고칠 때까지 다시 해도 실패하므로 바로 `failed`.
  - `last_error`에는 상태 코드와 Resend 오류 이름 정도만 남긴다.
- **설정이 없을 때**: `RESEND_API_KEY` 또는 `NOTIFY_TO`가 없으면 발송기를 켜지 않는다. 알림 행은 그대로 `pending`으로 쌓이고, 현황 API가 `enabled: false`를 알려 준다. 로컬 개발 · 테스트 · CI는 이 상태이거나 가짜 발송기를 주입한다.
- **메일 내용** (한국어, HTML은 반드시 이스케이프):
  - 제목: `[자연건축] 새 방문 예약 #<id> — 12/11(금) 13:00` (KST)
  - 본문: 방문 일시(KST), 성함, 연락처, 현장 주소, 메모, 관리자 화면 링크(`https://jayeon-platform.vercel.app/admin/visits`)
  - 보내는 사람: `NOTIFY_FROM`, 기본값 `자연건축 예약 <onboarding@resend.dev>` (도메인 없이 쓰는 Resend 시험 주소. 이 주소로는 Resend 가입 계정 본인 주소에만 보낼 수 있다)

### C. 관리자 API (API)

- `GET /admin/bookings`의 각 항목에 `notification` 추가: `{ status, attempts, lastError, sentAt } | null`. 역할별 노출 범위는 지금과 같다(데모는 시드만).
- 새 `GET /admin/notifications/summary` (모든 관리자 역할, 데모 포함 — 개인정보 없음):
  `{ enabled, dailyCap, today: { sent, pending, failed, skipped }, remainingToday }`. `remainingToday = max(0, dailyCap − 오늘 sent − 지금 sending)`. 공개 알림만 세고, "오늘"은 KST 날짜(`created_at` 기준, `sent`는 `sent_at` 기준).

### D. 데모 데이터 (API, `src/demo.ts`)

- 매일 초기화 때 시드 예약마다 알림 행도 다시 만든다. 상태 예시: 발송됨 2건, 재시도 대기(2회 실패, `last_error` 예: `503 Service Unavailable`) 1건, 실패(`422 validation_error`) 1건, 취소된 예약은 발송됨.
- 발송기는 `source = 'public'`만 집으므로 시드 알림은 절대 실제로 나가지 않는다.
- jayeon 화면은 데모 계정에 "알림 상태는 예시입니다" 안내를 보여 준다.

### E. 관리자 화면 (jayeon-platform)

- `/admin/visits` 예약 목록에 **알림** 열: `발송됨` · `대기` · `재시도 n회` · `실패` · `건너뜀(하루 상한)` · `—`(알림 없음). 실패 · 재시도에는 `last_error`를 작게 표시.
- 같은 화면 위쪽에 **오늘 알림 현황** 한 줄: `발송 n · 대기 n · 실패 n · 건너뜀 n · 남은 한도 n/50`. `enabled: false`면 "알림 꺼짐(설정 없음)".
- 현황 API가 실패해도 예약 목록은 그대로 보여 준다(현황만 숨김).
- 기존 패턴을 따른다: 서버 전용 API 클라이언트(`lib/admin/visits.ts`), Server Component, 한국 시간 표시.

### F. 설정 · 배포

- API(Render) 환경 변수: `RESEND_API_KEY`(sync:false), `NOTIFY_TO`(sync:false), `NOTIFY_FROM`(선택), `NOTIFY_DAILY_CAP`(선택, 기본 50). `render.yaml` · `.env.example` · README에 적는다.
- 운영자가 할 일: Resend 가입(받을 메일 주소로) → API 키 발급 → Render에 두 값 등록. 키는 채팅에 붙여 넣지 않는다.

### G. 테스트

- 가짜 발송기(Resend 대신 응답을 마음대로 정하는 함수)를 주입해, 실제 네트워크 없이 PGlite와 PostgreSQL 17 양쪽에서 돈다(기존 CI 구조).
- 반드시 확인할 것:
  - 공개 예약 → 알림 1건 생성, 멱등성 replay → 추가 생성 없음, 시드 · 관리자 경로 → 생성 없음.
  - 성공 → `sent`, 같은 알림을 다시 처리해도 두 번 보내지 않음.
  - 429/5xx/타임아웃 → 재시도 일정대로 `next_attempt_at`, 5번째 실패 → `failed`; 4xx(400/401/403/422) → 바로 `failed`.
  - `sending` 상태에서 점유가 만료되면 다시 집음, 만료 전에는 안 집음.
  - 동시에 두 번 처리해도 한 알림은 한 번만 발송됨.
  - 하루 상한 도달 → `skipped`, 다음 날로 넘어가지 않음.
  - 발송 전 예약 취소 → `skipped`(BOOKING_CANCELLED), 24시간 지난 알림 → `skipped`(STALE), 5번 시도 후 점유 만료 → `failed`(MAX_ATTEMPTS).
  - 설정 없음 → 발송 안 함, summary `enabled: false`.
  - 메일 본문 HTML 이스케이프(이름에 `<script>`).
  - 데모 역할: 목록에 시드 알림만, summary 숫자는 보이지만 개인정보 없음.
  - 예약 응답이 발송기를 기다리지 않음(가짜 발송기가 멈춰 있어도 201이 바로 옴).
- jayeon: 알림 열 · 현황 줄 단위 테스트와 E2E(가짜 API에 알림 필드 추가).

## 빌더에게 맡기는 것

- 파일 · 모듈 구조, 발송기 클래스/함수 형태, 시계(now) 주입 방식.
- SQL 세부(claim 문장의 정확한 모양), 인덱스(`status, next_attempt_at` 등 필요한 만큼).
- 메일 HTML의 모양(간단한 표 정도면 충분).
- jayeon 배지 색 · 문구 세부(위 문구를 기준으로).
