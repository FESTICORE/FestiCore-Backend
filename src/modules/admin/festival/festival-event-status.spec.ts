import { AdminFestivalService } from './admin-festival.service';
import { mergeDraft, validateDraft } from './festival-validation';

describe('eventStatus draft field', () => {
  const base = {
    name: '원웨이 페스티벌 2026',
    venue: '킨텍스',
    timezone: 'Asia/Seoul',
    eventPeriod: { firstDate: '2026-12-26', lastDate: '2026-12-27' },
    days: [],
  };
  const error = 'eventStatus: scheduled·postponed·cancelled 중 하나';

  it('can be patched and cleared with JSON merge patch', () => {
    const patched = mergeDraft(base, { eventStatus: 'postponed' });
    expect(patched.eventStatus).toBe('postponed');
    expect(mergeDraft(patched, { eventStatus: null })).not.toHaveProperty(
      'eventStatus',
    );
  });

  it('accepts only known statuses', () => {
    for (const eventStatus of ['scheduled', 'postponed', 'cancelled'])
      expect(validateDraft({ ...base, eventStatus })).not.toContain(error);
    for (const eventStatus of ['delayed', '', 1])
      expect(validateDraft({ ...base, eventStatus })).toContain(error);
  });
});

describe('automatic publication keeps eventStatus', () => {
  it('does not revert a postponed festival on the hourly crawl', async () => {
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
      eventStatus: 'postponed',
    };
    const row = { id, draft: published, published, publishedVersion: 4 };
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
    const write = jest.fn();
    internals.writePublication = write;
    await expect(
      service.publishCrawled(
        {
          id,
          name: '원웨이 페스티벌 2026',
          venue: '킨텍스',
          firstDate: '2026-12-26',
          lastDate: '2026-12-27',
          sourceUrl,
          ticketLinks: [],
        },
        null,
      ),
    ).resolves.toEqual({ packVersion: 4, changed: false });
    expect(write).not.toHaveBeenCalled();
    expect(row.published.eventStatus).toBe('postponed');
  });
});
