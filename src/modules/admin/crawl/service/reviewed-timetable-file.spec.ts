import { readFileSync } from 'fs';
import { resolve } from 'path';
import { artistNameKeys } from '../../../../common/artist-name';
import { buildDraft } from '../../../../../scripts/publish-stage-festivals.cjs';
import { parseReviewedTimetable } from './reviewed-timetable-file';

const hero = readFileSync(
  resolve('.spec/data/hero-rock-incheon-2026-timetable.tsv'),
  'utf8',
);

describe('parseReviewedTimetable', () => {
  it('reads the Hero Rock official timetable into three verified days', () => {
    const file = parseReviewedTimetable(hero)!;
    expect(file.festivalSourceUrl).toBe(
      'https://ticket.melon.com/performance/index.htm?prodId=214033',
    );
    expect(file.days.map((day) => [day.date, day.sets.length])).toEqual([
      ['2026-12-18', 16],
      ['2026-12-19', 16],
      ['2026-12-20', 17],
    ]);
    expect(file.days[0].sets).toContainEqual({
      artist: '부활',
      date: '2026-12-18',
      stageName: 'CONDITION x HERO STAGE',
      startsAt: '2026-12-18T21:30:00+09:00',
      endsAt: '2026-12-18T22:20:00+09:00',
    });
    expect(
      new Set(file.days.flatMap((day) => day.sets.map((s) => s.stageName))),
    ).toEqual(new Set(['CONDITION x HERO STAGE', 'MOONBEAR x HERO STAGE']));
    expect(JSON.stringify(file)).not.toContain('터치드');
  });

  it('keeps the same content hash for the same file', () => {
    expect(parseReviewedTimetable(hero)!.days[0].contentHash).toBe(
      parseReviewedTimetable(hero)!.days[0].contentHash,
    );
  });

  it('ignores review data in other formats', () => {
    expect(
      parseReviewedTimetable(
        readFileSync(resolve('.spec/data/xmf-2026-timetable.tsv'), 'utf8'),
      ),
    ).toBeNull();
  });

  it('rejects a day whose row count differs from the official image', () => {
    const broken = hero.replace(
      /^2026-12-20\tCONDITION x HERO STAGE\t21:10\t22:00\t국카스텐\n/m,
      '',
    );
    expect(broken).not.toBe(hero);
    expect(() => parseReviewedTimetable(broken)).toThrow(
      '2026-12-20: 판독본 공연 16건이 원본 표기 17건과 다릅니다.',
    );
  });

  it('rejects an end before the start and a date without an image', () => {
    expect(() =>
      parseReviewedTimetable(
        hero.replace('\t21:30\t22:20\t부활', '\t21:30\t21:00\t부활'),
      ),
    ).toThrow('판독본 공연 형식 오류');
    expect(() =>
      parseReviewedTimetable(
        `${hero}2026-12-21\tCONDITION x HERO STAGE\t12:00\t12:30\t가짜\n`,
      ),
    ).toThrow('판독본 공연 형식 오류');
  });

  it('rejects an artist name automatic publication would hold back', () => {
    const named = (length: number) =>
      hero.replace(
        '\t21:30\t22:20\t부활',
        `\t21:30\t22:20\t${'가'.repeat(length)}`,
      );
    expect(() => parseReviewedTimetable(named(60))).not.toThrow();
    expect(() => parseReviewedTimetable(named(61))).toThrow(
      '판독본 공연 형식 오류',
    );
  });
});

describe('reviewed timetable through automatic publication', () => {
  it('builds a complete two-stage pack timetable from the verified days', () => {
    const file = parseReviewedTimetable(hero)!;
    const draft = buildDraft(
      {
        id: 'fst_b671aed7598b2e50',
        name: '(얼리버드&일반1차)2026 히어로 락 페스티벌 - 인천',
        venue: '송도컨벤시아',
        firstDate: '2026-12-18',
        lastDate: '2026-12-20',
        sourceUrl: file.festivalSourceUrl,
        ticketLinks: [],
        artists: [],
        timetable: file.days.flatMap((day) =>
          day.sets.map((set, index) => ({
            id: `${day.date}-${index}`,
            ...set,
            imageUrl: null,
            sourceUrl: file.sourcePageUrl,
            sourceImageUrl: null,
            verifiedAt: '2026-12-07T00:00:00.000Z',
          })),
        ),
      },
      false,
    ) as unknown as {
      days: unknown[];
      stages: { name: string }[];
      sets: unknown[];
    };
    expect(typeof draft).toBe('object');
    expect(draft.days).toHaveLength(3);
    expect(draft.stages.map((stage) => stage.name).sort()).toEqual([
      'CONDITION x HERO STAGE',
      'MOONBEAR x HERO STAGE',
    ]);
    expect(draft.sets).toHaveLength(49);
  });
});

describe('Hero Rock timetable names match the Melon lineup photos', () => {
  it.each([
    ['can’t be blue'],
    ['Adios Audio'],
    ['Galaxy Express (갤럭시 익스프레스)'],
    ['서울 전자 음악단'],
  ])('links the official card to the Melon artist %s', (melonName) => {
    const names = parseReviewedTimetable(hero)!.days.flatMap((day) =>
      day.sets.map((set) => set.artist),
    );
    const melonKeys = new Set(artistNameKeys(melonName));
    expect(
      names.some((name) =>
        artistNameKeys(name).some((key) => melonKeys.has(key)),
      ),
    ).toBe(true);
  });
});

