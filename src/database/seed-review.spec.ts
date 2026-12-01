import type { DataSource, EntityManager } from 'typeorm';
import { AdminFestival } from '../modules/admin/festival/festival.entity';
import { User } from '../modules/auth/entity/user.entity';
import { Crew, CrewMember } from '../modules/crews/crew.entity';
import { Flag, FlagBearer } from '../modules/flags/flag.entity';
import {
  assertReviewTarget,
  parseReviewArgs,
  REVIEW_CREW,
  REVIEW_CREW_OWNER_ID,
  REVIEW_FLAG,
  REVIEW_FLAG_OWNER_ID,
  seedReview,
} from './seed-review';

type Row = Record<string, unknown>;

const KEYS = new Map<unknown, string[]>([
  [AdminFestival, ['id']],
  [User, ['id']],
  [Flag, ['id']],
  [FlagBearer, ['id']],
  [Crew, ['id']],
  [CrewMember, ['crewId', 'userId']],
]);

/** 트랜잭션 없이 엔티티별 행만 들고 있는 가짜 저장소. save는 기본 키로 덮어쓴다. */
function fakeDb(rows: Map<unknown, Row[]>) {
  let sequence = 0;
  const matches = (row: Row, where: Row) =>
    Object.entries(where).every(([key, value]) => row[key] === value);
  const manager = {
    getRepository: (entity: unknown) => {
      const table = rows.get(entity) ?? [];
      rows.set(entity, table);
      const keys = KEYS.get(entity) as string[];
      return {
        findOne: ({ where }: { where: Row }) =>
          Promise.resolve(table.find((row) => matches(row, where)) ?? null),
        find: ({ where }: { where: Row | Row[] }) =>
          Promise.resolve(
            table.filter((row) =>
              (Array.isArray(where) ? where : [where]).some((w) =>
                matches(row, w),
              ),
            ),
          ),
        count: ({ where }: { where: Row }) =>
          Promise.resolve(table.filter((row) => matches(row, where)).length),
        create: (value: Row) => ({ ...value }),
        save: (value: Row) => {
          const saved: Row = {
            ...value,
            ...(keys[0] === 'id' && !value.id
              ? { id: `generated-${++sequence}` }
              : {}),
          };
          const index = table.findIndex((row) =>
            keys.every((key) => row[key] === saved[key]),
          );
          if (index >= 0) table[index] = { ...table[index], ...saved };
          else table.push(saved);
          return Promise.resolve(saved);
        },
      };
    },
  } as unknown as EntityManager;
  const snapshot = () =>
    JSON.stringify(
      [...rows].map(([entity, table]) => [KEYS.get(entity), table]),
    );
  const db = {
    // 실제 트랜잭션처럼 오류가 나면 행을 원래대로 되돌린다.
    transaction: async (work: (manager: EntityManager) => Promise<unknown>) => {
      const before = [...rows].map(
        ([entity, table]) =>
          [entity, table.map((row) => ({ ...row }))] as const,
      );
      try {
        return await work(manager);
      } catch (error) {
        for (const entity of rows.keys()) rows.set(entity, []);
        for (const [entity, table] of before) rows.set(entity, table);
        throw error;
      }
    },
  } as unknown as DataSource;
  return { db, snapshot };
}

const NOW = new Date('2026-12-01T03:00:00.000Z');
// 마지막 공연이 12/27 23:00(KST)에 끝나면 크루는 12/28 00:00(KST)에 보관된다.
const ARCHIVE_AT = '2026-12-27T15:00:00.000Z';

function festival(id: string, overrides: Row = {}): Row {
  return {
    id,
    published: {
      flagsEnabled: true,
      zones: [{ id: `${id}_z1` }, { id: `${id}_z2` }],
      sets: ['s1', 's2', 's3', 's4'].map((set) => ({ id: set })),
      days: [{ endsAt: '2026-12-27T14:00:00.000Z' }],
      ...overrides,
    },
  };
}

function setup(extra: Row[] = []) {
  const rows = new Map<unknown, Row[]>([
    [AdminFestival, [festival('fst_flag'), festival('fst_crew'), ...extra]],
  ]);
  return { rows, ...fakeDb(rows) };
}

const args = {
  apply: true,
  flagFestivalId: 'fst_flag',
  crewFestivalId: 'fst_crew',
};

