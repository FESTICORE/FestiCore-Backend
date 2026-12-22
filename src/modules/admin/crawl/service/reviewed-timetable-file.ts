import { createHash } from 'crypto';
import type { CrawlTimetableSet } from '../entity/crawl-timetable-revision.entity';

/**
 * 저장소에 커밋한 공식 시간표 판독본(`# format=festicore-reviewed-timetable-v1` TSV).
 * 공식 이미지를 카드별로 대조해 PR 검토를 거친 자료만 이 형식으로 둔다.
 *
 * # format=festicore-reviewed-timetable-v1
 * # festivalSourceUrl=<축제 출처(예매처) URL>
 * # sourcePageUrl=<공식 발표 게시물 URL>
 * # image=<YYYY-MM-DD> <원본 이미지 URL> <SHA-256> <공연 수>   (날짜마다 한 줄)
 * date\tstageName\tstart\tend\tartist
 *
 * date는 시작 시각의 날짜다. 자정을 넘겨 끝나는 공연만 end를 24:00~29:59로 적고(예: 23:20\t24:20),
 * 자정 이후에 시작하는 공연은 다음 날짜 행에 00:00~로 적는다.
 */
export const REVIEWED_TIMETABLE_FORMAT = 'festicore-reviewed-timetable-v1';
const HEADER = 'date\tstageName\tstart\tend\tartist';
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^(?:[01]\d|2[0-9]):[0-5]\d$/;
const HTTPS = /^https:\/\/\S+$/;

export interface ReviewedTimetableDay {
  date: string;
  imageUrl: string;
  imageSha256: string;
  /** 이 날짜 판독 내용의 해시. 같은 내용을 다시 넣지 않는 기준이다. */
  contentHash: string;
  sets: CrawlTimetableSet[];
}

export interface ReviewedTimetableFile {
  festivalSourceUrl: string;
  sourcePageUrl: string;
  days: ReviewedTimetableDay[];
}

/** 날짜와 HH:mm(24:00 이후는 다음 날)을 한국 시각 ISO 문자열로 바꾼다. */
function kstTime(date: string, time: string): string {
  const hours = Number(time.slice(0, 2));
  if (hours < 24) return `${date}T${time}:00+09:00`;
  const next = new Date(`${date}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 1);
  const hh = String(hours - 24).padStart(2, '0');
  return `${next.toISOString().slice(0, 10)}T${hh}${time.slice(2)}:00+09:00`;
}

function validDate(value: string): boolean {
  if (!DATE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

/** 다른 형식의 자료(원더리벳·XMF 검토 자료 등)는 null, 형식이 맞는데 내용이 틀리면 예외. */
export function parseReviewedTimetable(
  text: string,
): ReviewedTimetableFile | null {
  const lines = text.replace(/\r/g, '').split('\n');
  if (lines[0]?.trim() !== `# format=${REVIEWED_TIMETABLE_FORMAT}`) return null;
  const meta = new Map<string, string>();
  const images = new Map<
    string,
    { imageUrl: string; imageSha256: string; rows: number }
  >();
  let index = 1;
  for (; index < lines.length && lines[index].startsWith('# '); index++) {
    const match = /^# ([a-zA-Z]+)=(.+)$/.exec(lines[index]);
    if (!match) throw new Error(`판독본 머리글 형식 오류: ${lines[index]}`);
    const [, key, value] = match;
    if (key === 'image') {
      const [date, imageUrl, imageSha256, rows, extra] = value.split(' ');
      if (
        extra !== undefined ||
        !validDate(date) ||
        !HTTPS.test(imageUrl ?? '') ||
        !/^[0-9a-f]{64}$/.test(imageSha256 ?? '') ||
        !/^[1-9]\d?$/.test(rows ?? '') ||
        images.has(date)
      )
        throw new Error(`판독본 이미지 정보 오류: ${lines[index]}`);
      images.set(date, { imageUrl, imageSha256, rows: Number(rows) });
    } else if (meta.has(key)) {
      throw new Error(`판독본 머리글 중복: ${key}`);
    } else meta.set(key, value.trim());
  }
  const festivalSourceUrl = meta.get('festivalSourceUrl') ?? '';
  const sourcePageUrl = meta.get('sourcePageUrl') ?? '';
  if (!HTTPS.test(festivalSourceUrl) || !HTTPS.test(sourcePageUrl))
    throw new Error('판독본 축제·출처 URL이 올바르지 않습니다.');
  if (!images.size) throw new Error('판독본에 원본 이미지 정보가 없습니다.');
  if (lines[index] !== HEADER)
    throw new Error('판독본 열 형식이 올바르지 않습니다.');
  const byDate = new Map<string, CrawlTimetableSet[]>();
  for (const line of lines.slice(index + 1)) {
    if (!line.trim()) continue;
    const [date, stageName, start, end, artist, extra] = line.split('\t');
    if (
      extra !== undefined ||
      !images.has(date) ||
      !stageName?.trim() ||
      stageName.length > 100 ||
      !TIME.test(start ?? '') ||
      start >= '24:00' ||
      !(TIME.test(end ?? '') || end === '') ||
      (end !== '' && end <= start) ||
      !artist?.trim() ||
      // 자동 발행이 60자를 넘는 이름을 보류하므로 여기서 먼저 막는다.
      artist.length > 60
    )
      throw new Error(`판독본 공연 형식 오류: ${line}`);
    byDate.set(date, [
      ...(byDate.get(date) ?? []),
      {
        artist: artist.trim(),
        date,
        stageName: stageName.trim(),
        startsAt: kstTime(date, start),
        endsAt: end ? kstTime(date, end) : null,
      },
    ]);
  }
  const days = [...images].map(([date, image]) => {
    const sets = byDate.get(date) ?? [];
    if (sets.length !== image.rows)
      throw new Error(
        `${date}: 판독본 공연 ${sets.length}건이 원본 표기 ${image.rows}건과 다릅니다.`,
      );
    return {
      date,
      imageUrl: image.imageUrl,
      imageSha256: image.imageSha256,
      contentHash: createHash('sha256')
        .update(JSON.stringify([festivalSourceUrl, sourcePageUrl, image, sets]))
        .digest('hex'),
      sets,
    };
  });
  if ([...byDate.keys()].some((date) => !images.has(date)))
    throw new Error('판독본에 원본 이미지가 없는 날짜가 있습니다.');
  return { festivalSourceUrl, sourcePageUrl, days };
}