describe('Countdown Fantasy overnight timetable', () => {
  const cdf = readFileSync(
    resolve('.spec/data/countdown-fantasy-2026-2027-timetable.tsv'),
    'utf8',
  );

  it('reads 24:00 and later as the next day while keeping the set date', () => {
    const file = parseReviewedTimetable(cdf)!;
    expect(file.days.map((day) => [day.date, day.sets.length])).toEqual([
      ['2026-12-31', 24],
      ['2027-01-01', 7],
    ]);
    expect(file.days[0].sets).toContainEqual({
      artist: '혁오',
      date: '2026-12-31',
      stageName: 'STATION STARDUST',
      startsAt: '2026-12-31T23:20:00+09:00',
      endsAt: '2027-01-01T00:20:00+09:00',
    });
    expect(file.days[1].sets).toContainEqual({
      artist: 'DJ Funkin Cat',
      date: '2027-01-01',
      stageName: 'WHITEMOON LOUNGE',
      startsAt: '2027-01-01T04:00:00+09:00',
      endsAt: '2027-01-01T05:00:00+09:00',
    });
  });

  it('still rejects an overnight end before the start and hours past 29', () => {
    expect(() =>
      parseReviewedTimetable(
        cdf.replace('\t23:20\t24:20\t혁오', '\t24:20\t23:20\t혁오'),
      ),
    ).toThrow('판독본 공연 형식 오류');
    expect(() =>
      parseReviewedTimetable(
        cdf.replace('\t23:20\t24:20\t혁오', '\t23:20\t30:20\t혁오'),
      ),
    ).toThrow('판독본 공연 형식 오류');
    expect(() =>
      parseReviewedTimetable(
        cdf.replace('\t00:50\t01:40\t실리카겔', '\t24:50\t25:40\t실리카겔'),
      ),
    ).toThrow('판독본 공연 형식 오류');
  });

  it('builds a two-day, three-stage pack timetable for automatic publication', () => {
    const file = parseReviewedTimetable(cdf)!;
    const draft = buildDraft(
      {
        id: 'fst_c39663182b10a105',
        name: 'COUNTDOWN FANTASY 2026-2027',
        venue: '킨텍스',
        firstDate: '2026-12-31',
        lastDate: '2027-01-01',
        sourceUrl: file.festivalSourceUrl,
        ticketLinks: [],
        artists: [],
        timetable: file.days.flatMap((day) =>
          day.sets.map((set, index) => ({
            id: `${day.date}-${index}`,
            ...set,
            imageUrl: null,
            sourceUrl: file.sourcePageUrl,
            sourceImageUrl: null,
            verifiedAt: '2026-12-09T00:00:00.000Z',
          })),
        ),
      },
      false,
    ) as unknown as {
      days: { date: string; startsAt: string; endsAt: string }[];
      stages: { name: string }[];
      sets: unknown[];
    };
    expect(typeof draft).toBe('object');
    expect(draft.days.map((day) => day.date)).toEqual([
      '2026-12-31',
      '2027-01-01',
    ]);
    expect(draft.stages.map((stage) => stage.name).sort()).toEqual([
      'STATION STARDUST',
      'VIVID PLANET 27',
      'WHITEMOON LOUNGE',
    ]);
    expect(draft.sets).toHaveLength(31);
  });
});

describe('Daegu Hiphop Festival timetable', () => {
  it('reads both official days with the stated set lengths', () => {
    const file = parseReviewedTimetable(
      readFileSync(
        resolve('.spec/data/daegu-hiphop-2026-timetable.tsv'),
        'utf8',
      ),
    )!;
    expect(file.days.map((day) => [day.date, day.sets.length])).toEqual([
      ['2026-12-25', 17],
      ['2026-12-26', 16],
    ]);
    expect(file.days[1].sets).toContainEqual({
      artist: '식케이 (Sik-K)',
      date: '2026-12-26',
      stageName: 'EXCO 동관',
      startsAt: '2026-12-26T21:20:00+09:00',
      endsAt: '2026-12-26T22:20:00+09:00',
    });
  });

  it('passes the automatic publication rules', () => {
    const file = parseReviewedTimetable(
      readFileSync(
        resolve('.spec/data/daegu-hiphop-2026-timetable.tsv'),
        'utf8',
      ),
    )!;
    const draft = buildDraft(
      {
        id: 'fst_6fdcc4a6be32df3a',
        name: '2026 대구힙합페스티벌',
        venue: '대구 엑스코(EXCO) 동관 4, 5홀',
        firstDate: '2026-12-25',
        lastDate: '2026-12-26',
        sourceUrl: file.festivalSourceUrl,
        ticketLinks: [],
        artists: [],
        timetable: file.days.flatMap((day) =>
          day.sets.map((set, index) => ({
            id: `${day.date}-${index}`,
            ...set,
            imageUrl: null,
            sourceUrl: file.sourcePageUrl,
            sourceImageUrl: null,
            verifiedAt: '2026-12-22T00:00:00.000Z',
          })),
        ),
      },
      false,
    );
    expect(draft).toMatchObject({ days: [{}, {}], stages: [{}] });
    expect((draft as unknown as { sets: unknown[] }).sets).toHaveLength(33);
  });
});
