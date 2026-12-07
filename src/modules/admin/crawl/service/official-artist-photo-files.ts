/**
 * 서버 수집기가 읽을 수 없는 공식 채널(공식 인스타그램 등)에만 있는 출연진 공식 사진.
 * 사람이 공식 게시물을 열어 아티스트를 대조한 뒤 원본 파일과 출처를 저장소에 둔다.
 *
 * # format=festicore-official-artist-photo-files-v1
 * festivalSourceUrl\tartistName\tfile\tofficialSourceUrl\tevidence
 * file은 이 TSV와 같은 폴더의 artist-photos/ 아래 파일 이름이다(jpg·png·webp).
 */
export const OFFICIAL_ARTIST_PHOTO_FILES_FORMAT =
  'festicore-official-artist-photo-files-v1';
const HEADER =
  'festivalSourceUrl\tartistName\tfile\tofficialSourceUrl\tevidence';
const FESTIVAL_HOSTS = [
  'ticket.melon.com',
  'ticket.yes24.com',
  'nol.yanolja.com',
  'world.nol.com',
  'mintpaper.co.kr',
];
const FILE = /^[a-z0-9][a-z0-9-]{0,80}\.(jpe?g|png|webp)$/;

export interface OfficialArtistPhotoFile {
  festivalSourceUrl: string;
  artistName: string;
  file: string;
  officialSourceUrl: string;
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
export function parseOfficialArtistPhotoFiles(
  text: string,
): OfficialArtistPhotoFile[] | null {
  const lines = text.replace(/\r/g, '').split('\n');
  if (lines[0]?.trim() !== `# format=${OFFICIAL_ARTIST_PHOTO_FILES_FORMAT}`)
    return null;
  let index = 1;
  while (index < lines.length && lines[index].startsWith('# ')) index++;
  if (lines[index] !== HEADER)
    throw new Error('공식 사진 파일 목록 열 형식이 올바르지 않습니다.');
  const rows: OfficialArtistPhotoFile[] = [];
  const seen = new Set<string>();
  for (const line of lines.slice(index + 1)) {
    if (!line.trim()) continue;
    const [festival, artistName, file, official, evidence, extra] =
      line.split('\t');
    const festivalSourceUrl = httpsUrl(festival ?? '', FESTIVAL_HOSTS);
    const officialSourceUrl = httpsUrl(official ?? '');
    const key = `${festivalSourceUrl}\u0000${artistName?.trim()}`;
    if (
      extra !== undefined ||
      !festivalSourceUrl ||
      !officialSourceUrl ||
      officialSourceUrl.length > 2048 ||
      !artistName?.trim() ||
      artistName.length > 160 ||
      !FILE.test(file ?? '') ||
      !evidence?.trim() ||
      seen.has(key)
    )
      throw new Error(`공식 사진 파일 목록 형식 오류: ${line}`);
    seen.add(key);
    rows.push({
      festivalSourceUrl,
      artistName: artistName.trim(),
      file,
      officialSourceUrl,
      evidence: evidence.trim(),
    });
  }
  return rows;
}
