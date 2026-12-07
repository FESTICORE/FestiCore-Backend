# 축제 관리 API

## 목적과 권한

관리자 전용 축제 초안을 수정하고 발행 버전을 보존한다. 조회는 Bearer JWT와 활성 관리자 권한이 필요하다.
생성·수정·발행은 `editor` 이상, 롤백은 `owner`가 필요하다.

## 엔드포인트

기본 경로: `/api/v1/admin/festivals`.

| 메서드 | 경로                     | 입력                                                                    | 결과                                                              |
| ------ | ------------------------ | ----------------------------------------------------------------------- | ----------------------------------------------------------------- |
| GET    | `/`                      | 없음                                                                    | 축제 목록, 초안/발행 버전, 열린 크롤 제안 수                      |
| POST   | `/`                      | `{ name, venue, days }`                                                 | 기본 필드를 채운 초안(`draftVersion=1`)                           |
| POST   | `/discovered/:id/import` | 본문 생략, `{}`, `{ "days": [] }` 또는 검증된 `{ "days": [{ "date", "startsAt", "endsAt" }] }` | 동일 공개 ID의 비공개 초안(`draftVersion=1`) |
| GET    | `/:id/draft`             | ID                                                                      | 현재 초안·버전                                                    |
| PATCH  | `/:id/draft`             | `If-Match: "d{draftVersion}"`, JSON 병합 패치                           | 검증된 새 초안·버전                                               |
| PUT    | `/:id/draft/sets`        | 같은 `If-Match`, 배열                                                   | 공연 목록 전체 교체                                               |
| PUT    | `/:id/draft/zones`       | 같은 `If-Match`, 배열                                                   | 존 목록 전체 교체. 선택 `kind`·`area {x,y,w,h}`·`landmark`(1~12자)                 |
| GET    | `/:id/draft/diff`        | ID                                                                      | 발행본 대비 최상위 필드 차이                                      |
| POST   | `/:id/publish`           | `If-Match: "d{draftVersion}"`, `{ note?: string }`                     | 검토한 초안 버전만 발행. 새 `packVersion`, ETag, `pushedDevices`(알림 대기열 등록 수) |
| GET    | `/:id/versions`          | ID                                                                      | 발행 이력                                                         |
| POST   | `/:id/rollback`          | `{ toVersion }`                                                         | 이전 팩을 새 버전으로 재발행                                      |
| POST   | `/:id/pack/import-image` | multipart `image` (JPEG/PNG/WebP, 최대 10MB), `date` (등록된 축제 날짜) | HTTP 200 `{ draft: Set[], confidence: 0..1, unparsed: string[] }` |

개최 상태: 초안 PATCH의 `eventStatus`는 `scheduled`·`postponed`·`cancelled` 중 하나이고 `null`이면 지정을 지운다. 공개 노출 규칙은 공개 축제 명세의 개최 상태를 따른다.

존 지도: 초안 `zones[].area`는 지도 왼쪽 위 기준 0~1 비율 사각형이며 지도 밖으로 나갈 수 없다(w·h > 0, x+w ≤ 1, y+h ≤ 1). 영역이 있는 존이 하나라도 있으면 `mapAspect`(지도 너비/높이)가 필요하다. 초안 PATCH의 `mapStages`는 최대 8개의 `{ stageId, x, y, w }`(0~1)로 존 지도의 무대 머리글 줄 위치를 정하며, `stageId`는 초안 `stages`에 있어야 한다. 발행하면 공개 팩 `mapVersion`이 바뀐다(공개 축제 명세의 존 지도 참고).

공연 `Set`의 선택 필드 `imageUrl`에는 서버가 보관한 `/api/v1/festivals/images/{imageId}.webp` 경로만 넣는다. 외부 URL은 거부한다. 발행 후 공개 상세의 `sets`와 `timetable`에 이 경로가 전달되며, 사진이 없는 공연은 `imageUrl: null`이다. `timetable`의 각 항목에는 `date`와 `stageName`도 포함된다. 공연별 공식 시작·종료 시각이 없으면 공연을 임의 생성하지 않는다.

출연 취소: 초안 PATCH의 `excludedArtists`는 공식 공지로 출연이 취소된 아티스트 이름 배열(1~60자, 최대 50개)이다. `null`을 보내면 지정을 지운다. 수동 발행과 매시간 자동 발행 모두 발행본의 `artists`·`sets`에서 같은 아티스트 키(`터치드`·`터치드(TOUCHED)`, 문서 안에서 함께 쓰인 별칭 `TOUCHED` 포함)를 빼고 저장한다. 자동 발행은 이전 발행본의 지정을 유지하므로 수집 출처에 이름이 남아 있어도 다시 공개되지 않는다. 공개 응답에는 `excludedArtists`를 내보내지 않는다. 롤백은 과거 팩을 그대로 재발행하므로 지정 이전 팩으로 되돌리면 다음 발행 때 다시 적용된다.

