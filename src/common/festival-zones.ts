type Zone = Record<string, unknown>;

function record(value: unknown): value is Zone {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const DEFAULT_ZONE_PREFIXES = ['zon_stage_', 'zon_default_'] as const;

/** 운영자가 그린 존이 아니라 무대 · 공용 장소로 만든 기본 존인지. 기본 존은 지도 좌표가 없다. */
export function isDefaultZoneId(id: unknown): boolean {
  return (
    typeof id === 'string' &&
    DEFAULT_ZONE_PREFIXES.some((prefix) => id.startsWith(prefix))
  );
}

/** 무대가 없어도 고를 수 있는 공용 장소. */
const COMMON_ZONES: readonly { id: string; name: string; kind: string }[] = [
  { id: 'zon_default_entrance', name: '입구 근처', kind: '편의' },
  { id: 'zon_default_food', name: '푸드존', kind: '편의' },
  { id: 'zon_default_rest', name: '휴식 공간', kind: '편의' },
];

/**
 * 깃발 · 크루가 고를 수 있는 축제 존. 운영자가 그린 존이 있으면 그대로 쓰고,
 * 없으면 무대("<무대> 앞")와 공용 장소로 기본 존을 만들어 위치를 고르지 못하는 일이 없게 한다.
 * 기본 존은 지도 좌표가 없어 존 지도 버전에는 넣지 않는다.
 */
export function festivalZones(pack: unknown): Zone[] {
  if (!record(pack)) return [];
  const drawn = Array.isArray(pack.zones) ? pack.zones.filter(record) : [];
  if (drawn.length > 0) return drawn;
  const stages = Array.isArray(pack.stages) ? pack.stages.filter(record) : [];
  const stageZones = stages
    .filter(
      (stage) =>
        typeof stage.id === 'string' &&
        typeof stage.name === 'string' &&
        stage.name.trim() !== '',
    )
    .map((stage) => ({
      id: `zon_stage_${String(stage.id)}`,
      name: `${String(stage.name).trim()} 앞`,
      kind: '무대 앞',
    }));
  return [...stageZones, ...COMMON_ZONES].map((zone, index) => ({
    ...zone,
    order: index + 1,
  }));
}

/** `zoneId`가 축제 존(기본 존 포함)에 있는지. */
export function hasFestivalZone(pack: unknown, zoneId: unknown): boolean {
  return festivalZones(pack).some((zone) => zone.id === zoneId);
}
