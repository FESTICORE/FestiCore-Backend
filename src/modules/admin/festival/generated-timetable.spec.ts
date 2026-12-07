import { AdminFestivalService } from './admin-festival.service';
import { generatedTimetableReason } from './generated-timetable';

const at = (date: string, time: string) => `${date}T${time}:00+09:00`;
const set = (
  stageId: string,
  artist: string,
  date: string,
  start: string,
  end: string,
) => ({
  stageId,
  artist,
  startsAt: at(date, start),
  endsAt: at(date, end),
});

// 운영 히어로 락 인천 2026-12-18의 앞 세 공연과 같은 모양(57~58분 연속).
const evenDay = [
  set('stg_main', '심아일랜드', '2026-12-18', '10:30', '11:28'),
  set('stg_main', '더 픽스', '2026-12-18', '11:28', '12:25'),
  set('stg_main', '롤링쿼츠', '2026-12-18', '12:25', '13:22'),
];

describe('generatedTimetableReason', () => {
  it('flags single-stage back-to-back sets of equal length', () => {
    expect(generatedTimetableReason(evenDay)).toBe(
      '단일 무대 균등 분할 시간표',
    );
  });

  it('flags whole-day sets named only by day', () => {
    expect(
      generatedTimetableReason([
        set('s', 'World DJ Festival 1일차', '2027-06-12', '14:00', '22:00'),
        set('s', 'World DJ Festival 2일차', '2027-06-13', '14:00', '22:00'),
      ]),
    ).toBe('공연 이름이 날짜 표시뿐인 종일 공연');
  });

  it('does not treat the artist DAY6 or short sets as day labels', () => {
    expect(
      generatedTimetableReason([
        set('stg_main', 'DAY6', '2026-10-18', '20:00', '21:30'),
      ]),
    ).toBeNull();
    expect(
      generatedTimetableReason([
        set('stg_main', 'Day 1', '2026-10-18', '20:00', '21:30'),
      ]),
    ).toBeNull();
  });

  it('keeps official timetables with changeover gaps', () => {
    expect(
      generatedTimetableReason([
        set('stg_main', 'A', '2026-10-17', '12:00', '12:40'),
        set('stg_main', 'B', '2026-10-17', '13:00', '13:40'),
        set('stg_main', 'C', '2026-10-17', '14:00', '14:40'),
      ]),
    ).toBeNull();
  });

  it('keeps multi-stage or uneven timetables', () => {
    expect(
      generatedTimetableReason([
        ...evenDay,
        set('club', 'D', '2026-12-18', '12:00', '12:30'),
      ]),
    ).toBeNull();
    expect(
      generatedTimetableReason([
        set('stg_main', 'A', '2026-10-17', '12:00', '12:30'),
        set('stg_main', 'B', '2026-10-17', '12:30', '13:30'),
        set('stg_main', 'C', '2026-10-17', '13:30', '14:00'),
      ]),
    ).toBeNull();
  });

  it('keeps a festival when only some days look evenly split', () => {
    expect(
      generatedTimetableReason([
        ...evenDay,
        set('stg_main', 'A', '2026-12-19', '12:00', '12:40'),
        set('stg_main', 'B', '2026-12-19', '13:00', '14:30'),
      ]),
    ).toBeNull();
  });

  it('ignores empty or malformed sets', () => {
    expect(generatedTimetableReason([])).toBeNull();
    expect(generatedTimetableReason(undefined)).toBeNull();
    expect(
      generatedTimetableReason([{ stageId: 'main', artist: 'A' }]),
    ).toBeNull();
  });
});

describe('automatic publication of generated timetables', () => {
  const id = 'fst_0123456789abcdef';
  const sourceUrl = 'https://ticket.melon.com/performance/index.htm?prodId=1';
  const source = {
    name: '공개 수집 카탈로그',
    url: sourceUrl,
    verifiedAt: '2026-11-01T05:50:26Z',
  };
  const published = {
    id,
    name: '록 페스티벌',
    venue: '송도컨벤시아',
    timezone: 'Asia/Seoul',
    eventPeriod: { firstDate: '2026-12-18', lastDate: '2026-12-18' },
    days: [
      {
        date: '2026-12-18',
        startsAt: at('2026-12-18', '10:30'),
        endsAt: at('2026-12-18', '13:22'),
      },
    ],
    thumbUrl: null,
    ticketLinks: [],
    flagsEnabled: false,
    stages: [
      { id: 'stg_main', name: '송도컨벤시아', order: 1, color: '#FF5A1F' },
    ],
    sets: evenDay,
    zones: [],
    flags: [],
    directions: {
      shuttle: null,
      transit: null,
      parking: null,
      memo: null,
      lastShuttleAt: null,
      lastTrainAt: null,
      mapLinks: { naver: null, kakao: null },
      location: null,
      source,
    },
    checklist: [],
    rules: [],
    mapImageUrl: null,
    mapAspect: null,
    mapStages: [],
    source,
  };

  function publish(previous: Record<string, unknown>, lastDate = '2026-12-18') {
    const row = {
      id,
      draft: previous,
      published: previous,
      publishedVersion: 3,
    };
    const findOne = jest.fn().mockResolvedValue(row);
    const query = jest.fn().mockResolvedValue([{ id }]);
    const service = new AdminFestivalService(
      {} as never,
      {} as never,
      {
        transaction: (callback: (manager: unknown) => Promise<unknown>) =>
          callback({ query, getRepository: () => ({ findOne }) }),
      } as never,
      {} as never,
      { invalidatePack: jest.fn() } as never,
      {} as never,
      {} as never,
    );
    const internals = service as unknown as Record<string, unknown>;
    internals.refreshDraftImages = jest.fn();
    const write = jest
      .fn<Promise<{ packVersion: number }>, [unknown, unknown, unknown]>()
      .mockResolvedValue({ packVersion: 4 });
    internals.writePublication = write;
    return {
      write,
      result: service.publishCrawled(
        {
          id,
          name: '록 페스티벌',
          venue: '송도컨벤시아',
          firstDate: '2026-12-18',
          lastDate,
          sourceUrl,
          ticketLinks: [],
        },
        null,
      ),
    };
  }

  it('replaces a retained generated timetable with an unpublished one', async () => {
    const { write, result } = publish(
      {
        ...published,
        mapStages: [{ stageId: 'stg_main', x: 0.1, y: 0.1, w: 0.2 }],
      },
      '2026-12-19',
    );
    await expect(result).resolves.toEqual({ packVersion: 4, changed: true });
    const document = write.mock.calls[0][2] as Record<string, unknown>;
    expect(document).toMatchObject({
      days: [],
      stages: [],
      sets: [],
      timetableStatus: 'unpublished',
      mapStages: [],
      eventPeriod: { firstDate: '2026-12-18', lastDate: '2026-12-19' },
    });
  });

  it('keeps a retained timetable that does not look generated', async () => {
    const sets = [
      set('stg_main', 'A', '2026-12-18', '10:30', '11:10'),
      set('stg_main', 'B', '2026-12-18', '11:30', '12:10'),
      set('stg_main', 'C', '2026-12-18', '12:30', '13:10'),
    ];
    const { write, result } = publish({ ...published, sets });
    await expect(result).resolves.toEqual({ packVersion: 3, changed: false });
    expect(write).not.toHaveBeenCalled();
  });
});
