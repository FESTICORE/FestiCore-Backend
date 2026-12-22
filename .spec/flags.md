# 깃발·기수 API

## 목적과 권한

발행된 축제의 공개 깃발을 조회하고, 로그인 사용자가 팔로우·핀·신고한다.
기수는 등록 코드로 소유권을 증명한 뒤 사진·프로필·현장 상태를 관리한다.
관리자 요청에는 Bearer JWT와 활성 관리자 역할이 필요하다.

## 앱 API

| 메서드 | 경로                                       | 인증           | 요청과 결과                                                                          |
| ------ | ------------------------------------------ | -------------- | ------------------------------------------------------------------------------------ |
| GET    | `/api/v1/flags/blocked`                    | 앱 JWT         | 내가 차단한 사용자의 깃발 ID 목록 `{ flagIds }` (`:flagId`보다 먼저 선언)            |
| POST   | `/api/v1/flags/:flagId/block`              | 앱 JWT·약관    | 깃발의 모든 기수 차단, 200 `{ flagId, blockedFlagIds }`                              |
| GET    | `/api/v1/flags/:flagId`                    | 선택           | 공개 프로필·상태, 로그인 시 팔로우/기수 여부                                         |
| GET    | `/api/v1/flags/:flagId/photo`              | 없음           | 공개 WebP 사진                                                                       |
| GET    | `/api/v1/flags/:flagId/thumbnail`          | 없음           | 공개 WebP 썸네일                                                                     |
| PUT    | `/api/v1/flags/:flagId/follow`             | 앱 JWT         | `Idempotency-Key` 필수, 팔로우                                                       |
| DELETE | `/api/v1/flags/:flagId/follow`             | 앱 JWT         | 팔로우 해제                                                                          |
| POST   | `/api/v1/flags/:flagId/report`             | 앱 JWT         | 신고 사유·메모, 202                                                                  |
| GET    | `/api/v1/flags/:flagId/bearer`             | 기수           | 기수 전용 상태, `no-store`                                                           |
| PATCH  | `/api/v1/flags/:flagId`                    | 기수           | 프로필 수정                                                                          |
| POST   | `/api/v1/flags/:flagId/festival-transfer`  | 원래 기수·약관 | `Idempotency-Key` 필수, 기존 깃발을 다른 발행 축제로 이동, 200                       |
| POST   | `/api/v1/flags/:flagId/status`             | 기수           | `Idempotency-Key` 필수, 현장 상태 변경                                               |
| POST   | `/api/v1/flags/:flagId/photo`              | 기수           | multipart `photo`(JPEG/PNG/HEIC/HEIF, 최대 5MB), WebP 변환·저장                      |
| POST   | `/api/v1/flags/:flagId/co-bearers/invite`  | 소유 기수      | 공동 기수 초대                                                                       |
| DELETE | `/api/v1/flags/:flagId/co-bearers/:userId` | 소유 기수      | 공동 기수 해제, 204                                                                  |
| DELETE | `/api/v1/flags/:flagId`                    | 소유 기수      | 깃발 삭제. 공동 기수 403 `FLAG_NOT_OWNER`, 기수 아님 403 `FLAG_NOT_BEARER`, 없음 404 |
| POST   | `/api/v1/bearer/claim`                     | 앱 JWT         | 등록 코드·`X-Device-Id`로 기수 권한 신청                                             |
| POST   | `/api/v1/bearer/register`                  | 앱 JWT·약관    | `Idempotency-Key` 필수, 코드 없이 깃발 프로필 생성·원래 기수 등록, 201               |
| GET    | `/api/v1/me/follows`                       | 앱 JWT         | 내 팔로우 목록, 선택 `festivalId`                                                    |
| GET    | `/api/v1/me/pinned-flag`                   | 앱 JWT         | 내 대표 깃발 ID와 상세, 없으면 200 `null`, `no-store`                                |
| PUT    | `/api/v1/me/pinned-flag`                   | 앱 JWT         | 내 대표 깃발 지정                                                                    |
| GET    | `/api/v1/me/bearer-flags`                  | 앱 JWT         | 내가 기수인 깃발 목록, 선택 `festivalId`, `no-store`                                 |
| PUT    | `/api/v1/me/bearer-mode`                   | 앱 JWT·약관    | `{ "enabled": boolean }`, 계정 기수 모드 켜기·끄기, `{ bearerMode }`                 |

