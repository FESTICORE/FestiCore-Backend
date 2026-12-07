/**
 * 대조를 마친 출연진 공식 사진 출처(`# format=festicore-official-artist-photos-v1` TSV).
 * 각 행은 공식 페이지(소속사·공식 홈페이지)와 그 페이지 안의 사진 경로 조각(imageHint)이다.
 * 사진 자체는 저장하지 않고, 수집기가 매일 페이지에서 경로를 다시 찾아 검증한 뒤 저장한다.
 *
 * festivalSourceUrl\tartistName\tpageUrl\timageHint\tevidence
 */
export const OFFICIAL_ARTIST_PHOTOS_FORMAT =
  'festicore-official-artist-photos-v1';
const HEADER = 'festivalSourceUrl\tartistName\tpageUrl\timageHint\tevidence';
const FESTIVAL_HOSTS = [
  'ticket.melon.com',
  'ticket.yes24.com',
  'nol.yanolja.com',
  'world.nol.com',
  'mintpaper.co.kr',
];

export interface OfficialArtistPhoto {
  festivalSourceUrl: string;
  artistName: string;
  pageUrl: string;
  imageHint: string;
  evidence: string;
}

function httpsUrl(value: string, hosts?: string[]): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:') return null;
    if (hosts && !hosts.includes(url.hostname)) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** 다른 형식이면 null, 형식이 맞는데 행이 틀리면 예외. */
export function parseOfficialArtistPhotos(
  text: string,
): OfficialArtistPhoto[] | null {
  const lines = text.replace(/\r/g, '').split('\n');
  if (lines[0]?.trim() !== `# format=${OFFICIAL_ARTIST_PHOTOS_FORMAT}`)
    return null;
  let index = 1;
  while (index < lines.length && lines[index].startsWith('# ')) index++;
  if (lines[index] !== HEADER)
    throw new Error('공식 사진 출처 열 형식이 올바르지 않습니다.');
  const rows: OfficialArtistPhoto[] = [];
  const seen = new Set<string>();
  for (const line of lines.slice(index + 1)) {
    if (!line.trim()) continue;
    const [festival, artistName, page, imageHint, evidence, extra] =
      line.split('\t');
    const festivalSourceUrl = httpsUrl(festival ?? '', FESTIVAL_HOSTS);
    const pageUrl = httpsUrl(page ?? '');
    const key = `${festivalSourceUrl}\u0000${artistName?.trim()}`;
    if (
      extra !== undefined ||
      !festivalSourceUrl ||
      !pageUrl ||
      !artistName?.trim() ||
      artistName.length > 160 ||
      !imageHint ||
      imageHint.length < 8 ||
      imageHint.length > 120 ||
      /[\s<>"']/.test(imageHint) ||
      !evidence?.trim() ||
      seen.has(key)
    )
      throw new Error(`공식 사진 출처 형식 오류: ${line}`);
    seen.add(key);
    rows.push({
      festivalSourceUrl,
      artistName: artistName.trim(),
      pageUrl,
      imageHint,
      evidence: evidence.trim(),
    });
  }
  return rows;
}
