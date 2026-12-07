import { AdminFestivalService } from './admin-festival.service';
import { withoutExcludedArtists } from './artist-exclusions';
import { mergeDraft, validateDraft } from './festival-validation';

describe('withoutExcludedArtists', () => {
  it('removes excluded artists by any name key from artists and sets', () => {
    const document = {
      excludedArtists: ['터치드'],
      artists: [{ name: '터치드(TOUCHED)' }, { name: 'QWER' }],
      sets: [
        { artist: 'TOUCHED', stageId: 'stg_main' },
        { artist: 'QWER', stageId: 'stg_main' },
      ],
    };
    expect(withoutExcludedArtists(document)).toEqual({
      ...document,
      artists: [{ name: 'QWER' }],
      sets: [{ artist: 'QWER', stageId: 'stg_main' }],
    });
  });

  it('returns the same document when nothing is excluded', () => {
    const document = { artists: [{ name: 'QWER' }] };
    expect(withoutExcludedArtists(document)).toBe(document);
    const empty = { ...document, excludedArtists: [] };
    expect(withoutExcludedArtists(empty)).toBe(empty);
  });
});

describe('excludedArtists draft field', () => {
  const base = {
    name: '록 페스티벌',
    venue: '송도컨벤시아',
    timezone: 'Asia/Seoul',
    eventPeriod: { firstDate: '2026-12-18', lastDate: '2026-12-20' },
    days: [],
  };

  it('can be patched and removed with JSON merge patch', () => {
    const patched = mergeDraft(base, { excludedArtists: ['터치드'] });
    expect(patched.excludedArtists).toEqual(['터치드']);
    expect(mergeDraft(patched, { excludedArtists: null })).not.toHaveProperty(
      'excludedArtists',
    );
  });

  it('accepts up to 50 non-empty names of at most 60 characters', () => {
    const error = 'excludedArtists: 1..60자 이름 최대 50개';
    expect(
      validateDraft({ ...base, excludedArtists: ['터치드'] }),
    ).not.toContain(error);
    for (const excludedArtists of [
      '터치드',
      [' '],
      [1],
      ['가'.repeat(61)],
      Array.from({ length: 51 }, (_, i) => `팀${i}`),
    ])
      expect(validateDraft({ ...base, excludedArtists })).toContain(error);
  });
});

describe('automatic publication with excluded artists', () => {
  it('keeps an excluded artist out even when the crawl still lists it', async () => {
    const id = 'fst_0123456789abcdef';
    const sourceUrl =
      'https://ticket.melon.com/performance/index.htm?prodId=214033';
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
      eventPeriod: { firstDate: '2026-12-18', lastDate: '2026-12-20' },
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
      excludedArtists: ['터치드'],
      artists: [{ name: 'QWER' }],
    };
    const row = { id, draft: published, published, publishedVersion: 7 };
    const query = jest.fn().mockResolvedValue([{ id }]);
    const service = new AdminFestivalService(
      {} as never,
      {} as never,
      {
        transaction: (callback: (manager: unknown) => Promise<unknown>) =>
          callback({
            query,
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
          name: '록 페스티벌',
          venue: '송도컨벤시아',
          firstDate: '2026-12-18',
          lastDate: '2026-12-20',
          sourceUrl,
          ticketLinks: [],
          artists: [{ name: 'QWER' }, { name: '터치드(TOUCHED)' }],
        },
        null,
      ),
    ).resolves.toEqual({ packVersion: 7, changed: false });
    expect(write).not.toHaveBeenCalled();
  });
});