### 사용자 차단

- `user_blocks(userId, blockedUserId)`에 저장한다. 고유 인덱스 `IDX_user_blocks_user_blocked`, 두 사용자 FK는 `ON DELETE CASCADE`라 탈퇴하면 함께 지워진다.
- `POST /flags/:flagId/block`은 그 깃발의 모든 기수(`flag_bearers`와 `flags.ownerId`)를 차단한다. 이미 차단한 사용자는 무시해 멱등이다.
  내가 그 깃발의 기수면 400 `CANNOT_BLOCK_SELF`, 공개 조회할 수 없거나 숨긴 깃발, 남은 기수가 없는 깃발이면 404 `NOT_FOUND`다.
- 같은 트랜잭션에서 차단한 사용자가 기수인 깃발(내가 기수인 깃발은 제외)에 대한 내 팔로우를 지운다. 팔로우 해제와 같은 부수효과(`followerCount`, 대표 깃발 교체, live activity 큐)를 따르고, 팔로우 없이 대표로 남은 차단 깃발은 `null`로 비운다.
- `GET /flags/blocked`는 차단한 사용자가 기수 또는 소유자인 공개 깃발 ID를 준다(축제 무관, 내가 기수인 깃발은 제외). 축제 팩은 공유 캐시라 사용자별로 바꾸지 않고, 클라이언트가 이 결과로 거른다.
- 차단한 사용자의 깃발은 로그인 조회자(기수 제외)의 `GET /flags/:flagId`, `PUT /flags/:flagId/follow`, 대표 지정(`PUT /me/pinned-flag`)에서 404 `NOT_FOUND`다. `GET /me/follows`는 빼고 `GET /me/pinned-flag`는 `null`로 본다.
- 차단 해제 API는 없다. 차단한 뒤 상대가 공동 기수로 합류한 깃발의 기존 팔로우는 지우지 않고 조회에서만 거른다.

### 내 대표 깃발 조회

- 대표 깃발은 `flag_pins`에 계정당 하나이고 축제별로 나뉘지 않으므로 `festivalId` 쿼리를 받지 않는다.
- 응답은 `{ pinnedFlagId, flag }`다. `flag`는 공개 상세(`GET /flags/:flagId`)와 같은 필드에 `festivalId`를 더하고
  `isFollowing`·`isPinned`는 항상 `true`다.
- 대표가 없으면 404가 아니라 200으로 둘 다 `null`이다(`PUT`의 해제 응답 `pinnedFlagId: null`, 라이브 보드와 같은 관례).
  팔로우가 끊긴 대표, 비공개·미발행 축제 깃발, 내가 기수가 아닌 숨김 깃발도 `null`로 본다.

### 내 기수 깃발 목록

- `items[]`는 `flagId`, `festivalId`, `isOwner`, `joinedAt`, `flag`(기수 시점 프로필, 비공개 계획 포함), `status`, `hidden`,
  `ownerPaused`다.
- 발행된 축제의 깃발만 최근 기수 등록순으로 준다. 숨김 깃발은 `hidden: true`로, 소유자가 기수 모드를 끈 깃발은
  `ownerPaused: true`로 포함한다.

### 기수 모드

- 계정 단위다. `users."bearerModeOff"`가 true면 관객이고, 그 사용자가 소유(`ownerId`)한 깃발은 모두
  `flags."ownerPaused"`=true다. `ownerPaused`는 항상 현재 소유자의 `bearerModeOff`와 같다. 관리자 숨김(`hidden`)과
  따로 두어 다시 켜도 관리자 숨김은 풀리지 않는다. `GET /me`의 `bearerMode`는 `!bearerModeOff`다.
