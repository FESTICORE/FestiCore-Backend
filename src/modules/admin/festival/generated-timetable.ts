/**
 * 공식 원본 없이 만든 것으로 보이는 시간표를 찾는다.
 *
 * 자동 발행은 새 검증 시간표가 없으면 이전 시간표를 유지한다. 행사 시간대를 출연진 수로
 * 나눈 추정 시간표가 그 경로로 계속 공개되지 않도록, 아래 두 패턴이면 사유를 돌려준다.
 * - 날짜마다 단일 무대에서 3개 이상 공연이 빈틈없이 같은 길이(5분 이내 차이)로 이어진다.
 * - 모든 공연이 4시간 이상이고 이름이 '1일차'·'Day 1' 같은 날짜 표시다('DAY6'는 아티스트 이름이라 제외).
 *
 * 호출 쪽은 검증된 크롤 시간표가 없을 때만 쓴다. 검증 revision은 새 수집 실패로 지워지지 않으므로
 * 그때 남은 시간표는 공식 원본과 이어져 있지 않다. 기준은 2026-12-07 운영 43개 축제 대조에서 정했다(#434).
 */
const SEOUL_OFFSET_MS = 9 * 60 * 60 * 1000;
const SAME_LENGTH_MS = 5 * 60 * 1000;
const DAY_LABEL = /(^|\s)(\d+\s*일차|day\s+\d+)$/i;
const WHOLE_DAY_MS = 4 * 60 * 60 * 1000;

interface TimedSet {
  stageId: unknown;
  artist: unknown;
  start: number;
  end: number;
}

function timedSets(sets: unknown): TimedSet[] | null {
  if (!Array.isArray(sets) || !sets.length) return null;
  const result: TimedSet[] = [];
  for (const set of sets as Record<string, unknown>[]) {
    const start = Date.parse(String(set?.startsAt));
    const end = Date.parse(String(set?.endsAt));
    if (Number.isNaN(start) || Number.isNaN(end)) return null;
    result.push({ stageId: set.stageId, artist: set.artist, start, end });
  }
  return result;
}

function evenlySplit(sets: TimedSet[]): boolean {
  const days = new Map<string, TimedSet[]>();
  for (const set of sets) {
    const date = new Date(set.start + SEOUL_OFFSET_MS)
      .toISOString()
      .slice(0, 10);
    days.set(date, [...(days.get(date) ?? []), set]);
  }
  return [...days.values()].every((day) => {
    if (day.length < 3) return false;
    if (new Set(day.map((set) => set.stageId)).size !== 1) return false;
    day.sort((a, b) => a.start - b.start);
    const lengths = day.map((set) => set.end - set.start);
    return (
      day.every((set, i) => i === 0 || day[i - 1].end === set.start) &&
      Math.max(...lengths) - Math.min(...lengths) <= SAME_LENGTH_MS
    );
  });
}

export function generatedTimetableReason(sets: unknown): string | null {
  const timed = timedSets(sets);
  if (!timed) return null;
  if (
    timed.every(
      (set) =>
        typeof set.artist === 'string' &&
        DAY_LABEL.test(set.artist.trim()) &&
        set.end - set.start >= WHOLE_DAY_MS,
    )
  )
    return '공연 이름이 날짜 표시뿐인 종일 공연';
  if (evenlySplit(timed)) return '단일 무대 균등 분할 시간표';
  return null;
}
