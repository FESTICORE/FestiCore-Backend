# 축제 공식 SNS 계정과 발표 감지

## 목적

수집 출처(예매처·주최사 페이지)에 공식 인스타그램이 없는 축제도 매일 공식 SNS 발표(라인업·타임테이블·연기/취소)를 확인한다. 공개 데이터는 자동으로 바꾸지 않고 관리자 검토 대기로 남긴다.

## 계정 등록

- `scripts/festival-official-accounts.cjs`에 대표 축제 ID별 공식 계정을 둔다. 수집 상세(`crawlDetail`)가 수집 출처에 인스타그램이 없을 때 이 값을 `officialInstagramUrl`로 쓰고, 매시간 자동 발행이 발행본에 넣는다.
- 자동 발행은 수집값이 비어 있으면 기존 `officialInstagramUrl`(관리자 지정 포함)을 지우지 않는다.
- X 계정은 기록만 한다. X API는 유료라 서버가 수집하지 않는다.
- 새 축제는 수집 출처에서 계정이 잡히면(민트페이퍼 등) 자동으로 대상이 된다. 그렇지 않으면 이 파일이나 관리자 초안 `officialInstagramUrl`로 지정한다.

## 등록 현황 (2026-12-07 조사)

| 축제 ID | 축제 | 인스타그램 | X | 근거 |
| --- | --- | --- | --- | --- |
| fst_bf6a1a51fd94a4fd | YOUTH CANVAS FESTIVAL | @drawy0uth | 찾지 못함 | 멜론 214424 상세 본문 표기(플랫폼은 본문에 없음) |
| fst_b671aed7598b2e50 | 히어로 락 페스티벌 인천 2026 | @herorockfestival | @HeroFestival26 | 공식 유튜브 소개 링크, X 최종 타임테이블 게시물 |
| fst_6fdcc4a6be32df3a | 2026 대구힙합페스티벌 | @daeguhiphop | 찾지 못함 | 대구힙합 카카오 채널 표기, 프로필 소개 "대구힙합페스티벌 2026" |
| fst_3224612795ec9b7d | SOMETHING NEW MUSIC FESTIVAL 2026 | 찾지 못함 | 찾지 못함 | 2026-12-01 개최 취소 보도(일간스포츠) |
| fst_77e3617b9de4de9a | 2026 X-MAS SUDDENLY FESTA - INCHEON | 찾지 못함 | 찾지 못함 | NOL 26016199에 SNS 정보 없음 |
| fst_80fde043a9149e30 | 원웨이 페스티벌 2026 | 찾지 못함 | 찾지 못함 | 멜론 213769 연기 공지, SNS 링크 없음 |
| fst_c39663182b10a105 | COUNTDOWN FANTASY 2026-2027 | @countdownfantasy | 찾지 못함 | NOL 26014568 공지 "인스타그램 @countdownfantasy" |
| fst_a420717e550e7e75 | Seoul Winter Music Festival 2027 | @seoulwintermusicfestival | 찾지 못함 | 인스타 프로필 이름 SWMF2027, 주최 서울뮤직매니지먼트 |
| fst_8edb10a299890c6f | 2027 FIRST MUSIC STATION | @firstmusicstation | 찾지 못함 | 프로필 소개의 날짜·장소와 2차 라인업이 NOL 26016908 상세 이미지와 일치(2026-12-23) |
| fst_bc6e6065e5610fc5 | World DJ Festival 2027 | @worlddjfestival | 찾지 못함 | 공식 사이트 wdjfest.com 링크 |

## 발표 감지

- 공식 소식 수집(`official-instagram-news.md`)은 시간표가 미공개(`days: []`)인 축제도 `eventPeriod`로 기간을 계산해 대상에 넣는다.
- 저장한 게시물마다 캡션으로 종류를 정한다(`official-announcement.ts`, 앞 규칙 우선): `schedule_change`(연기·취소·변경), `timetable`(타임테이블), `lineup`(라인업·출연 취소/변경). 기준선 게시물도 포함한다.
- 감지한 발표는 `official_announcements`에 한 번만 남긴다(게시물 12개 보관과 별개로 보존). 관리자 API:
  - `GET /api/v1/admin/crawl/official-announcements?status=open|acknowledged` (viewer)
  - `PATCH /api/v1/admin/crawl/official-announcements/:festivalId/:mediaId/acknowledge` (editor, 감사 기록)
- 반영은 기존 검증 경로를 따른다: 이미지 타임테이블은 `timetable-crawl.md`의 `image-ocr` 소스 등록·검토 승인, 출연 취소는 `excludedArtists`, 연기·취소는 `eventStatus`. 캡션 키워드만으로 공개 데이터를 바꾸지 않는다.

## 한계

- Meta Business Discovery는 비즈니스·크리에이터 계정만 조회한다. 일반 계정이면 계정 오류로 그 축제만 건너뛴다.
- 수집은 첫 공연일 30일 전부터라 그 전에 올라온 게시물은 최근 12개에 남아 있을 때만 감지한다.
- 실제 감지는 운영의 `INSTAGRAM_GRAPH_TOKEN`·`INSTAGRAM_BUSINESS_ACCOUNT_ID` 설정과 배포 뒤 확인한다.
