# 크루 API

비공개 크루는 축제당 사용자 1개, 크루당 최대 12명입니다. 초대 미리보기 외에는 앱 Bearer access token이 필요합니다. `:crewId` 하위 경로는 멤버만 사용할 수 있고 이름 변경, 초대 교체, 소유권 양도, 해산은 크루장만 할 수 있습니다. 기본 경로는 `/api/v1/crews`, 공개 Swagger는 `/api-docs/crews`입니다.

| 메서드 | 경로                                       | 본문                                                                                                                                     | 성공                                                        |
| ------ | ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| POST   | `/crews`                                   | `{ "festivalId":"fst_2026", "name":"함께 즐겨요", "nickname":"로이" }` (`nickname` 선택)                                                 | 201 Crew, Location 헤더                                     |
| GET    | `/crews/:crewId`                           | 없음                                                                                                                                     | 200 Crew + live, `Cache-Control: no-store`                  |
| GET    | `/crews/invite/:code`                      | 없음                                                                                                                                     | 200 초대 미리보기; 로그인 불필요, 분당 10회                 |
| POST   | `/crews/join`                              | `{ "inviteCode":"K7P2QX", "nickname":"로이" }` (`nickname` 선택)                                                                         | 200 Crew + live                                             |
| POST   | `/crews/:crewId/invite/rotate`             | 없음                                                                                                                                     | 200 `{ inviteCode, inviteExpiresAt }`                       |
| POST   | `/crews/:crewId/status`                    | `Idempotency-Key` 필수, `{ "zoneId":"zon_main", "state":"here", "clientAt":"2026-10-21T01:00:00.000Z" }` (`zoneId`/`state` 중 하나 이상) | 200 CrewMemberLive; 분당 12회                               |
| POST   | `/crews/:crewId/gather`                    | `{ "zoneId":"zon_main" }`                                                                                                                | 200 `{ id, zoneId, byUserId, at }`                          |
| POST   | `/crews/:crewId/gather/:gatherId/response` | `{ "response":"going" }` (`going`·`ack`)                                                                                                 | 200 `{ gatherId, userId, nickname, response, respondedAt }` |
| PATCH  | `/crews/:crewId`                           | `{ "name":"우리 크루" }`                                                                                                                 | 200 Crew                                                    |
| PATCH  | `/crews/:crewId/members/me`                | `{ "nickname":"로이" }`                                                                                                                  | 200 `{ userId, nickname }`                                  |
| DELETE | `/crews/:crewId/members/:userId`           | 없음                                                                                                                                     | 204 본문 없음                                               |
| POST   | `/crews/:crewId/transfer`                  | `{ "toUserId":"<같은 크루의 다른 사용자 UUID>" }`                                                                                        | 200 Crew                                                    |
| DELETE | `/crews/:crewId`                           | 없음                                                                                                                                     | 204 본문 없음                                               |

모든 요청 본문은 알 수 없는 필드를 거부합니다. 크루 이름은 1~~12자(이전에 저장된 13~~20자 이름은 그대로 조회), 닉네임은 1~~12자, 초대 코드는 6자리입니다. `status.clientAt`은 ISO 8601이며 서버 시각과 5분 이내여야 합니다. 이전 상태 시각이면 409 `STATUS_STALE`와 `current`를 보냅니다. 상태 변경의 `Idempotency-Key`는 1~128자이며 동일 사용자·키·본문의 성공 응답을 24시간 재전송하고, 같은 키로 다른 본문이나 크루를 보내면 409 `IDEMPOTENCY_CONFLICT`를 반환합니다. 만료된 키는 다시 사용할 수 있고 만료 기록은 서버가 주기적으로 정리합니다. 같은 시각과 내용의 재전송은 현재 상태를 반환합니다. `state=leaving`은 `zoneId`를 비웁니다.

초대 코드는 48시간 유효하며 교체 시 이전 코드는 무효입니다. 없는 코드와 만료된 코드는 미리보기에서 동일한 404입니다. 가입에서는 만료 410 `INVITE_EXPIRED`, 보관 410 `CREW_ARCHIVED`, 정원 초과 409 `CREW_FULL`, 다른 크루 소속 409 `CREW_ALREADY_IN`과 `crewId`를 반환합니다. 새 코드가 고유하지 않으면 409 `INVITE_CODE_UNAVAILABLE`입니다. 집결은 크루당 10분 간격이며 429 `GATHER_COOLDOWN`에 `retryAfter`(초)를 포함합니다.

모여 응답: `live.gatherRequest`는 진행 중(10분 이내)일 때 `id`, `expiresAt`, `responses[{ userId, nickname, response, respondedAt }]`(응답 순, 떠난 크루원 제외), `responseSummary{ going, ack }`를 포함합니다. 받은 크루원만 응답하고 다시 응답하면 덮어씁니다. 보낸 사람은 403 `GATHER_SENDER`, 크루원이 아니면 403 `CREW_NOT_MEMBER`, 없는 모여는 404, 만료는 409 `GATHER_EXPIRED`, 보관 크루는 410 `CREW_ARCHIVED`입니다. 응답 푸시는 아직 보내지 않습니다.