- `PUT /me/bearer-mode`는 본문 `enabled`(boolean)만 받는다. 빠지거나 boolean이 아니거나 다른 필드가 있으면 400이다.
  한 트랜잭션에서 `bearerModeOff`와 내 소유 깃발의 `ownerPaused`를 바꾸고, 값이 바뀐 깃발의 축제마다 관리자 숨김과
  같이 Live Activity 갱신을 예약하고 공개 깃발 팩을 갱신한다. 공동 기수로만 있는 남의 깃발은 바꾸지 않는다.
- `ownerPaused` 깃발은 깃발 목록(`GET /festivals/:id/flags`)·발행 팩(지도)·라이브 보드·Live Activity·팔로워 상태
  알림에서 빠진다. 상세(`GET /flags/:flagId`), 사진·썸네일, 팔로우·해제, 대표 깃발 조회는 그대로 된다.
- 상세와 대표 깃발 조회는 프로필을 그대로 주되, 기수가 아닌 조회자에게 `status`를 현장 정보 없는 예정 상태로 가린다:
  `{ flagId, status: 'scheduled', zoneId: null, activity: null, updatedAt: <깃발 생성 시각> }`. 기수 본인(`isBearer`)·
  기수 상세(`GET /flags/:flagId/bearer`)·`GET /me/bearer-flags`는 가리지 않는다.
- 꺼진 동안 그 깃발의 기수 쓰기(상태 변경, 프로필 수정, 사진 업로드, 공동 기수 초대·해제)는 소유자와 공동 기수 모두
  409 `BEARER_MODE_OFF`다. 관리자 강제 상태 변경과 숨김은 막지 않으며 `ownerPaused`를 바꾸지 않는다.
- `POST /bearer/register`와 `POST /bearer/claim`(새로 기수가 될 때)은 같은 트랜잭션에서 기수 모드를 켜고 내 소유 깃발을
  모두 `ownerPaused`=false로 되돌린다.
- 탈퇴로 소유권이 공동 기수에게 넘어가면 새 소유자의 `bearerModeOff`로 맞춘다. 후임 없이 숨기는 깃발은 false로 둔다.

### 깃발 축제 이동

- 11/26 결정. 본문은 `{ fromFestivalId, toFestivalId }`만 받는다. 누락·다른 필드·같은 축제는 400 `VALIDATION`이다.
  `PATCH /flags/:flagId`는 계속 `festivalId`를 400으로 거절한다.
- 원래 기수(`ownerId`)만 옮긴다. 기수 아님 403 `FLAG_NOT_BEARER`, 공동 기수 403 `FLAG_NOT_OWNER`다.
- 깃발 없음·현재 축제 미발행·대상 축제 미발행 404 `NOT_FOUND`. 409는 `FESTIVAL_MISMATCH`(현재 축제≠`fromFestivalId`),
  `FLAG_HAS_CO_BEARERS`(공동 기수가 있음), `BEARER_LIMIT`(대상 축제에서 이미 기수), `FLAG_NAME_TAKEN`(대상 축제에 같은 이름),
  `BEARER_MODE_OFF`, `IDEMPOTENCY_CONFLICT`다. 동시 요청은 고유 인덱스 위반을 같은 코드로 바꾼다.
- 한 트랜잭션에서 `flags`·`flag_bearers`·`flag_follows`·미사용 `flag_bearer_codes`의 `festivalId`를 바꾼다.
  flagId·이름·소개·태그·사진·팔로워·대표 깃발은 유지한다. 이전 축제에 묶인 `plan`=[]·`homeZoneId`=null로,
  현장 상태는 `scheduled`(존·활동·갱신 시각·갱신자 null)로 초기화한다. 이전·새 축제 팩과 라이브를 함께 갱신한다.
- 응답 `{ flagId, previousFestivalId, festivalId, flag }`. `flag`는 기수 시점 프로필(`PATCH` 응답과 같은 형식)이다.
  같은 멱등키의 같은 요청은 저장된 응답을 재생한다. 새 컬럼·마이그레이션은 없다.

### 깃발 하나로 여러 페스티벌 참여

페스티벌마다 `flags` 행 하나를 두고 같은 `groupId`의 행들이 한 깃발이다. `(groupId, festivalId)`는 유니크하다.

