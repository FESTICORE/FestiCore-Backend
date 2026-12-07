import { AdminFestivalController } from './admin-festival.controller';
import { AdminFestivalService } from './admin-festival.service';

describe('automatic publication of admin designations', () => {
  const id = 'fst_80fde043a9149e30';
  const sourceUrl =
    'https://ticket.melon.com/performance/index.htm?prodId=213769';
  const source = {
    name: '공개 수집 카탈로그',
    url: sourceUrl,
    verifiedAt: '2026-11-01T05:50:29Z',
  };
  const published = {
    id,
    name: '원웨이 페스티벌 2026',
    venue: '킨텍스',
    timezone: 'Asia/Seoul',
    eventPeriod: { firstDate: '2026-12-26', lastDate: '2026-12-27' },
    days: [],
    thumbUrl: null,
    ticketLinks: [],
    flagsEnabled: false,
    stages: [],
    sets: [],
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
    timetableStatus: 'unpublished',
    artists: [{ name: '소향' }, { name: '마커스워십' }],
  };

  function publish(
    draft: Record<string, unknown>,
    current: Record<string, unknown> = published,
  ) {
    const row = { id, draft, published: current, publishedVersion: 5 };
    const service = new AdminFestivalService(
      {} as never,
      {} as never,
      {
        transaction: (callback: (manager: unknown) => Promise<unknown>) =>
          callback({
            query: jest.fn().mockResolvedValue([{ id }]),
            getRepository: () => ({
              findOne: jest.fn().mockResolvedValue(row),
            }),
          }),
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
      .mockResolvedValue({ packVersion: 6 });
    internals.writePublication = write;
    return {
      write,
      result: service.publishCrawled(
        {
          id,
          name: '원웨이 페스티벌 2026',
          venue: '킨텍스',
          firstDate: '2026-12-26',
          lastDate: '2026-12-27',
          sourceUrl,
          ticketLinks: [],
          artists: [{ name: '소향' }, { name: '마커스워십' }],
        },
        null,
      ),
    };
  }

  it('publishes a new pack version when the draft gains a designation', async () => {
    const { write, result } = publish({
      ...published,
      eventStatus: 'postponed',
      excludedArtists: ['마커스워십'],
    });
    await expect(result).resolves.toEqual({ packVersion: 6, changed: true });
    const document = write.mock.calls[0][2] as Record<string, unknown>;
    expect(document).toMatchObject({
      eventStatus: 'postponed',
      excludedArtists: ['마커스워십'],
      artists: [{ name: '소향' }],
    });
  });

  it('removes a designation cleared from the draft', async () => {
    const { write, result } = publish(published, {
      ...published,
      eventStatus: 'postponed',
    });
    await expect(result).resolves.toEqual({ packVersion: 6, changed: true });
    expect(write.mock.calls[0][2]).not.toHaveProperty('eventStatus');
  });

  it('does not republish when nothing changed', async () => {
    const { write, result } = publish(published);
    await expect(result).resolves.toEqual({ packVersion: 5, changed: false });
    expect(write).not.toHaveBeenCalled();
  });

  it('asks for automatic publication only after a designation patch', async () => {
    const service = { patch: jest.fn().mockResolvedValue({ draftVersion: 2 }) };
    const autoPublish = { requestAfterCrawl: jest.fn() };
    const controller = new AdminFestivalController(
      service as never,
      autoPublish as never,
    );
    const request = { admin: { id: 'admin' } } as never;
    await controller.patch(id, { venue: '킨텍스 2' }, '"d1"', request);
    expect(autoPublish.requestAfterCrawl).not.toHaveBeenCalled();
    await controller.patch(id, { eventStatus: 'postponed' }, '"d2"', request);
    await controller.patch(id, { excludedArtists: null }, '"d3"', request);
    expect(autoPublish.requestAfterCrawl).toHaveBeenCalledTimes(2);
  });
});
