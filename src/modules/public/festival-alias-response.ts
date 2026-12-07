import { canonicalFestivalId } from '../../../scripts/festival-aliases.cjs';

/**
 * 별칭 ID(같은 행사의 다른 예매 항목)로 요청하면 대표 축제 내용을 주되 `id`·`festivalId`는 요청한 ID로 돌려준다.
 * 앱은 상세·팩·라이브·공식 소식에서 응답 ID가 요청 ID와 같을 때만 받으므로, 이전 목록에 남은 별칭 항목도 열린다.
 */
export function withRequestedFestivalId<T>(
  document: T,
  requestedId: string,
): T {
  if (
    !document ||
    typeof document !== 'object' ||
    canonicalFestivalId(requestedId) === requestedId
  )
    return document;
  const record = document as Record<string, unknown>;
  const canonical = canonicalFestivalId(requestedId);
  const result = { ...record };
  let changed = false;
  for (const key of ['id', 'festivalId'])
    if (result[key] === canonical) {
      result[key] = requestedId;
      changed = true;
    }
  return changed ? (result as T) : document;
}
