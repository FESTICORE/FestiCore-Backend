import { publicFestivalTestDataSource } from '../../../test/public-festival-test-data-source';
import { PublicFestivalService } from './public-festival.service';

describe('PublicFestivalService eventStatus', () => {
  const now = new Date('2026-12-07T00:00:00Z');
  const published = (id: string, eventStatus?: unknown) => ({
    id,
    publishedVersion: 1,
    published: {
      id,
      name: '축제',
      venue: '킨텍스',
      days: [],
      sets: [],
      stages: [],
      eventPeriod: { firstDate: '2026-12-26', lastDate: '2026-12-27' },
      timetableStatus: 'unpublished',
      ...(eventStatus === undefined ? {} : { eventStatus }),
    },
  });

  it('lists the stored status and falls back to scheduled', async () => {
    const builder = {
      where: jest.fn().mockReturnThis(),
      andWhere: jest.fn().mockReturnThis(),
      orderBy: jest.fn().mockReturnThis(),
      addOrderBy: jest.fn().mockReturnThis(),
      take: jest.fn().mockReturnThis(),
      getMany: jest
        .fn()
        .mockResolvedValue([
          published('fst_a', 'postponed'),
          published('fst_b', 'cancelled'),
          published('fst_c', 'unknown'),
          published('fst_d'),
        ]),
    };
    const service = new PublicFestivalService(
      { createQueryBuilder: () => builder } as never,
      {} as never,
      publicFestivalTestDataSource(jest.fn().mockResolvedValue([])) as never,
      {} as never,
    );
    const internals = service as unknown as {
      discoveryCatalog: () => Promise<object[]>;
      attachStoredImages: () => Promise<unknown>;
    };
    jest.spyOn(internals, 'discoveryCatalog').mockResolvedValue([]);
    jest.spyOn(internals, 'attachStoredImages').mockResolvedValue(new Map());
    const { items } = await service.list(undefined, '20', now);
    expect(
      items.map((item) => [item.id, item.status, item.eventStatus]),
    ).toEqual([
      ['fst_a', 'upcoming', 'postponed'],
      ['fst_b', 'upcoming', 'cancelled'],
      ['fst_c', 'upcoming', 'scheduled'],
      ['fst_d', 'upcoming', 'scheduled'],
    ]);
  });
});