초대 미리보기는 `memberPreview`에 먼저 들어온 크루원 최대 3명의 `{ nickname, avatarUrl }`(계정 프로필 이미지, 없으면 null)를 넣고 userId 등 식별 정보는 넣지 않습니다. 총 인원은 `memberCount`입니다.

개발 시드: `src/database/seed-dev-crews.ts`가 끝나지 않은 첫 발행 축제에 `DEV크루원NN` 개발 계정 20개로 `DEV 다섯크루`(5명, 유효 초대 `DEVFVE`), `DEV 열두크루`(12명, 만료 초대 `DEVTWL`, 진행 중인 모여와 going 3·ack 2 응답), 보관된 `DEV 만료크루`(만료 초대 `DEVXPD`)를 만듭니다. 고정 ID라 다시 실행하면 지우고 새로 만들며, 모여는 10분 뒤 만료되므로 다시 실행해 갱신합니다. 실행: `railway run -e develop -s <백엔드 서비스> -- sh -c 'DATABASE_URL="$DATABASE_PUBLIC_URL" npm run crews:seed-dev -- --apply'`(`--festival <id>` 선택).

축제 마지막 `days[].endsAt`에서 24시간 뒤 크루를 보관하고, 이후 조회만 허용합니다. 보관 후 30일에는 멤버 존·상태와 집결 기록을 지우고 멤버 목록은 유지합니다.

## 크루원 신고

`POST /api/v1/crews/:crewId/members/:userId/report`는 현재 같은 크루의 다른 멤버(크루장 포함)를 신고하고 `201 { reportId }`를 반환합니다. 보관된 크루에서도 가능합니다. 필수 `reason`은 `nickname`, `harassment`, `other` 중 하나이며 선택 `note`는 앞뒤 공백 제거 후 유니코드 코드 포인트 기준 최대 200자이며, 생략·`null`·공백만 입력한 경우 `null`로 저장합니다. 동일 크루·신고자·대상의 재신고는 `409 ALREADY_REPORTED`, 자기 신고는 `400 CANNOT_REPORT_SELF`입니다. 신고 요청은 분당 10회로 제한합니다.

`GET /api/v1/admin/crews/reports`는 관리자 `editor`와 `owner`에게 최신 신고 100건을 제공하며 신고자 ID는 응답에 포함하지 않습니다. 크루를 해산해도 원래 `crewId`와 신고는 유지되며, 그 항목은 `crewDeleted: true`로 표시합니다. 신고자 또는 신고 대상의 계정이 삭제되면 관련 신고도 삭제됩니다.

## 크루원 차단

`POST /api/v1/crews/:crewId/members/:userId/block`은 요청자와 대상이 현재 같은 크루의 멤버일 때만 가능하며 `200 { userId }`를 반환합니다. 본인은 `400 CANNOT_BLOCK_SELF`, 그 크루의 크루장은 `400 CANNOT_BLOCK_CREW_OWNER`입니다.

차단은 요청자 계정에 대상 사용자별로 저장됩니다. `GET /api/v1/flags/blocked/list`의 `crewMembers`에 한 번 표시되며, 같은 사용자가 보이는 크루 상세와 개인화 라이브 보드에서 차단한 요청자에게만 해당 멤버의 행·상태·모이기 요청 및 응답이 가려집니다. 기존 크루장과 소속 관계, 실제 전체 `memberCount`, 다른 사람의 조회 결과는 유지됩니다. 차단한 요청자의 알림함 목록과 읽지 않은 개수에서 해당 크루원의 상태·모이기·합류 알림을 제외하고 이후 해당 알림은 기록하거나 푸시하지 않습니다. 해당 크루의 크루장은 예외입니다. 이미 전달한 푸시는 회수되지 않습니다. 신고만 한 경우 차단은 적용되지 않습니다.

`DELETE /api/v1/crews/blocked/:userId`는 해당 계정의 차단을 해제합니다. 기존 차단이 없어도 `204`입니다.

## 검증 기준과 남은 연동

- DTO 검증, 인증, 멤버/크루장 권한, 만료·정원·중복, 상태 역전과 중복 전송, 집결 간격, 양도/탈퇴 경쟁 상태를 테스트합니다.
- `crew.status`/`crew.gather` 푸시는 SocialNotificationService에서 처리합니다. 크루 상태 변경은 같은 트랜잭션에서 개인화 Live Activity 갱신을 큐에 기록하고, 작업자가 유효한 Activity 토큰에 APNs `update`를 전송합니다. 현재 상태는 GET 라이브 보드에서도 조회됩니다. 서버 전송 경로와 별개로 실제 기기 화면 갱신은 유효 토큰으로 검증해야 합니다.
- 크루 해산 시 삭제 전 크루장과 모든 멤버의 푸시 수신 기기를 큐에 기록하고, 크루가 삭제된 뒤에도 `crew.status` 알림 `크루가 해산됐어요`를 전달합니다. 사용자의 푸시 수신 동의와 전송 시점의 기기 토큰을 확인합니다.
- 초대 조회 제한은 현재 IP 기준입니다. 명세의 디바이스당 10회 제한을 적용하려면 검증된 디바이스 식별자를 인증 없는 요청에 연결해야 합니다.
