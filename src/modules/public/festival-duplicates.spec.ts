import type { DiscoverySummary } from './crawl-catalog';
import {
  duplicateCandidates,
  eventBaseName,
  mergeAliasedSummaries,
} from './festival-duplicates';

const summary = (
  id: string,
  name: string,
  firstDate: string,
  lastDate: string,
  venue: string,
  url: string,
  extra: Partial<DiscoverySummary> = {},
): DiscoverySummary => ({
  id,
  name,
  venue,
  firstDate,
  lastDate,
  packVersion: 0,
  flagsEnabled: false,
  thumbUrl: null,
  ticketLinks: [{ label: '멜론티켓', url }],
  status: 'discovered',
  sourceUrl: url,
  sourceUrls: [url],
  sortAt: `${firstDate}T00:00:00+09:00`,
  ...extra,
});

const melon = (id: number) =>
  `https://ticket.melon.com/performance/index.htm?prodId=${id}`;

describe('mergeAliasedSummaries', () => {
  it('moves the Hero Rock general ticket links, sources and photos to the canonical entry', () => {
    const canonical = summary(
      'fst_b671aed7598b2e50',
      '(얼리버드&일반1차)2026 히어로 락 페스티벌 - 인천',
      '2026-12-18',
      '2026-12-20',
      '송도컨벤시아',
      melon(214033),
      { artists: [{ name: 'QWER' }, { name: 'Sable Hills' }] },
    );
    const general = summary(
      'fst_e16965e1733d5d83',
      '2026 히어로 락 페스티벌 - 인천 (일반티켓)',
      '2026-12-18',
      '2026-12-20',
      '송도컨벤시아',
      melon(214275),
      {
        artists: [
          { name: 'Sable Hills', imageUrl: '/api/v1/festivals/images/a.webp' },
          { name: 'YB' },
        ],
      },
    );
    mergeAliasedSummaries([canonical, general]);
    expect(canonical.ticketLinks.map((link) => link.url)).toEqual([
      melon(214033),
      melon(214275),
    ]);
    expect(canonical.sourceUrls).toEqual([melon(214033), melon(214275)]);
    expect(canonical.artists).toEqual([
      { name: 'QWER' },
      { name: 'Sable Hills', imageUrl: '/api/v1/festivals/images/a.webp' },
      { name: 'YB' },
    ]);
    expect(general.ticketLinks).toHaveLength(1);
  });

  it('does not add the English detail of a product already linked', () => {
    const canonical = summary(
      'fst_c39663182b10a105',
      'COUNTDOWN FANTASY 2026-2027',
      '2026-12-31',
      '2027-01-01',
      'KINTEX',
      'https://ticket.yes24.com/Perf/60590',
    );
    const english = summary(
      'fst_546789e480f1630f',
      'COUNTDOWN FANTASY 2026-2027',
      '2026-12-31',
      '2027-01-01',
      'KINTEX',
      'https://ticket.yes24.com/English/Perf/60590',
    );
    mergeAliasedSummaries([canonical, english]);
    expect(canonical.ticketLinks).toHaveLength(1);
    expect(canonical.sourceUrls).toContain(
      'https://ticket.yes24.com/English/Perf/60590',
    );
  });

  it('leaves entries without a canonical entry in the list untouched', () => {
    const general = summary(
      'fst_e16965e1733d5d83',
      '2026 히어로 락 페스티벌 - 인천 (일반티켓)',
      '2026-12-18',
      '2026-12-20',
      '송도컨벤시아',
      melon(214275),
    );
    mergeAliasedSummaries([general]);
    expect(general.sourceUrls).toEqual([melon(214275)]);
  });
});

describe('duplicate festival candidates', () => {
  it.each([
    [
      'COUNTDOWN FANTASY 2026-2027 - Priority Entry',
      'COUNTDOWN FANTASY 2026-2027',
    ],
    [
      'Anime X Game Festival 2026 1일권(일요일)',
      'Anime X Game Festival 2026 3일권',
    ],
    ['Anime X Game Festival 2026 - RED STAGE 1', 'Anime X Game Festival 2026'],
  ])('treats %s as the same event as %s', (a, b) => {
    expect(eventBaseName(a)).toBe(eventBaseName(b));
  });

  it('keeps numbered concerts of a series apart', () => {
    expect(eventBaseName('The 6th Incheon Early Music Festival II')).not.toBe(
      eventBaseName('The 6th Incheon Early Music Festival III'),
    );
  });

  it('proposes the longer entry as canonical and grades venue agreement', () => {
    const candidates = duplicateCandidates([
      summary(
        'fst_a',
        'Rock Fest 2027 1일권(토요일)',
        '2027-05-01',
        '2027-05-01',
        '킨텍스 제2전시장',
        melon(1),
      ),
      summary(
        'fst_b',
        'Rock Fest 2027 2일권',
        '2027-05-01',
        '2027-05-02',
        '킨텍스 제2전시장 9홀',
        melon(2),
      ),
      summary(
        'fst_c',
        'Rock Fest 2027',
        '2027-05-02',
        '2027-05-02',
        '송도컨벤시아',
        melon(3),
      ),
      summary(
        'fst_d',
        'Other Fest',
        '2027-05-01',
        '2027-05-01',
        '킨텍스',
        melon(4),
      ),
    ]);
    expect(
      candidates.map((c) => [c.canonicalId, c.duplicateId, c.confidence]),
    ).toEqual([
      ['fst_b', 'fst_a', 'high'],
      ['fst_b', 'fst_c', 'review'],
    ]);
  });

  it('skips pairs already linked by an alias', () => {
    expect(
      duplicateCandidates([
        summary(
          'fst_b671aed7598b2e50',
          '(얼리버드&일반1차)2026 히어로 락 페스티벌 - 인천',
          '2026-12-18',
          '2026-12-20',
          '송도컨벤시아',
          melon(214033),
        ),
        summary(
          'fst_e16965e1733d5d83',
          '2026 히어로 락 페스티벌 - 인천 (일반티켓)',
          '2026-12-18',
          '2026-12-20',
          '송도컨벤시아',
          melon(214275),
        ),
      ]),
    ).toEqual([]);
  });
});