자동 발행: 매시간 자동 발행(`publishCrawled`)은 초안의 `excludedArtists`·`eventStatus`를 발행본으로 옮긴다(초안에서 지우면 발행본에서도 지운다). 초안 PATCH 본문에 이 두 키가 있으면 응답 뒤 바로 자동 발행 점검을 요청하므로, 관리자가 따로 발행하지 않아도 새 팩 버전이 나간다. 시간표 검토 승인·출연진 검토 승인·출연진 사진 승인도 승인 직후 같은 점검을 요청한다.

같은 행사 중복: `GET /api/v1/admin/festivals/duplicate-candidates`는 수집 카탈로그에서 티켓 종류 표기(얼리버드·일반·n일권·요일·Priority Entry·RED STAGE 등)와 괄호를 뺀 이름이 같고 기간이 겹치는데 아직 별칭으로 묶지 않은 항목 쌍을 돌려준다(`canonicalId`·`duplicateId`·`confidence`·`reason`). 대표는 기간이 긴 쪽, 같으면 시작이 이른 쪽, 같으면 ID가 앞선 쪽이다. 장소 앞부분까지 같으면 `high`, 아니면 `review`다. 확인한 후보는 `scripts/festival-aliases.cjs`에 별칭으로 추가한다. 별칭 항목의 출처 URL·예매처 링크(최대 5개)·출연진(사진 포함)·포스터·위치·공식 인스타그램은 수집 카탈로그에서 대표 항목에 합쳐지고, 자동 발행이 대표 팩을 새 버전으로 낸다.

공연 `Set`의 선택 필드 `note`는 공연 상세 시트(S03)의 한 줄 메모다. 앞뒤 공백을 뺀 1~80자이고 줄바꿈·제어 문자(유니코드 줄 구분자 포함)가 없는 문자열 또는 `null`만 검증을 통과한다. 공개 상세·팩의 `sets`와 `timetable`에는 앞뒤 공백을 뺀 값이 전달되며, 메모가 없거나 형식이 다르면 `note: null`이다. 메모는 공식 출처에서 확인한 내용만 넣는다.

발견 항목 가져오기는 서버의 원본 `firstDate`·`lastDate`를 읽기 전용 `eventPeriod`로 저장한다. 날짜만 확인된 항목은 `days: []`로 승인하고 발행본은 만들지 않는다. 기존 시각 포함 `days` 입력도 유지한다. 입력한 첫날·마지막 날은 원본 기간과 같아야 하며, 최장 32일(양끝 포함)까지 허용한다. 날짜만 알려진 후보에서 매일 운영한다고 추정해 `days`를 채우지 않는다. `PATCH`로 `eventPeriod`를 수정할 수 없다. 발행 전에는 검증된 시작·종료 시각, 무대와 공연 세트가 필요하다. 기존 발행 팩에 `eventPeriod`가 없더라도 조회와 롤백 계약은 유지한다.

## 실패와 보안

- 대상이 없으면 404, 초안 값이 유효하지 않으면 400이다.
- 수정 `If-Match`가 없거나 잘못되면 428, 버전이 바뀌었으면 412와 최신 초안을 반환한다.
- 위험한 중첩 JSON 키(`__proto__`, `constructor`, `prototype`)는 거부한다.
- 발행 팩은 Brotli 압축 기준 200KB 이하이다. 발행·롤백 시 구독 기기의 `pack.updated` 알림을 대기열에 등록하고 별도 작업자가 APNs로 전송한다.
- 생성·초안 수정(공연/존 배열 교체 포함)·발행·롤백은 변경 전후 상태와 관리자 ID를 `admin_audit`에 같은 DB 트랜잭션으로 기록한다. 감사 기록에 실패하면 변경도 취소한다. 발행·롤백 감사 기록에는 팩 전체 대신 버전과 메모/대상 버전만 담는다.
- 이미지 입력은 Tesseract 한국어·영어 OCR을 사용한다. 무대명·시작/종료 시각·아티스트가 같은 OCR 행에서 명확한 경우만 기존 무대 ID와 축제 시간 범위에 맞춰 `draft`에 담는다. 불확실하거나 범위를 벗어나는 행은 `unparsed`에 보존한다. 초안·발행본을 저장하거나 변경하지 않으며 관리자가 결과를 검토하고 `PUT /:id/draft/sets`로 저장한다.
- 업로드는 픽셀 수·가로세로 길이를 제한하고, OCR 하위 프로세스는 고정 인자·15초 시간 제한을 사용한다. OCR 실행 실패 시 503을 반환한다.

## 검증

`src/modules/admin/festival/*.spec.ts`에서 입력 검증·동시 수정·권한·발행·롤백을 확인한다.

## 귀가 정보 입력 (`directions`)

관리자는 `PATCH /:id/draft`의 `directions`로 귀가 정보를 입력하고 발행하면 공개 팩에 반영된다.

