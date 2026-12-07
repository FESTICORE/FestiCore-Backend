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
