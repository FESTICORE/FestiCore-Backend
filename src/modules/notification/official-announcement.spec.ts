import type { InstagramMedia } from './instagram-graph.client';
import { announcementKind } from './official-announcement';
import { OfficialNewsService } from './official-news.service';
import { officialAccounts } from '../../../scripts/festival-official-accounts.cjs';

describe('announcementKind', () => {
  it.each([
    ['2026 히어로 락 페스티벌의 최종 타임테이블을 공개합니다', 'timetable'],
    ['CDF 2026-2027 TIME TABLE', 'timetable'],
    ['[2026 대구힙합페스티벌 1차 라인업 공개 - EK]', 'lineup'],
    ['터치드 출연 취소 안내', 'schedule_change'],
    ['원웨이 페스티벌 개최 연기 안내', 'schedule_change'],
    ['The festival has been cancelled', 'schedule_change'],
  ])('%s → %s', (caption, kind) => {
    expect(announcementKind(caption)).toBe(kind);
  });

  it('ignores ordinary posts', () => {
    expect(announcementKind('셔틀버스 탑승 위치 안내')).toBeNull();
    expect(announcementKind(null)).toBeNull();
  });
});

describe('official accounts', () => {
  it('registers dedicated Instagram accounts only for found festivals', () => {
    expect(officialAccounts('fst_b671aed7598b2e50')?.instagram).toBe(
      'https://www.instagram.com/herorockfestival/',
    );
    expect(officialAccounts('fst_80fde043a9149e30')).toBeNull();
  });
});

describe('OfficialNewsService announcements', () => {
  const now = new Date('2026-12-07T03:00:00.000Z');

  function setup() {
    const query = jest.fn<Promise<unknown>, [string, unknown[]?]>();
    query.mockResolvedValue([]);
    const managerQuery = jest.fn<Promise<unknown>, [string, unknown[]?]>(
      (sql) =>
        Promise.resolve(
          sql.includes('FROM "admin_festivals"')
            ? [{ instagramUrl: 'https://www.instagram.com/herorockfestival/' }]
            : [],
        ),
    );
    const transaction = jest.fn(
      (work: (manager: { query: typeof managerQuery }) => Promise<unknown>) =>
        work({ query: managerQuery }),
    );
    const recentMedia = jest.fn<Promise<InstagramMedia[]>, [string]>();
    const service = new OfficialNewsService(
      { query, transaction } as never,
      { recentMedia, isConfigured: () => true } as never,
    );
    return { service, query, managerQuery, recentMedia };
  }

  it('polls festivals whose timetable is unpublished by eventPeriod', async () => {
    const { service, query } = setup();
    query.mockResolvedValueOnce([
      {
        festivalId: 'hero',
        instagramUrl: 'https://www.instagram.com/herorockfestival/',
        days: [],
        eventPeriod: { firstDate: '2026-12-18', lastDate: '2026-12-20' },
        feedUsername: null,
        seededAt: null,
      },
      {
        festivalId: 'later',
        instagramUrl: 'https://www.instagram.com/worlddjfestival/',
        days: [],
        eventPeriod: { firstDate: '2027-06-12', lastDate: '2027-06-13' },
        feedUsername: null,
        seededAt: null,
      },
    ]);
    expect((await service.targets(now)).map((row) => row.festivalId)).toEqual([
      'hero',
    ]);
  });

  it('records announcements even from the first baseline fetch', async () => {
    const { service, managerQuery, recentMedia } = setup();
    recentMedia.mockResolvedValue([
      {
        id: '1',
        caption: '히어로 락 페스티벌의 최종 타임테이블을 공개합니다',
        media_type: 'CAROUSEL_ALBUM',
        permalink: 'https://www.instagram.com/p/1/',
        timestamp: '2026-12-06T09:00:00+0000',
        children: {
          data: [
            { media_type: 'IMAGE', media_url: 'https://cdn.example/1.jpg' },
          ],
        },
      },
      {
        id: '2',
        caption: '셔틀버스 안내',
        media_type: 'IMAGE',
        media_url: 'https://cdn.example/2.jpg',
        permalink: 'https://www.instagram.com/p/2/',
        timestamp: '2026-12-05T09:00:00+0000',
      },
    ]);
    await service.refresh(
      {
        festivalId: 'fst_b671aed7598b2e50',
        instagramUrl: 'https://www.instagram.com/herorockfestival/',
        days: [],
        feedUsername: null,
        seededAt: null,
      },
      now,
    );
    const inserts = managerQuery.mock.calls.filter(([sql]) =>
      sql.includes('INSERT INTO "official_announcements"'),
    );
    expect(inserts).toHaveLength(1);
    expect(inserts[0][1]).toEqual([
      'fst_b671aed7598b2e50',
      '1',
      'timetable',
      '히어로 락 페스티벌의 최종 타임테이블을 공개합니다',
      'https://cdn.example/1.jpg',
      'https://www.instagram.com/p/1/',
      new Date('2026-12-06T09:00:00+0000'),
      now,
    ]);
  });
});