```json
"directions": {
  "shuttle": { "body": "정문 셔틀 운행", "links": [], "stopName": "정문 셔틀 정류장" },
  "lastShuttleAt": "2026-10-17T23:40:00+09:00",
  "lastTrainAt": "2026-10-17T23:52:00+09:00",
  "lastDepartures": [
    { "date": "2026-10-17", "shuttleAt": "2026-10-17T23:40:00+09:00", "trainAt": "2026-10-17T23:52:00+09:00" }
  ]
}
```

- 날짜마다 다를 수 있는 막차·마지막 셔틀은 `lastDepartures`에 둔다. 최대 31개이며 `date`는 `YYYY-MM-DD`, 날짜는 중복할 수 없다. `shuttleAt`·`trainAt`은 오프셋을 포함한 ISO8601 또는 null이고 둘 중 하나는 있어야 한다. 자정을 넘는 막차는 다음 날짜의 시각을 그대로 쓴다.
- 발행할 때는 `lastDepartures[].date`가 `days[].date` 중 하나여야 한다. 초안 저장 시에는 날짜 형식만 검사한다.
- 단일 값 `lastShuttleAt`·`lastTrainAt`은 기존 앱 호환용으로 남기며 오프셋 포함 ISO8601 또는 null만 허용한다. PATCH 본문에 자유 문장(예: `23:40`)을 직접 보내면 400이다.
- 형식을 정하기 전에 저장된 초안에 자유 문장이 남아 있으면, 그 키를 보내지 않은 PATCH와 발행에서 경고 없이 null로 정규화한다. PATCH는 정규화된 값을 초안에 저장하고, 발행은 팩에만 null을 넣고 초안은 그대로 둔다. 다른 필드를 고치는 PATCH나 발행이 예전 값 때문에 막히지 않게 하려는 것이다. 자유 문장은 앱이 시각으로 해석할 수 없어 보존할 가치가 없으므로, 관용 처리로 남기기보다 null로 바꿨다. 이미 발행된 팩에 남은 자유 문장도 공개 투영에서 null로 보낸다.
- 마이그레이션 `1792500101000`이 `admin_festivals`의 초안·현재 발행본에 남은 자유 문장을 null로 정리한다. 공개 응답은 이미 null이므로 팩 버전은 올리지 않고, 과거 버전 기록은 바꾸지 않는다. 마이그레이션 뒤에 들어온 값과 롤백한 과거 팩에 대비해, 같은 정규화를 초안 PATCH·발행 외에 깃발 변경·회원 탈퇴의 팩 동기화와 크롤 제안 적용의 검증 앞에도 적용한다.
- `shuttle.stopName`은 셔틀 정류장 이름 1~40자 또는 null이다. 상세 안내는 기존 `shuttle.body`에 둔다.
- `shuttle.location`·`transit.location`은 셔틀 정류장·역 좌표 `{ "latitude": 37.3836, "longitude": 127.1268 }` 또는 null이다. 위도 -90~90, 경도 -180~180의 숫자가 아니면 400이다. 앱은 이 좌표로 현재 위치에서 걸어가는 시간을 Apple 지도로 계산하고, 없으면 정류장·역 이름을 축제 장소(`directions.location`) 근처에서 찾는다.

## 개발 DB 팩 상세 목 데이터

- `src/database/seed-dev-pack-details.ts`가 발행 축제 중 가는 길·준비물·반입 금지가 모두 빈 곳만 시안 Pack A·B 값으로 채운다.
  - 셔틀·대중교통·주차 본문, 팀 추천 메모, 공연장 이름으로 만든 네이버·카카오 지도 검색 링크를 넣는다. 역 이름·좌표는 지어내지 않는다.
  - 마지막 셔틀·막차는 마지막 공연일 종료 40·52분 뒤로 적는다.
  - 준비물 7개 중 모바일 티켓·신분증은 필수다. 반입 금지는 6개다.
- 출처·장소 좌표 같은 기존 가는 길 필드는 그대로 둔다. 초안이나 발행본에 관리자가 넣은 값이 하나라도 있는 축제는 건너뛴다.
- 초안과 발행본을 같이 채운다. 값이 실제로 바뀐 축제만 팩 버전을 올리고, 버전 기록(`Dev pack detail seed`)과 팩 캐시 세대 키를 갱신한다. 다시 실행하면 값이 있어 바뀌지 않는다.
- 발행 알림 작업은 만들지 않는다. 기기에는 다음 팩 버전 확인 때 반영된다.
- `RAILWAY_ENVIRONMENT_NAME=develop`이 아니면 실행하지 않는다. 기본은 바꿀 축제만 보여 주는 미리보기이고, `--apply`가 있어야 쓴다.
- 실행: `railway run -e develop -s <백엔드 서비스> -- sh -c 'DATABASE_URL="$DATABASE_PUBLIC_URL" npm run pack-details:seed-dev -- --apply'`
