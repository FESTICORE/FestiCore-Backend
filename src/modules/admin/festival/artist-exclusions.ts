import { artistNameKeys } from '../../../common/artist-name';
import type { FestivalDocument } from './festival.entity';

/**
 * 관리자가 출연 취소로 지정한 아티스트(`excludedArtists`)를 발행본의 출연진과 공연에서 뺀다.
 * 수집 출처에 이름이 남아 있어도 공개하지 않기 위해 수동·자동 발행 모두 저장 직전에 적용한다.
 * 이름은 `터치드`와 `터치드(TOUCHED)`처럼 같은 아티스트 키면 같은 사람으로 본다.
 */
export function withoutExcludedArtists(
  document: FestivalDocument,
): FestivalDocument {
  const excluded = document.excludedArtists;
  if (!Array.isArray(excluded) || !excluded.length) return document;
  const keys = new Set(
    excluded
      .filter((name): name is string => typeof name === 'string')
      .flatMap((name) => artistNameKeys(name)),
  );
  // 문서 안에 '터치드(TOUCHED)'처럼 별칭이 함께 쓰이면 별칭 표기('TOUCHED')도 같이 뺀다.
  const names = [
    ...(Array.isArray(document.artists)
      ? (document.artists as { name?: unknown }[]).map((a) => a?.name)
      : []),
    ...(Array.isArray(document.sets)
      ? (document.sets as { artist?: unknown }[]).map((s) => s?.artist)
      : []),
  ];
  for (const name of names) {
    if (typeof name !== 'string') continue;
    const nameKeys = artistNameKeys(name);
    if (nameKeys.some((key) => keys.has(key)))
      nameKeys.forEach((key) => keys.add(key));
  }
  const kept = (name: unknown) =>
    typeof name !== 'string' ||
    !artistNameKeys(name).some((key) => keys.has(key));
  const result = { ...document };
  if (Array.isArray(document.artists))
    result.artists = (document.artists as { name?: unknown }[]).filter(
      (artist) => kept(artist?.name),
    );
  if (Array.isArray(document.sets))
    result.sets = (document.sets as { artist?: unknown }[]).filter((set) =>
      kept(set?.artist),
    );
  return result;
}