- 이름·소개·태그·사진은 묶음 공통이라 어느 행을 고쳐도(원래 기수·관리자) 묶음 전체에 한 트랜잭션으로 반영한다. 상태·존·계획·팔로우·핀·신고·기수는 행마다 따로다.
- 묶음의 페스티벌이 둘 이상이면 이름·소개·태그·사진은 원래 기수만 바꾼다. 공동 기수가 이 필드를 담아 `PATCH`하거나 사진을 올리면 403 `FLAG_NOT_OWNER`다. 계획·존 같은 행 단위 필드와 페스티벌이 하나인 깃발은 공동 기수도 바꾼다.
- `POST /api/v1/flags/:flagId/festivals` — 원래 기수만. `Idempotency-Key` 필수, `{ "festivalIds": [...] }`(1~10개). 전부 성공하거나 전부 실패하며 201 `{ groupId, festivals }`.
  오류 `data.festivalId`: 404 `NOT_FOUND`(미발행·깃발 기능 꺼짐), 410 `FESTIVAL_ENDED`, 409 `BEARER_LIMIT`, 409 `FLAG_NAME_TAKEN`.
- `DELETE /api/v1/flags/:flagId/festivals/:festivalId` — 원래 기수만, 204. 마지막 하나면 409 `LAST_FLAG_FESTIVAL`, 빼려는 행이 숨김(신고 누적·관리자)이면 409 `FLAG_HIDDEN`.
- `POST /api/v1/bearer/register`의 `additionalFestivalIds`(0~9개)는 같은 트랜잭션에서 묶음을 만든다. `plan`·`homeZoneId`는 `festivalId` 행에만 넣는다.
- `DELETE /api/v1/flags/:flagId`는 묶음 전체를 지운다. 사진 파일은 가리키는 행이 없을 때만 지운다.
- `GET /me/bearer-flags`의 `items[].flag`, `GET /flags/:flagId`, `GET /flags/:flagId/bearer`에 `groupId`, `groupFollowerCount`, `festivals[{ festivalId, flagId, name, startDate, endDate }]`(시작일 순)를 더한다. 발행본이 없는 축제는 `festivals`에 담지 않는다. 공개 상세의 `festivals`와 `groupFollowerCount`는 발행됐고 숨김·일시 중지되지 않은 행만 센다.
- 원래 기수가 탈퇴해 행마다 승계자가 갈리면 승계자별로 `groupId`를 나눈다. 승계자가 없는 행은 혼자 묶음이 된다.

### 코드 없는 기수 등록

- 11/10 회의 결정. 요청 본문은 `festivalId`(필수)와 `PATCH /flags/:flagId`의 프로필 필드(`name` 필수, `bio`, `tags`,
  `plan`, `planVisible`, `homeZoneId`)다. 같은 길이·값 규칙을 쓰고 다른 필드는 400이다. `tags`를 생략하면 `['newbie']`다.
  사진은 생성 뒤 `POST /flags/:flagId/photo`로 올린다.
- 홈 존·계획 셋은 발행 팩에 있어야 한다(없는 존 404 `ZONE_NOT_FOUND`, 없는 셋 400).
- 발행되지 않은 축제 404 `NOT_FOUND`, 이 축제에서 이미 기수 409 `BEARER_LIMIT`, 같은 이름 409 `FLAG_NAME_TAKEN`,
  같은 멱등키의 다른 요청 409 `IDEMPOTENCY_CONFLICT`다. 동시 요청은 고유 인덱스 위반을 같은 코드로 바꾼다.
- 결과 데이터는 코드 등록으로 새 깃발을 만들 때와 같다. 공개 예정 상태 깃발(`ownerId`=요청자)과 `isOwner: true` 기수
  관계를 만들고 공개 깃발 팩을 같은 트랜잭션에서 갱신한다. 응답 형식도 `claim`과 같다.
- 등록 코드 레코드를 만들지 않으므로 관리자 코드 목록에는 나오지 않는다. 코드 없이 만든 깃발은 `ownerId`가 있으면서
  `flag_bearer_codes`에 그 깃발·원래 기수(`flagId`, `usedBy`=`ownerId`)의 코드가 없는 깃발로 구분할 수 있어 새 컬럼과
  마이그레이션은 두지 않았다. 공동 기수 초대 코드는 원래 기수가 쓰지 않으므로 구분에 영향을 주지 않는다.

