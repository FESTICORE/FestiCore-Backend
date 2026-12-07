/**
 * 축제 공식 SNS 게시물 캡션에서 관리자 검토가 필요한 발표 종류를 찾는다.
 * 공개 데이터는 바꾸지 않는다. 관리자가 원본을 확인한 뒤 기존 검증 경로로 반영한다.
 * - schedule_change: 연기·취소·일정 변경(eventStatus 검토)
 * - timetable: 타임테이블 공개(이미지면 image-ocr 시간표 소스로 등록해 승인)
 * - lineup: 라인업·출연 취소 발표(출연진·excludedArtists 검토)
 */
export type AnnouncementKind = 'schedule_change' | 'timetable' | 'lineup';

const RULES: [AnnouncementKind, RegExp][] = [
  [
    'schedule_change',
    /(공연|행사|페스티벌|축제|개최)[^\n]{0,12}(연기|취소|중단|변경)|(연기|취소)\s*(안내|공지|결정)|postpone|cancel(?:l?ed|lation)/i,
  ],
  ['timetable', /타임\s*테이블|time\s*-?\s*table|공연\s*시간표/i],
  ['lineup', /라인업|line\s*-?\s*up|출연\s*(진|취소|변경)/i],
];

/** 앞 규칙이 우선한다. 감지할 발표가 없으면 null. */
export function announcementKind(
  caption: string | null,
): AnnouncementKind | null {
  if (!caption) return null;
  for (const [kind, pattern] of RULES) if (pattern.test(caption)) return kind;
  return null;
}