describe('심사용 데이터 시드', () => {
  it('develop·production만 허용하고 production은 --allow-production이 필요하다', () => {
    expect(() => assertReviewTarget({}, ['--apply'])).toThrow(
      'develop 또는 production',
    );
    expect(() =>
      assertReviewTarget({ RAILWAY_ENVIRONMENT_NAME: 'staging' }, []),
    ).toThrow('develop 또는 production');
    expect(() =>
      assertReviewTarget({ RAILWAY_ENVIRONMENT_NAME: 'production' }, [
        '--apply',
      ]),
    ).toThrow('--allow-production');
    expect(() =>
      assertReviewTarget({ RAILWAY_ENVIRONMENT_NAME: 'production' }, [
        '--apply',
        '--allow-production',
      ]),
    ).not.toThrow();
    expect(() =>
      assertReviewTarget({ RAILWAY_ENVIRONMENT_NAME: 'develop' }, []),
    ).not.toThrow();
  });

  it('두 축제 인자가 필수이고 --apply가 없으면 dry-run이다', () => {
    expect(() => parseReviewArgs(['--crew-festival', 'fst_c'])).toThrow(
      '--flag-festival',
    );
    expect(() =>
      parseReviewArgs(['--flag-festival', 'fst_f', '--crew-festival']),
    ).toThrow('--crew-festival');
    expect(
      parseReviewArgs(['--flag-festival', 'fst_f', '--crew-festival', 'fst_c']),
    ).toEqual({
      apply: false,
      flagFestivalId: 'fst_f',
      crewFestivalId: 'fst_c',
    });
  });

  it('사용자·깃발·크루를 넣고 다시 실행해도 같은 상태다', async () => {
    const { rows, db, snapshot } = setup();
    const syncMany = jest.fn().mockResolvedValue(['fst_flag']);

    const first = await seedReview(db, { syncMany }, args, NOW);
    const afterFirst = snapshot();
    const second = await seedReview(db, { syncMany }, args, NOW);

    expect(snapshot()).toBe(afterFirst);
    expect(first.flag.existed).toBe(false);
    expect(second.flag.existed).toBe(true);
    expect(rows.get(User)).toHaveLength(2);
    expect(rows.get(User)?.[0]).toMatchObject({
      provider: 'review',
      providerId: 'review-flag-owner',
      nickname: 'FestiCore Review',
      oauthRefreshToken: null,
    });
    expect(rows.get(Flag)).toHaveLength(1);
    expect(rows.get(Flag)?.[0]).toMatchObject({
      id: REVIEW_FLAG.id,
      festivalId: 'fst_flag',
      name: 'FestiCore Review',
      tags: ['newbie'],
      visibility: 'public',
      status: 'active',
      homeZoneId: 'fst_flag_z1',
      zoneId: 'fst_flag_z1',
      plan: ['s1', 's2', 's3'],
      ownerId: REVIEW_FLAG_OWNER_ID,
    });
    expect([...String(rows.get(Flag)?.[0].bio)].length).toBeLessThanOrEqual(60);
    expect(rows.get(FlagBearer)).toHaveLength(1);
    expect(rows.get(FlagBearer)?.[0]).toMatchObject({
      flagId: REVIEW_FLAG.id,
      userId: REVIEW_FLAG_OWNER_ID,
      isOwner: true,
    });
    expect(rows.get(Crew)).toHaveLength(1);
    expect(rows.get(CrewMember)).toHaveLength(1);
    expect(rows.get(CrewMember)?.[0]).toMatchObject({
      crewId: REVIEW_CREW.id,
      userId: REVIEW_CREW_OWNER_ID,
      festivalId: 'fst_crew',
    });
    expect(syncMany).toHaveBeenCalledWith(
      [REVIEW_FLAG.id],
      expect.anything(),
      undefined,
    );
  });

  it('초대 만료는 축제의 크루 보관 시각이고 코드는 초대 알파벳 6자다', async () => {
    const { rows, db } = setup();
    const result = await seedReview(
      db,
      { syncMany: jest.fn().mockResolvedValue([]) },
      args,
      NOW,
    );

    expect(result.crew.inviteExpiresAt.toISOString()).toBe(ARCHIVE_AT);
    expect(rows.get(Crew)?.[0]).toMatchObject({
      inviteCode: '234567',
      inviteExpiresAt: new Date(ARCHIVE_AT),
      ownerId: REVIEW_CREW_OWNER_ID,
      archivedAt: null,
    });
    expect(REVIEW_CREW.inviteCode).toMatch(
      /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/,
    );
    // CrewService 제한: 크루 이름·닉네임 12자.
    expect([...REVIEW_CREW.name].length).toBeLessThanOrEqual(12);
    expect([...REVIEW_CREW.memberNickname].length).toBeLessThanOrEqual(12);
  });

  it('dry-run은 같은 검사를 하되 아무것도 쓰지 않는다', async () => {
    const { rows, db } = setup();

    const result = await seedReview(
      db,
      { syncMany: jest.fn().mockResolvedValue(['fst_flag']) },
      { ...args, apply: false },
      NOW,
    );

    expect(result.mode).toBe('dry-run');
    expect(result.flag.existed).toBe(false);
    expect(rows.get(User) ?? []).toHaveLength(0);
    expect(rows.get(Flag) ?? []).toHaveLength(0);
    expect(rows.get(Crew) ?? []).toHaveLength(0);
  });

  it('초대 코드를 다른 크루가 쓰고 있으면 실패하고 아무것도 남기지 않는다', async () => {
    const { rows, db } = setup();
    rows.set(Crew, [
      { id: 'flg_real', festivalId: 'fst_crew', inviteCode: '234567' },
    ]);

    await expect(
      seedReview(db, { syncMany: jest.fn().mockResolvedValue([]) }, args, NOW),
    ).rejects.toThrow('다른 크루가 심사용 초대 코드를 쓰고 있습니다: 234567');
    expect(rows.get(User)).toEqual([]);
    expect(rows.get(Flag)).toEqual([]);
  });

  it('같은 축제에 같은 이름의 다른 깃발이 있으면 실패한다', async () => {
    const { rows, db } = setup();
    rows.set(Flag, [
      { id: 'flg_real', festivalId: 'fst_flag', name: 'FestiCore Review' },
    ]);

    await expect(
      seedReview(db, { syncMany: jest.fn() }, args, NOW),
    ).rejects.toThrow('같은 이름의 깃발이 이미 있습니다: FestiCore Review');
  });

  it('이미 크루가 보관되는 축제와 발행되지 않은 축제는 거절한다', async () => {
    const ended = setup();
    await expect(
      seedReview(
        ended.db,
        { syncMany: jest.fn().mockResolvedValue([]) },
        args,
        new Date('2026-12-28T00:00:00.000Z'),
      ),
    ).rejects.toThrow('이미 크루가 보관되는 축제');

    const missing = setup();
    await expect(
      seedReview(
        missing.db,
        { syncMany: jest.fn().mockResolvedValue([]) },
        { ...args, crewFestivalId: 'fst_none' },
        NOW,
      ),
    ).rejects.toThrow('발행된 축제를 찾지 못했습니다: fst_none');
  });
});