### 존 없는 시작

- `scheduled`에서 `activity`만 보내도 `active`로 시작하고 `zoneId`는 `null`이다. `zoneId`를 함께 보내면 그 존으로 시작한다.
- `ended`의 재시작(`restart=true`)도 `activity`만 있으면 되고 `zoneId`는 선택이다. 존은 시작 뒤 따로 보낼 수 있다.

### 상태 변경의 오래됨 판단

- `POST /flags/:flagId/status`는 `clientAt`이 마지막으로 반영한 기수 변경의 `clientAt`(`flags."statusClientAt"`)보다
  이르면 409 `STATUS_STALE`이다. 서버 처리 시각(`statusUpdatedAt`)과 비교하지 않으므로, 오프라인에서 쌓인 변경을
  누른 순서대로 보내면 모두 반영된다. 다른 기기가 더 나중에 누른 변경이 먼저 반영됐으면 이전 변경은 막힌다.
- 저장하는 `statusClientAt`은 서버 시각을 넘지 않는다. 최대 5분까지 허용한 미래 `clientAt`은 서버 시각으로 잘라
  다른 기수의 정상 변경이 막히지 않게 한다. `clientAt`이 기준값과 같으면 오래된 변경으로 보지 않는다.
- 관리자 강제 변경은 서버 시계 기준 처리 시각을 `statusClientAt`으로 저장해 그 전에 누른 기수 변경을 막는다.
  기존 기준값보다 낮추지는 않는다.
- 마지막으로 반영한 변경과 같은 `clientAt`으로 같은 상태를 보내면(새 멱등키의 재전송) 쓰기·이벤트·알림·분당 한도
  없이 현재 상태를 200으로 돌려준다.
- 열이 없던 이전 깃발(`statusClientAt` null)은 첫 변경을 오래됨 검사 없이 받는다.

### 직접 쓴 깃발 위치 (`zoneLabel`)

- 존 목록에 맞는 위치가 없으면 `POST /flags/:flagId/status`와 관리자 강제 변경에 `zoneId` 대신
  `zoneLabel`(문자열)을 보낸다. 앞뒤 공백을 지운 뒤 1..20자(문자 수)이고 제어 문자는 400 `VALIDATION`이다.
  `zoneId`와 함께 보내면 400 `VALIDATION`이다. 상태 전이 규칙에서는 `zoneId`와 같은 위치 입력으로 본다.
- 저장은 상호 배타다. `zoneLabel`을 받으면 `zoneId`=null, `zoneId`를 받으면 `zoneLabel`=null,
  종료·축제 이동처럼 위치를 지우는 경로는 둘 다 null이다. 휴식 전환은 둘 다 유지한다.
- `zoneId`를 내보내는 모든 깃발 상태(`statusView`, 기수 상태, 공개 상세·대표 깃발, 관리자 기수 현황,
  라이브 `activeFlags`, 상태 이벤트, Live Activity `pinnedFlag`)는 `zoneLabel: string | null`을 함께 준다.
- 같은 `clientAt`의 같은 상태 재전송 판정은 `zoneLabel`도 비교한다(앞뒤 공백 제거 후).
- 깃발 상태 알림 본문은 `zoneLabel`이 있으면 끝에 `위치: <zoneLabel>`을 붙이고 payload에 `zoneLabel`을 담는다.

### 기수 상태의 마지막 변경자

- `GET /flags/:flagId/bearer`의 `status`와 `POST /flags/:flagId/status` 응답은
  `updatedBy: { userId, nickname } | null`을 포함한다. 공동 기수를 포함해 마지막으로 상태를 바꾼
  기수다. 관리자 강제 변경 뒤와 아직 바뀐 적 없는 깃발은 `null`이다. 변경한 기수가 탈퇴하면 `null`로 바꾼다.
  닉네임을 찾지 못하면 `""`다. 컬럼 추가 전에 바뀐 깃발은 마이그레이션 `1792500099000`이 최신 상태 이력의
  사용자로 채운다. 그 이력이 관리자 변경이거나 탈퇴로 지워졌으면 `null`로 둔다.
