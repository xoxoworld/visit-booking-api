# visit-booking-api

> 건설사 **현장 방문 견적 예약 API** — Express 5 · TypeScript · PostgreSQL

[![CI](https://github.com/xoxoworld/visit-booking-api/actions/workflows/ci.yml/badge.svg)](https://github.com/xoxoworld/visit-booking-api/actions/workflows/ci.yml)

고객은 비어 있는 방문 시간을 골라 예약하고, 관리자는 예약 가능한 시간을 열고 예약 목록을 관리합니다.

[jayeon-platform](https://github.com/xoxoworld/jayeon-platform)에서는 Supabase가 인증 · 권한 · API를 대신 처리해 줬습니다. 이 저장소는 그 부분을 **프레임워크 없이 직접** 구현해 보려고 만든 작은 백엔드입니다. 그래서 기능 수는 적게 두고, 예약 서비스에서 실제로 문제가 되는 상황을 막는 데 집중했습니다.

## 막으려는 문제와 방법

| 상황 | 방법 | 코드 · 테스트 |
| --- | --- | --- |
| **두 사람이 같은 시간을 동시에 예약** | 애플리케이션에서 "비어 있나?"를 먼저 조회하면, 조회와 저장 사이에 다른 요청이 끼어듭니다. 그래서 DB에 **부분 유니크 인덱스**(`slot_id` 당 `confirmed` 예약 1건)를 두고, 위반(`23505`)을 409로 바꿉니다. | [`001_init.sql`](migrations/001_init.sql) · "lets exactly one of many simultaneous requests win the slot" |
| **네트워크가 끊겨 같은 예약 요청을 다시 보냄** | `Idempotency-Key` 헤더가 같으면 새로 만들지 않고 처음 응답을 그대로 돌려줍니다(`Idempotent-Replayed: true`). 같은 키로 **다른 내용**을 보내면 422로 거절합니다(요청 본문의 SHA-256 비교). | [`routes/public.ts`](src/routes/public.ts) |
| **취소된 시간이 계속 막힘** | 유니크 인덱스가 `status = 'confirmed'`인 행에만 걸려 있어서, 취소하면 같은 시간을 다시 예약할 수 있습니다. 취소는 여러 번 호출해도 결과가 같습니다. | [`routes/admin.ts`](src/routes/admin.ts) |
| **관리자 로그인으로 이메일 존재 여부를 알아냄** | 없는 이메일과 틀린 비밀번호에 같은 응답을 주고, 없는 이메일일 때도 bcrypt 비교를 한 번 해서 응답 시간 차이를 줄였습니다. | [`auth.ts`](src/auth.ts) |
| **예약 요청 남용 · 관리자 비밀번호 대입** | 예약과 관리자 로그인에 각각 IP별 고정 윈도 요청 제한(기본 1분 10회, 429 + `Retry-After`). 메모리 저장이라 인스턴스가 여러 대면 Redis 같은 공용 저장소가 필요합니다. | [`rateLimit.ts`](src/rateLimit.ts) |
| **에러 응답으로 내부 정보 노출** | 모든 에러를 `{ error: { code, message, details? } }` 한 형식으로 내보내고, 예상하지 못한 에러는 로그에만 남기고 클라이언트에는 일반 메시지만 줍니다. | [`errors.ts`](src/errors.ts) |
| **다른 사이트가 브라우저로 예약 API를 호출** | `CORS_ORIGINS`에 적은 사이트에만 CORS 헤더를 줍니다(와일드카드 금지, 형식이 틀리면 서버가 시작하지 않음). `Authorization`은 허용 헤더에서 빼서, 관리자 API는 브라우저에서 다른 사이트를 거쳐 호출할 수 없습니다. | [`cors.ts`](src/cors.ts) |
| **관리자 목록이 데이터가 많아지면 느려짐** | `OFFSET` 대신 마지막 `id`를 커서로 쓰는 **키셋 페이지네이션**과 `(status, id desc)` 인덱스. | [`routes/admin.ts`](src/routes/admin.ts) |

## API

| 메서드 | 경로 | 설명 | 인증 |
| --- | --- | --- | --- |
| `GET` | `/slots?from&to` | 예약 가능 여부를 포함한 앞으로의 방문 시간 (기본 14일, 최대 62일) | – |
| `POST` | `/bookings` | 예약. `Idempotency-Key` 헤더 권장 | – |
| `POST` | `/admin/login` | 관리자 토큰 발급 (JWT HS256, 8시간) | – |
| `GET` | `/admin/slots?from&to` | 방문 시간 목록과 예약 여부 (기본 14일, 최대 62일) | Bearer |
| `POST` | `/admin/slots` | 방문 시간 일괄 등록 (이미 있는 시작 시각은 건너뜀, 지난 시간은 422) | Bearer |
| `DELETE` | `/admin/slots/:id` | 방문 시간 삭제 (예약 기록이 있으면 409) | Bearer |
| `GET` | `/admin/bookings?status&limit&cursor` | 예약 목록, 최신순. 각 항목에 알림 상태 `notification: { status, attempts, lastError, sentAt } | null` 포함 | Bearer |
| `GET` | `/admin/notifications/summary` | 알림 켜짐 여부, 하루 한도, 오늘(KST) 보냄 · 실패 · 건너뜀 건수, 지금 대기 중인 건수(어제 만들어져 아직 재시도 중인 알림 포함), 남은 한도 (고객 예약만 셈, `demo` 역할도 조회 가능) | Bearer |
| `POST` | `/admin/bookings/:id/cancel` | 예약 취소 | Bearer |
| `GET` | `/health` | 프로세스 상태 확인 | – |
| `GET` | `/health/ready` | DB까지 응답하는지 확인 (`select 1`). 실패하면 503 `{ ok: false, db: "down" }` | – |

<details>
<summary>요청 · 응답 예시</summary>

```http
POST /bookings
Content-Type: application/json
Idempotency-Key: 7f9c2a40-...

{ "slotId": 12, "customerName": "홍길동", "phone": "010-1234-5678", "address": "경기도 화성시 ...", "memo": "창고 지붕 누수" }
```

```json
201 Created
{ "id": 1, "slotId": 12, "customerName": "홍길동", "phone": "010-1234-5678", "address": "경기도 화성시 ...",
  "memo": "창고 지붕 누수", "status": "confirmed", "createdAt": "2026-12-07T01:00:00.000Z", "cancelledAt": null }
```

```json
409 Conflict
{ "error": { "code": "SLOT_TAKEN", "message": "이미 예약된 시간입니다." } }
```

| 코드 | 상태 | 의미 |
| --- | --- | --- |
| `VALIDATION_FAILED` | 400 | 요청 값 오류. 필드별 사유가 있으면 `details`에 담음 |
| `INVALID_JSON` · `INVALID_CURSOR` | 400 | 본문 JSON · 커서 형식 오류 |
| `BAD_REQUEST` | 400 등 4xx | 주소 · 본문 인코딩처럼 그 밖의 잘못된 요청 |
| `UNAUTHORIZED` · `INVALID_CREDENTIALS` | 401 | 토큰 없음/만료 · 로그인 실패 |
| `FORBIDDEN` | 403 | 유효한 Supabase 토큰이지만 `app_role`이 없음 |
| `SLOT_NOT_FOUND` · `BOOKING_NOT_FOUND` · `NOT_FOUND` | 404 | 없는 시간 · 예약 · 경로 |
| `SLOT_TAKEN` · `SLOT_HAS_BOOKING` | 409 | 이미 예약된 시간 · 예약 기록이 있어 삭제할 수 없는 시간 |
| `PAYLOAD_TOO_LARGE` | 413 | 본문이 10 KB를 넘음 |
| `SLOT_IN_PAST` · `IDEMPOTENCY_KEY_REUSED` | 422 | 지난 시간 · 같은 키에 다른 요청 |
| `TOO_MANY_REQUESTS` · `DEMO_QUOTA` | 429 | 요청 제한 초과 · 데모 계정의 시간 추가 한도(20개) 초과 |

</details>

## 새 예약 알림

고객이 예약하면 관리자에게 메일 한 통을 보냅니다([Resend](https://resend.com)). 메일 발송이 실패해도 예약은 성공해야 하므로, 예약과 **같은 문장**에서 알림 행(`notifications`, 아웃박스)을 함께 저장하고 발송은 따로 처리합니다.

- **발송**: 예약 직후 바로 한 번 시도합니다. 주기적으로 DB를 훑지 않고, 한 번 처리할 때마다 다음 재시도 시각(또는 처리 중인 행의 잠금 만료 시각)을 조회해 그때 한 번만 깨어납니다. 기다리는 알림이 없으면 타이머도 없어서, 서버가 깨어 있어도 DB(Neon)는 쉬는 동안 잠들 수 있습니다. 서버가 시작할 때 한 번 처리해서 재시작 전에 남은 알림도 이어 보냅니다. 여러 인스턴스가 같은 행을 집지 않도록 `for update skip locked`로 잠급니다. 점유할 때마다 무작위 토큰(`claim_token`, uuid)을 남기고 결과는 그 토큰이 맞을 때만 기록해서, 잠금이 만료된 뒤 늦게 끝난 실행이 다른 실행의 결과를 덮어쓰지 못합니다.
- **재시도**: 429 · 5xx · 409 · 네트워크 오류 · 타임아웃이면 1분 · 5분 · 30분 · 2시간 간격으로 다시 보내고(최대 5번), 400 · 401 · 403 · 422 같은 요청 오류는 바로 `failed`로 남깁니다. 알림마다 같은 `Idempotency-Key`(`booking-notification-<예약 id>-<알림 생성 시각>`)를 보내서, 응답만 놓친 경우에도 메일이 두 번 가지 않습니다. 예약 id가 DB마다 겹칠 수 있어 생성 시각을 키에 넣었습니다. 5번을 다 쓰고 `failed`가 되면 마지막 오류를 `MAX_ATTEMPTS (…)` 형태로 함께 남깁니다.
- **하루 한도**: 기본 50통(KST 기준 하루). 한도를 넘으면 미루지 않고 `skipped`로 기록합니다. 예약 폭주가 메일 폭주로 이어지지 않게 하려는 것입니다.
- **건너뜀**: 보내기 전에 이미 취소된 예약, 24시간이 지난 오래된 알림은 `skipped`로 둡니다.
- **관리자 화면**: 예약 목록의 `notification`과 `/admin/notifications/summary`로 상태를 봅니다. 데모 초기화는 `sent` · `pending` · `failed` 예시 알림을 시드 예약에 붙여 둡니다(시드 예약은 실제로 보내지 않음).

| 환경변수 | 내용 |
| --- | --- |
| `RESEND_API_KEY` · `NOTIFY_TO` | 둘 다 있어야 켜집니다. 하나라도 비면 알림이 꺼지고 예약은 그대로 동작 |
| `NOTIFY_FROM` | 보내는 주소. 비우면 Resend 테스트 발신자를 씁니다 |
| `NOTIFY_DAILY_CAP` | 하루 최대 발송 수 (기본 50) |

Resend 테스트 발신자는 **계정 주인의 주소로만** 보낼 수 있습니다. 다른 주소로 보내려면 도메인 인증이 필요합니다. 고객에게 보내는 메일은 없습니다.

## 관리자 인증과 역할

관리자 API(`/admin/*`)는 **두 가지 토큰**을 받습니다.

| 토큰 | 서명 | 확인 방법 | 역할 |
| --- | --- | --- | --- |
| 자체 로그인 (`POST /admin/login`) | HS256, 8시간 | `JWT_SECRET`으로 검증 | 항상 `owner` |
| [jayeon-platform](https://github.com/xoxoworld/jayeon-platform) 관리자 화면의 Supabase 로그인 토큰 | ES256 | `SUPABASE_URL`의 공개키(JWKS)와 발급자 · `authenticated` 대상 확인 | 토큰의 `app_role` 클레임 (`owner` · `staff` · `demo`) |

`SUPABASE_URL`을 비워 두면 Supabase 토큰은 받지 않고(401), 알고리즘을 `HS256`/`ES256` 외로 바꾼 토큰도 거절합니다. 유효한 Supabase 토큰이어도 `app_role`이 없으면 403입니다.

| 역할 | 예약 목록 · 취소 | 방문 시간 추가 | 방문 시간 삭제 |
| --- | --- | --- | --- |
| `owner` · `staff` | 모든 예약 | 제한 없음 | 예약 기록이 없는 모든 시간 |
| `demo` | 시드 예약(`source = 'seed'`)만 | `source = 'demo'` 시간으로, 앞으로의 시간 최대 20개 | `source = 'demo'` 시간만 (그 밖의 시간은 404) |

## 데이터 모델

```mermaid
erDiagram
  slots ||--o{ bookings : "slot_id"
  slots {
    int id PK
    timestamptz starts_at UK
    timestamptz ends_at "check > starts_at"
    text source "admin | demo"
  }
  bookings {
    int id PK
    int slot_id FK
    text customer_name
    text phone
    text address
    text memo
    text status "confirmed | cancelled"
    text source "public | seed"
    text cancelled_by
    text idempotency_key UK
    text request_hash
    timestamptz created_at
    timestamptz cancelled_at
  }
  bookings ||--o| notifications : "booking_id"
  notifications {
    bigint id PK
    int booking_id FK,UK
    text status "pending | sending | sent | failed | skipped"
    int attempts
    timestamptz next_attempt_at
    text last_error
    timestamptz sent_at
  }
  admins {
    int id PK
    text email UK
    text password_hash "bcrypt"
  }
```

마이그레이션은 [`migrations/`](migrations)의 SQL 파일을 이름순으로 한 번씩, 트랜잭션 안에서 적용합니다(`schema_migrations`에 기록). ORM 없이 SQL을 직접 썼습니다.

## 기술 스택

| 영역 | 사용 |
| --- | --- |
| 서버 | Node.js 24, Express 5 (async 에러 자동 전달), TypeScript (strict) |
| DB | PostgreSQL (`pg`), 로컬 · 테스트는 [PGlite](https://pglite.dev) (WASM으로 프로세스 안에서 도는 실제 Postgres) |
| 검증 · 인증 | Zod 4, jose (JWT), bcryptjs |
| 테스트 | Vitest + Supertest — HTTP 요청부터 DB까지 실제로 거치는 테스트 139개 |
| CI | GitHub Actions — 같은 테스트를 PGlite와 **PostgreSQL 17 서버**에서 각각 실행 |

## 로컬 실행

Docker나 별도 DB 설치 없이 실행됩니다. `DATABASE_URL`이 비어 있으면 `./.data`에 PGlite 데이터베이스를 만듭니다.

```bash
npm install
cp .env.example .env            # JWT_SECRET에 32자 이상 임의 문자열 입력
ADMIN_PASSWORD='12자 이상 비밀번호' npm run create-admin -- admin@example.com
npm run seed-slots              # 앞으로 14일 평일 10 · 13 · 15시(KST) 방문 시간 생성
npm run dev                     # http://localhost:3000
```

| 명령 | 내용 |
| --- | --- |
| `npm test` | 전체 테스트 (PGlite). `TEST_DATABASE_URL`을 주면 실제 Postgres에서 실행 |
| `npm run typecheck` · `npm run build` | 타입 검사 · `dist/` 빌드 |

## 배포

[Render](https://render.com)(API 서버, 싱가포르) + [Neon](https://neon.tech)(PostgreSQL, 싱가포르). 설정은 [`render.yaml`](render.yaml)에 있습니다.

- Render 무료 Postgres는 30일 후 삭제되므로 DB는 Neon에 둡니다.
- 마이그레이션은 서버가 시작할 때 적용됩니다(`npm start`).
- 환경변수: `DATABASE_URL`(Neon 연결 문자열), `CORS_ORIGINS`(예약 화면이 있는 사이트), `JWT_SECRET`(Render가 생성), `SUPABASE_URL`(jayeon의 Supabase 프로젝트 URL, 관리자 화면 토큰 검증용. 없으면 자체 로그인만 사용), `RESEND_API_KEY` · `NOTIFY_TO` · `NOTIFY_FROM` · `NOTIFY_DAILY_CAP`(새 예약 알림, 위 "새 예약 알림" 참고. 키를 비우면 꺼짐), `TRUST_PROXY=3`(요청 제한이 실제 클라이언트 IP를 보도록. 아래 트러블슈팅 참고).
- 관리자 계정과 방문 시간은 로컬에서 `DATABASE_URL`을 Neon으로 두고 `create-admin` · `seed-slots`를 실행해 만듭니다.
- 무료 인스턴스는 15분 동안 요청이 없으면 잠들고, 다음 요청에서 깨어나는 데 1분 정도 걸립니다.

### 가동 확인 · 콜드 스타트 방지 (UptimeRobot)

예전에는 `demo.yml`이 10분마다 서버를 깨웠지만, GitHub 예약 실행이 크게 밀려 하루 1~2번만 돌았습니다. 그래서 외부 모니터링 서비스로 옮겼습니다.

| 모니터 | 주기 | 목적 |
| --- | --- | --- |
| API `GET /health` | 5분 | 서버만 깨워 둠(DB는 건드리지 않음). Render 무료 인스턴스가 15분 무요청으로 잠들지 않게 함 |
| API `GET /health/ready` | 1시간 | DB까지 응답하는지 확인. 실패하면 메일 알림 |
| jayeon-platform 메인 | 5분 | 예약 화면이 있는 사이트 확인 |

- **무료 한도 계산**: 서버를 24시간 깨워 두면 Render는 한 달 약 744시간으로 무료 750시간 안에 들어갑니다. 750시간은 같은 워크스페이스의 무료 서비스가 함께 쓰므로, 다른 무료 서비스(sitequote-api · sitequote-billing)까지 항상 깨워 두면 한도를 넘습니다. Neon은 쉬는 동안 잠들어야 무료 한도(월 100 CU-시간) 안에 들어가므로, `/health`는 DB를 조회하지 않고 알림 처리도 기다리는 알림이 있을 때만 DB를 봅니다(위 "새 예약 알림").
- 1시간마다 도는 `/health/ready`는 Neon을 하루 24번, 몇 분씩만 깨웁니다.

### 공개 데모 운영 ([`demo.yml`](.github/workflows/demo.yml))

[jayeon-platform](https://github.com/xoxoworld/jayeon-platform)의 방문 예약 화면은 누구나 예약할 수 있는 데모라, GitHub Actions로 관리합니다.

| 언제 | 무엇을 |
| --- | --- |
| 매일 04:00 KST | `npm run reset-demo` — 예약을 모두 지우고 지난 시간과 데모 계정이 추가한 시간(`source = 'demo'`)을 정리한 뒤, 오늘부터 14일치 방문 시간을 채우고 **시드 예약 5건**(1건은 취소 상태, 전화번호 `010-0000-0001`~`0005`)과 예시 알림 5건을 다시 만듦. 삭제(예약 · 시간, 한 문장) → 시간 채우기 → 시드 예약 삽입 → 시드 알림 삽입의 네 문장으로 나뉘어 있음. 같은 문장 안의 CTE는 한 스냅샷을 보므로, 삭제와 채우기를 합치면 데모 계정이 만든 시간이 같은 시각에 있을 때 채우기가 충돌로 건너뛰고 삭제만 되어 시간이 사라짐. 중간에 실패하면 다시 실행해 같은 결과를 얻음 |
| 수동 | Actions 탭 → Demo → Run workflow (초기화) |

- 저장소 비밀값: `DATABASE_URL`(Neon).
- GitHub 예약 실행은 늦을 수 있고(실제로 10분 주기 작업이 하루 1~2번만 돌고, 04:00 초기화가 몇 시간씩 늦은 적이 있음), **저장소에 60일 동안 활동이 없으면 꺼집니다**. 꺼지면 Actions 탭에서 다시 켭니다.

<details>
<summary><b>트러블슈팅: 배포하니 요청 제한이 전혀 안 걸림</b></summary>

로컬 테스트는 통과했는데, Render에 올린 뒤 같은 IP에서 1분에 11번 보내도 429가 나오지 않았습니다. 프록시가 하나라고 보고 `TRUST_PROXY=1`로 뒀는데, 그러면 `req.ip`가 클라이언트가 아니라 **요청마다 바뀌는 Render 내부 주소(10.x)**가 되어 매번 새 사람으로 셌습니다.

짐작으로 숫자를 바꾸면 모든 사용자가 한 IP로 묶이거나(서로를 막음), 위조한 `X-Forwarded-For`로 제한을 피할 수 있게 됩니다. 그래서 관리자 전용 `GET /admin/request-info`를 추가해 실제로 들어오는 값을 확인했습니다.

```
socket: ::1 (Render 로컬 프록시)
X-Forwarded-For: <클라이언트>, <Cloudflare, 요청마다 다름>, <Render 10.x>
위조 시:        9.9.9.9,<클라이언트>, <Cloudflare>, <Render 10.x>   ← 왼쪽에 붙기만 함
```

→ 앞단 프록시가 3개이므로 `TRUST_PROXY=3`. 위조 값은 신뢰 범위 밖이라 무시됩니다. 이 체인을 [`tests/proxy.test.ts`](tests/proxy.test.ts)에 그대로 옮겨 "프록시 주소가 바뀌어도 같은 사람", "위조로 우회 불가", "다른 사람은 따로 셈"을 고정했습니다.
</details>

## 로그와 요청 ID

장애가 났을 때 "어떤 요청이 어디서 실패했는지"를 Render 로그에서 바로 찾을 수 있게 했습니다. 외부 라이브러리 없이 [`src/log.ts`](src/log.ts) 하나로 처리합니다.

- **요청 ID**: 모든 응답에 `X-Request-Id`를 붙입니다. 들어온 값이 형식(영문 · 숫자 · `._-`, 64자 이하)에 맞으면 그대로 쓰고, 아니면 새 UUID를 만듭니다. jayeon-platform 관리자 화면이 자기 요청 ID를 보내므로, Vercel 로그와 Render 로그에서 같은 ID로 한 요청을 이어서 찾을 수 있습니다.
- **구조화 로그**: 한 줄에 JSON 하나. 요청마다 `{ time, level, msg: "request", requestId, method, path, status, durationMs }`를 남기고(4xx는 warn, 5xx는 error), 쿼리 문자열은 남기지 않습니다. 예상하지 못한 오류는 같은 요청 ID로 `unhandled error`와 오류 내용(메시지 · 스택 · 코드)을 남기고, 응답은 그대로 일반 메시지만 돌려줍니다.
- **남기지 않는 것**: `/health` · `/health/ready`(모니터링이 5분 · 1시간마다 호출해 로그만 채움), 요청 본문(이름 · 전화번호 같은 개인정보).
- 순환 참조나 bigint가 있어도 로그 호출이 예외를 던지지 않습니다. 테스트: [`tests/observability.test.ts`](tests/observability.test.ts)

```json
{"time":"2026-12-11T06:40:12.031Z","level":"info","msg":"request","requestId":"jy-3f2a…","method":"GET","path":"/admin/bookings","status":200,"durationMs":41.7}
```

## 테스트가 진짜 실패를 잡는지 확인한 방법

테스트를 다 통과시킨 뒤, 핵심 방어 코드를 일부러 지우고 다시 돌려 봤습니다.

- 부분 유니크 인덱스를 지우면 → "중복 예약 409", "동시 요청 10개 중 1개만 성공" 테스트가 실패
- 멱등성 키의 요청 비교를 끄면 → "같은 키에 다른 요청 거절" 테스트가 실패

## 일부러 하지 않은 것

- **고객 본인 예약 조회 · 취소**: 고객 인증(문자 인증 등)이 필요해 범위 밖으로 뒀습니다.
- **분산 환경 요청 제한**: 단일 인스턴스 기준입니다. 여러 대로 늘리면 공용 저장소로 바꿔야 합니다.
- **고객에게 가는 알림(문자 · 메일)**: 관리자에게 가는 새 예약 메일만 있습니다. 고객 확인 메일은 고객 인증과 함께 다음 단계 후보입니다.
