import {
  festivalZones,
  hasFestivalZone,
  isDefaultZoneId,
} from './festival-zones';

describe('festivalZones', () => {
  it('운영자가 그린 존이 있으면 그대로 쓴다', () => {
    const zones = [{ id: 'zon_a', name: '무대 앞 왼쪽' }];
    expect(festivalZones({ zones, stages: [{ id: 's', name: 'S' }] })).toEqual(
      zones,
    );
  });

  it('존이 없으면 무대와 공용 장소로 기본 존을 만든다', () => {
    const zones = festivalZones({
      zones: [],
      stages: [
        { id: 'stg_1', name: 'LIVET STAGE' },
        { id: 'stg_2', name: ' ' },
      ],
    });
    expect(zones.map((zone) => zone.name)).toEqual([
      'LIVET STAGE 앞',
      '입구 근처',
      '푸드존',
      '휴식 공간',
    ]);
    expect(zones[0]).toMatchObject({ id: 'zon_stage_stg_1', order: 1 });
    expect(hasFestivalZone({ stages: [] }, 'zon_default_food')).toBe(true);
    expect(hasFestivalZone({ stages: [] }, 'zon_nope')).toBe(false);
  });

  it('팩이 아니면 빈 목록이다', () => {
    expect(festivalZones(null)).toEqual([]);
  });

  it('기본 존 ID만 기본 존으로 본다', () => {
    expect(isDefaultZoneId('zon_stage_stg_1')).toBe(true);
    expect(isDefaultZoneId('zon_default_food')).toBe(true);
    expect(isDefaultZoneId('zon_rivet_front_left')).toBe(false);
  });
});