- 공개 상세(`GET /flags/:flagId`)와 라이브 보드의 상태에는 넣지 않는다.
- `GET /flags/:flagId/bearer`는 `lastPlace: { zoneId, zoneLabel } | null`을 보낸다. 깃발이 `ended`일 때만
  상태 이력에서 위치가 있는 가장 최근 기록을 찾는다. 재시작 제한과 같이 KST 오늘 날짜의 기록만 본다.
  발행본에서 빠진 `zoneId`도 그대로 보낸다. 공개 상세에는 넣지 않는다.
- 기수 코드 등록 422 `BEARER_CODE_INVALID`는 `data.remainingAttempts`, 423 `BEARER_CODE_LOCKED`는
  `data.retryAfter`(초)를 준다.

## 관리자 API

| 메서드 | 경로                                               | 최소 역할 | 결과                                                                                                                                                                                                                                                                                                          |
| ------ | -------------------------------------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST   | `/api/v1/admin/festivals/:festivalId/bearer-codes` | editor    | 등록 코드 생성, 관리자 행위 감사 기록                                                                                                                                                                                                                                                                         |
| GET    | `/api/v1/admin/festivals/:festivalId/bearer-codes` | viewer    | 코드 현황                                                                                                                                                                                                                                                                                                     |
| GET    | `/api/v1/admin/festivals/:festivalId/bearers`      | viewer    | 기수 현황(별명, 소유자 여부, 연결 깃발, 숨김, 현장 상태, 기수가 공유한 존 `zoneId`·활동 `activity`·갱신 시각 `statusUpdatedAt`, 공유 전이면 `null`), `Cache-Control: no-store`                                                                                                                                |
| GET    | `/api/v1/admin/festivals/:festivalId/flags`        | viewer    | 깃발 현황(프로필, 전체 계획과 계획 공개, 팔로워, 신고 수, 숨김, 현장 상태)                                                                                                                                                                                                                                    |
| POST   | `/api/v1/admin/festivals/:festivalId/flags`        | editor    | 기수 없는 깃발 생성(이름·소개·태그·사진 URL·홈 존·계획·계획 공개), 예정 상태로 시작, 감사 기록                                                                                                                                                                                                                |
| PATCH  | `/api/v1/admin/flags/:flagId`                      | editor    | 프로필·사진 URL·계획·계획 공개 편집, 바뀐 필드의 전후 감사 기록                                                                                                                                                                                                                                               |
| POST   | `/api/v1/admin/flags/:flagId/force-status`         | editor    | 현장 상태(존·활동·상태) 강제 변경, 전후 감사 기록                                                                                                                                                                                                                                                             |
| GET    | `/api/v1/admin/flags/reported`                     | viewer    | 신고된 깃발                                                                                                                                                                                                                                                                                                   |
| GET    | `/api/v1/admin/flags/blocked?minBlocks=`           | viewer    | 기수가 차단당한 깃발 `{ items: [{ flag: { id, name, festivalId, hidden }, blockCount, latestAt }] }`. `blockCount`는 그 깃발 기수(flag_bearers·소유자)를 차단한 서로 다른 사용자 수, `latestAt` 내림차순. `minBlocks`는 1 이상 정수(기본 1), 아니면 400 `VALIDATION`. 차단한 사용자 식별 정보는 내보내지 않음 |
| POST   | `/api/v1/admin/flags/:flagId/hide`                 | editor    | 공개 숨김, 변경 전후 감사 기록                                                                                                                                                                                                                                                                                |
| POST   | `/api/v1/admin/flags/:flagId/unhide`               | editor    | 숨김 해제, 변경 전후 감사 기록                                                                                                                                                                                                                                                                                |

## 개발 DB 목 데이터

- `src/database/seed-dev-flags.ts`가 Figma S05의 `호락호락`(슬램·떼창·초보 환영, 팔로워 1,284, 계획 4개, 활동 중·슬램)과
  쉬는 중·예정·오늘 종료 깃발을 고정 ID(`flg_dev_*`)로 넣고 공개 깃발 팩과 팩 캐시를 갱신한다. 다시 실행하면 덮어쓴다.
