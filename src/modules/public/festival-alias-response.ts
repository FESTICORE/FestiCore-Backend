import { canonicalFestivalId } from '../../../scripts/festival-aliases.cjs';

/**
 * 별칭 ID(같은 행사의 다른 예매 항목)로 요청하면 대표 축제 내용을 주되 `id`는 요청한 ID로 돌려준다.
 * 앱은 응답 `id`가 요청 ID와 같을 때만 문서를 받으므로, 이전 목록에 남은 별칭 항목도 열린다.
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
  if (record.id !== canonicalFestivalId(requestedId)) return document;
  return { ...record, id: requestedId } as T;
}
