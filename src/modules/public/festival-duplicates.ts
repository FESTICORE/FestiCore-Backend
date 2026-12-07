import { canonicalFestivalId } from '../../../scripts/festival-aliases.cjs';
import type { DiscoverySummary } from './crawl-catalog';

const MAX_TICKET_LINKS = 5;
const MAX_ARTISTS = 80;

/** 같은 상품의 언어별 주소(`/English/`·`/en/`)는 같은 예매 링크로 본다. */
function ticketKey(url: string): string {
  return url.toLowerCase().replace(/\/(english|en)(?=\/)/, '');
}

/**
 * 별칭 항목(예매처·티켓 종류별 중복)의 출처·예매처·출연진·포스터를 대표 항목에 합친다.
 * 대표 항목이 목록에 있을 때만 합치고, 별칭 항목 자체는 그대로 둔다(목록·상세에서는 별칭 규칙으로 숨긴다).
 */
export function mergeAliasedSummaries(summaries: DiscoverySummary[]): void {
  const byId = new Map(summaries.map((summary) => [summary.id, summary]));
  for (const alias of summaries) {
    const canonicalId = canonicalFestivalId(alias.id);
    if (canonicalId === alias.id) continue;
    const target = byId.get(canonicalId);
    if (!target) continue;
    for (const url of alias.sourceUrls)
      if (!target.sourceUrls.includes(url)) target.sourceUrls.push(url);
    for (const link of alias.ticketLinks)
      if (
        target.ticketLinks.length < MAX_TICKET_LINKS &&
        !target.ticketLinks.some(
          (known) => ticketKey(known.url) === ticketKey(link.url),
        )
      )
        target.ticketLinks.push({ ...link });
    if (alias.artists?.length) {
      const merged = new Map(
        (target.artists ?? []).map((artist) => [artist.name, artist]),
      );
      for (const artist of alias.artists) {
        const current = merged.get(artist.name);
        if (current) {
          if (!current.imageUrl && artist.imageUrl)
            current.imageUrl = artist.imageUrl;
          if (!current.sourceUrl && artist.sourceUrl)
            current.sourceUrl = artist.sourceUrl;
          if (!current.profileUrl && artist.profileUrl)
            current.profileUrl = artist.profileUrl;
        } else if (merged.size < MAX_ARTISTS) merged.set(artist.name, artist);
      }
      target.artists = [...merged.values()];
    }
    if (!target.posterUrl && alias.posterUrl)
      target.posterUrl = alias.posterUrl;
    if (!target.thumbUrl && alias.thumbUrl) target.thumbUrl = alias.thumbUrl;
    if (!target.location && alias.location) target.location = alias.location;
    if (!target.officialInstagramUrl && alias.officialInstagramUrl)
      target.officialInstagramUrl = alias.officialInstagramUrl;
  }
}

/** 티켓 종류·괄호 표기를 뺀 행사 이름. */
export function eventBaseName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[([{<（【][^)\]}>）】]*[)\]}>）】]/g, ' ')
    .replace(
      /얼리버드|일반\s*\d*차?|일반|티켓|\d+\s*일권|[월화수목금토일]요일|priority\s*entry|early\s*bird|general|vip|day\s*\d+|red\s*stage\s*\d*|\d+차/g,
      ' ',
    )
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function venueKey(venue: string): string {
  return venue
    .toLowerCase()
    .replace(/[([（][^)）]*[)）]/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .slice(0, 6);
}

function overlaps(a: DiscoverySummary, b: DiscoverySummary): boolean {
  return !(a.lastDate < b.firstDate || b.lastDate < a.firstDate);
}

export interface DuplicateCandidate {
  canonicalId: string;
  duplicateId: string;
  canonicalName: string;
  duplicateName: string;
  confidence: 'high' | 'review';
  reason: string;
}

/**
 * 별칭으로 묶지 않은 중복 후보. 행사 이름(티켓 종류 제외)이 같고 기간이 겹치면 후보다.
 * 장소 앞부분까지 같으면 high, 아니면 review. 대표는 기간이 넓은 쪽, 같으면 ID가 앞선 쪽이다.
 */
export function duplicateCandidates(
  summaries: DiscoverySummary[],
): DuplicateCandidate[] {
  const open = summaries.filter(
    (summary) => canonicalFestivalId(summary.id) === summary.id,
  );
  const result: DuplicateCandidate[] = [];
  for (let i = 0; i < open.length; i++)
    for (let j = i + 1; j < open.length; j++) {
      const a = open[i];
      const b = open[j];
      const base = eventBaseName(a.name);
      if (base.length < 4 || base !== eventBaseName(b.name) || !overlaps(a, b))
        continue;
      const days = (s: DiscoverySummary) =>
        Date.parse(s.lastDate) - Date.parse(s.firstDate);
      const aFirst =
        days(a) !== days(b)
          ? days(a) > days(b)
          : a.firstDate !== b.firstDate
            ? a.firstDate < b.firstDate
            : a.id < b.id;
      const [canonical, duplicate] = aFirst ? [a, b] : [b, a];
      const sameVenue = venueKey(a.venue) === venueKey(b.venue);
      result.push({
        canonicalId: canonical.id,
        duplicateId: duplicate.id,
        canonicalName: canonical.name,
        duplicateName: duplicate.name,
        confidence: sameVenue ? 'high' : 'review',
        reason: `이름 '${base}'·기간 겹침${sameVenue ? '·장소 같음' : '·장소 다름'}`,
      });
    }
  return result;
}