- `RAILWAY_ENVIRONMENT_NAME=develop`과 `--apply`가 모두 있어야 쓴다. 운영 환경에서는 어떤 옵션으로도 실행하지 않는다.
- 대상은 `--festival <id>` 또는 깃발을 쓰고 존 2개·셋 4개 이상인 첫 발행 축제다.
- 실행: `railway run -e develop -s <백엔드 서비스> -- sh -c 'DATABASE_URL="$DATABASE_PUBLIC_URL" npm run flags:seed-dev -- --apply'`

## 심사용 데이터

- `src/database/seed-review.ts`가 App Store 심사용 사용자 2명(`review` provider, 토큰·비밀번호 없음, 닉네임 `FestiCore Review`),
  공개 깃발 `FestiCore Review`(`flg_review_festicore`, 활동 중, 첫 존·앞 셋 3개)와 크루 `Review Crew`(`flg_review_crew`, 초대 코드 `234567`)를 고정 ID로 넣는다. 다시 실행하면 덮어쓴다.
- 크루 이름은 CrewService 제한(12자) 때문에 `Review Crew`다. 초대 만료는 일반 48시간이 아니라 `--crew-festival` 축제의 크루 보관 시각이다.
- `--flag-festival <id>`와 `--crew-festival <id>`는 필수다. 기본은 dry-run이며 `--apply`가 있어야 쓴다.
- `RAILWAY_ENVIRONMENT_NAME`이 `develop` 또는 `production`일 때만 실행하고, production은 `--allow-production`이 더 필요하다.
- 같은 축제에 같은 이름의 다른 깃발이나 다른 크루가 쓰는 초대 코드가 있으면 실패한다.
- 실행: `npm run review:seed -- --flag-festival <id> --crew-festival <id> [--apply] [--allow-production]`

## 실패·보안·검증

- 비공개 또는 숨김 깃발의 공개 조회와 사진은 404다. 기수 전용 쓰기는 소유권을 확인한다.
- 등록 코드는 조회용 해시와 암호문으로 저장한다. 관리자 코드 목록의 원문 복원에
  서버의 refresh 비밀값에서 분리해 파생한 키를 사용한다. 코드 추측은 사용자·디바이스·IP별로 제한한다.
- 등록 코드 원문을 반환하는 관리자 응답은 `Cache-Control: no-store`다. JWT refresh 비밀값을
  교체하면 이전 암호문을 복원할 수 없으므로, 기존 코드를 폐기하고 다시 발급해야 한다.
- 관리자 깃발 생성·편집은 홈 존과 계획 셋을 축제 팩(발행본 우선, 없으면 초안)에서 확인하고, 감사 기록과
  공개 깃발 팩 갱신을 같은 트랜잭션에서 처리한다. 사진 URL은 https만 받으며 썸네일도 같은 URL을 쓴다.
  사진 URL을 바꾸면 업로드 사진 키 연결을 끊는다. 팔로워 수는 관리자 API로 바꿀 수 없다.
- 코드 발급과 숨김 변경은 감사 기록을 같은 DB 트랜잭션에 저장한다. 감사 기록에는 코드 수,
  라벨, 만료 시각만 남기며 코드 원문·해시·암호문은 남기지 않는다. 숨김 변경과 공개 깃발 팩
  갱신도 같은 트랜잭션에서 처리한다. 코드 발급 응답은 `Cache-Control: no-store`다.
- 팔로우·상태의 동일 멱등키에 다른 요청을 보내면 409다. 키는 24시간 보관한다.
- 사진은 실제 바이트를 디코딩한 뒤 EXIF를 제거하고 WebP로 재인코딩한다.
- 상태 변경의 `clientAt` 오래됨/미래 시간 검증과 소유권은
  `src/modules/flags/flag-rules.spec.ts`, `flag-claim-throttle.service.spec.ts` 및
  PR CI에서 확인한다. 엔드포인트 전체 e2e는 후속 검증 대상으로 남는다.
