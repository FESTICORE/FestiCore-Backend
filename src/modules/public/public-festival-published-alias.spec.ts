import { publicFestivalTestDataSource } from '../../../test/public-festival-test-data-source';
import type { DiscoverySummary } from './crawl-catalog';
import { PublicFestivalService } from './public-festival.service';

describe('published-only alias entries', () => {
  const melon = (id: number) =>
    `https://ticket.melon.com/performance/index.htm?prodId=${id}`;

  it('adds the Hero Rock general ticket link from its published pack to the canonical entry', async () => {
    const canonical: DiscoverySummary = {
      id: 'fst_b671aed7598b2e50',
      name: '(얼리버드&일반1차)2026 히어로 락 페스티벌 - 인천',
      venue: '송도컨벤시아',
      firstDate: '2026-12-18',
      lastDate: '2026-12-20',
      packVersion: 0,
      flagsEnabled: false,
      thumbUrl: null,
      ticketLinks: [{ label: '멜론티켓', url: melon(214033) }],
      status: 'discovered',
      sourceUrl: melon(214033),
      sourceUrls: [melon(214033)],
      sortAt: '2026-12-18T00:00:00+09:00',
      artists: [{ name: 'QWER' }],
    };
    const query = jest
      .fn()
      .mockImplementation((sql: string, params?: unknown[]) =>
        sql.includes('FROM admin_festivals') &&
        (params?.[0] as string[]).includes('fst_e16965e1733d5d83')
          ? [
              {
                id: 'fst_e16965e1733d5d83',
                published: {
                  name: '2026 히어로 락 페스티벌 - 인천 (일반티켓)',
                  venue: '송도컨벤시아',
                  source: { name: '공개 수집 카탈로그', url: melon(214275) },
                  ticketLinks: [{ label: '멜론티켓', url: melon(214275) }],
                  artists: [
                    {
                      name: 'Sable Hills',
                      imageUrl: '/api/v1/festivals/images/x.webp',
                    },
                  ],
                },
              },
            ]
          : [],
      );
    const service = new PublicFestivalService(
      {} as never,
      {} as never,
      publicFestivalTestDataSource(query) as never,
      {} as never,
    );
    jest
      .spyOn(
        service as unknown as {
          unmergedDiscoveryCatalog: () => Promise<DiscoverySummary[]>;
        },
        'unmergedDiscoveryCatalog',
      )
      .mockResolvedValue([canonical]);
    const [entry] = await service.crawlCandidates();
    expect(entry.ticketLinks.map((link) => link.url)).toEqual([
      melon(214033),
      melon(214275),
    ]);
    expect(entry.sourceUrls).toEqual([melon(214033), melon(214275)]);
    expect(entry.artists).toEqual([{ name: 'QWER' }, { name: 'Sable Hills' }]);
  });

  it('does not query published packs when no alias is missing', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const service = new PublicFestivalService(
      {} as never,
      {} as never,
      publicFestivalTestDataSource(query) as never,
      {} as never,
    );
    jest
      .spyOn(
        service as unknown as {
          unmergedDiscoveryCatalog: () => Promise<DiscoverySummary[]>;
        },
        'unmergedDiscoveryCatalog',
      )
      .mockResolvedValue([]);
    await service.crawlCandidates();
    expect(
      query.mock.calls.some(([sql]) =>
        String(sql).includes('FROM admin_festivals'),
      ),
    ).toBe(false);
  });
});
