import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { readdirSync } from 'fs';
import { join } from 'path';
import sharp from 'sharp';
import { DataSource } from 'typeorm';
import {
  AdminFestival,
  AdminFestivalVersion,
} from '../admin/festival/festival.entity';
import { AdminAuditService } from '../admin/audit/admin-audit.service';
import { User } from '../auth/entity/user.entity';
import { LiveActivityService } from '../notification/live-activity.service';
import { SocialNotificationService } from '../notification/social-notification.service';
import { CacheService } from '../redis/service/cache.service';
import { ImageStorageService } from '../storage/image-storage.service';
import { FlagClaimThrottleService } from './flag-claim-throttle.service';
import { FlagPackSyncService } from './flag-pack-sync.service';
import { SPLIT_FLAG_GROUPS_SQL } from './flag-rules';
import {
  Flag,
  FlagBearer,
  FlagBearerCode,
  FlagClaimAttempt,
  FlagFollow,
  FlagPin,
  FlagReport,
} from './flag.entity';
import { FlagsService } from './flags.service';

const url = process.env.LIVE_ACTIVITY_PG_URL;
const describePg = url ? describe : describe.skip;

describePg('깃발 묶음 (PostgreSQL)', () => {
  const database = `flag_group_test_${randomUUID().replaceAll('-', '')}`;
  const owner = randomUUID();
  const other = randomUUID();
  const images = {
    delete: jest.fn().mockResolvedValue(undefined),
    saveFlagPhoto: jest.fn().mockResolvedValue({
      photoKey: 'flags/y/1/photo.webp',
      thumbKey: 'flags/y/1/thumbnail.webp',
    }),
  };
  const record = jest.fn();
  let admin: DataSource;
  let db: DataSource;
  let service: FlagsService;

  const flags = () => db.getRepository(Flag);
  const groupOf = (groupId: string) =>
    flags().find({ where: { groupId }, order: { festivalId: 'ASC' } });
  const failure = (work: Promise<unknown>) =>
    work.then(
      () => {
        throw new Error('성공하면 안 됩니다.');
      },
      (error: { getStatus(): number; getResponse(): object }) => ({
        status: error.getStatus(),
        ...error.getResponse(),
      }),
    );
  const register = async (name: string, extra: string[] = [], user = owner) => {
    const result = (await service.register(user, randomUUID(), {
      festivalId: 'fst_0000000a',
      name,
      ...(extra.length ? { additionalFestivalIds: extra } : {}),
    })) as { flagId: string };
    return result.flagId;
  };
  const add = (id: string, festivalIds: string[], key = randomUUID()) =>
    service.addFestivals(id, owner, key, { festivalIds });

  beforeAll(async () => {
    admin = new DataSource({ type: 'postgres', url });
    await admin.initialize();
    await admin.query(`CREATE DATABASE "${database}"`);
    const target = new URL(url as string);
    target.pathname = `/${database}`;
    db = new DataSource({
      type: 'postgres',
      url: target.toString(),
      entities: [join(__dirname, '../**/*.entity.ts')],
      migrations: [join(__dirname, '../../database/migrations/!(*.spec).ts')],
    });
    await db.initialize();
    await db.runMigrations();

    // 팩 동기화가 검증을 통과해야 하는 발행 문서.
    const festival = (id: string, date: string, flagsEnabled = true) => {
      const document = {
        id,
        name: id,
        venue: 'Venue',
        timezone: 'Asia/Seoul',
        days: [
          {
            date,
            startsAt: `${date}T12:00:00+09:00`,
            endsAt: `${date}T22:00:00+09:00`,
          },
        ],
        flagsEnabled,
        stages: [{ id: 'stg_12345678', name: 'Main', order: 1 }],
        sets: [],
        zones: [],
        flags: [],
        checklist: [],
        rules: [],
        mapImageUrl: null,
        mapAspect: null,
        source: { name: 'Official', verifiedAt: '2026-11-18T12:00:00+09:00' },
      };
      return {
        id,
        draft: document,
        published: { ...document, packVersion: 1 },
        publishedVersion: 1,
      };
    };
    await db
      .getRepository(AdminFestival)
      .save([
        festival('fst_0000000a', '2099-01-01'),
        festival('fst_0000000b', '2099-02-01'),
        festival('fst_0000000c', '2099-03-01'),
        festival('fst_0000000d', '2020-01-01'),
        festival('fst_0000000e', '2099-04-01', false),
        { ...festival('fst_0000000f', '2099-05-01'), published: null },
      ] as unknown as AdminFestival[]);

    const cache = { invalidatePack: jest.fn().mockResolvedValue(undefined) };
    const quiet = {
      enqueueFestival: jest.fn().mockResolvedValue(undefined),
      enqueueUser: jest.fn().mockResolvedValue(undefined),
    };
    service = new FlagsService(
      db,
      { get: () => 'a-long-test-refresh-secret' } as unknown as ConfigService,
      db.getRepository(Flag),
      db.getRepository(FlagFollow),
      db.getRepository(FlagPin),
      db.getRepository(FlagBearer),
      db.getRepository(FlagBearerCode),
      db.getRepository(FlagClaimAttempt),
      {} as FlagClaimThrottleService,
      db.getRepository(FlagReport),
      db.getRepository(AdminFestival),
      db.getRepository(User),
      images as unknown as ImageStorageService,
      new FlagPackSyncService(db, cache as unknown as CacheService),
      { record } as unknown as AdminAuditService,
      {} as SocialNotificationService,
      quiet as unknown as LiveActivityService,
    );
    expect(db.getMetadata(AdminFestivalVersion)).toBeDefined();
  }, 120_000);

  beforeEach(async () => {
    images.delete.mockClear();
    await db.query(
      `TRUNCATE "flags", "flag_bearers", "flag_follows", "flag_pins", "flag_idempotency", "users" CASCADE`,
    );
    await db.query(
      `INSERT INTO "users" ("id", "nickname", "provider", "providerId")
       VALUES ($1, '원래', 'google', $3), ($2, '다른', 'google', $4)`,
      [owner, other, owner, other],
    );
  });

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      await admin.destroy();
    }
  });

  it('추가하면 같은 groupId의 새 행이 초기 상태로 생기고, 같은 키는 재생한다', async () => {
    const id = await register('깃발');
    await flags().update({ id }, { bio: '소개', followerCount: 3 });
    const key = randomUUID();
    const [first, second] = await Promise.all([
      add(id, ['fst_0000000c', 'fst_0000000b'], key),
      add(id, ['fst_0000000c', 'fst_0000000b'], key),
    ]);
    expect(second).toEqual(first);
    expect(first).toMatchObject({
      groupId: id,
      festivals: [
        { festivalId: 'fst_0000000a', flagId: id, startDate: '2099-01-01' },
        {
          festivalId: 'fst_0000000b',
          name: 'fst_0000000b',
          endDate: '2099-02-01',
        },
        { festivalId: 'fst_0000000c' },
      ],
    });
    const rows = await groupOf(id);
    expect(rows).toHaveLength(3);
    expect(rows[1]).toMatchObject({
      name: '깃발',
      bio: '소개',
      status: 'scheduled',
      followerCount: 0,
      ownerId: owner,
      plan: [],
    });
    expect(
      await db.getRepository(FlagBearer).count({ where: { userId: owner } }),
    ).toBe(3);
  });

  it('등록에서 함께 만들고, 하나라도 실패하면 전부 되돌린다', async () => {
    await expect(
      service.register(owner, randomUUID(), {
        festivalId: 'fst_0000000a',
        name: '깃발',
        additionalFestivalIds: ['fst_0000000b', 'fst_0000000d'],
      }),
    ).rejects.toMatchObject({ status: 410 });
    expect(await flags().count()).toBe(0);
    const id = await register('깃발', ['fst_0000000b']);
    expect(await groupOf(id)).toHaveLength(2);
  });

  it('추가 오류는 원인 festivalId를 알려 주고 아무것도 남기지 않는다', async () => {
    const id = await register('깃발');
    await service.register(other, randomUUID(), {
      festivalId: 'fst_0000000c',
      name: '깃발',
    });
    for (const [festivalId, status, code] of [
      ['fst_0000000c', 409, 'FLAG_NAME_TAKEN'],
      ['fst_0000000f', 404, 'NOT_FOUND'],
      ['fst_0000000e', 404, 'NOT_FOUND'],
      ['fst_0000000d', 410, 'FESTIVAL_ENDED'],
    ] as const) {
      expect(
        await failure(add(id, ['fst_0000000b', festivalId])),
      ).toMatchObject({
        status,
        code,
        festivalId,
      });
      expect(await groupOf(id)).toHaveLength(1);
    }
    expect(await failure(add(id, ['fst_0000000a']))).toMatchObject({
      code: 'BEARER_LIMIT',
      festivalId: 'fst_0000000a',
    });
  });

  it('원래 기수가 아니면 추가·제거·삭제를 거부한다', async () => {
    const id = await register('깃발', ['fst_0000000b']);
    await db
      .getRepository(FlagBearer)
      .save({ flagId: id, festivalId: 'fst_0000000a', userId: other });
    for (const work of [
      () =>
        service.addFestivals(id, other, randomUUID(), {
          festivalIds: ['fst_0000000c'],
        }),
      () => service.removeFestival(id, other, 'fst_0000000b'),
      () => service.deleteFlag(id, other),
    ])
      expect(await failure(work())).toMatchObject({ code: 'FLAG_NOT_OWNER' });
    expect(await groupOf(id)).toHaveLength(2);
  });

  it('프로필 수정은 묶음에 전파되고 이름이 겹치면 전체를 되돌린다', async () => {
    const id = await register('깃발', ['fst_0000000b']);
    await service.patch(id, owner, { name: '새 이름', bio: '새 소개' });
    expect((await groupOf(id)).map((row) => [row.name, row.bio])).toEqual([
      ['새 이름', '새 소개'],
      ['새 이름', '새 소개'],
    ]);
    await service.register(other, randomUUID(), {
      festivalId: 'fst_0000000b',
      name: '겹침',
    });
    expect(
      await failure(service.patch(id, owner, { name: '겹침' })),
    ).toMatchObject({ code: 'FLAG_NAME_TAKEN', festivalId: 'fst_0000000b' });
    expect((await groupOf(id)).map((row) => row.name)).toEqual([
      '새 이름',
      '새 이름',
    ]);
  });

  it('묶음이 둘 이상이면 공동 기수는 공통 프로필·사진을 못 바꾸고 계획은 바꾼다', async () => {
    const id = await register('깃발');
    await db
      .getRepository(FlagBearer)
      .save({ flagId: id, festivalId: 'fst_0000000a', userId: other });
    await service.patch(id, other, { bio: '하나일 때' });
    await add(id, ['fst_0000000b']);
    expect(
      await failure(service.patch(id, other, { bio: '거부' })),
    ).toMatchObject({ status: 403, code: 'FLAG_NOT_OWNER' });
    const png = await sharp({
      create: { width: 256, height: 256, channels: 3, background: '#000' },
    })
      .png()
      .toBuffer();
    expect(
      await failure(
        service.uploadPhoto(id, other, {
          buffer: png,
          mimetype: 'image/png',
        }),
      ),
    ).toMatchObject({ status: 403, code: 'FLAG_NOT_OWNER' });
    expect(images.delete).toHaveBeenCalledWith('flags/y/1/photo.webp');
    await service.patch(id, other, { planVisible: false });
    await service.patch(id, owner, { name: '원래 수정' });
    expect(
      (await groupOf(id)).map((row) => [row.name, row.bio, row.planVisible]),
    ).toEqual([
      ['원래 수정', '하나일 때', false],
      ['원래 수정', '하나일 때', true],
    ]);
  });

  it('동시에 고치고 추가해도 묶음 프로필이 갈라지지 않는다', async () => {
    const id = await register('깃발');
    await Promise.all([
      add(id, ['fst_0000000b', 'fst_0000000c']),
      service.patch(id, owner, { bio: '동시' }),
    ]);
    expect((await groupOf(id)).map((row) => row.bio)).toEqual([
      '동시',
      '동시',
      '동시',
    ]);
  });

  it('행 ID 순서가 반대인 두 묶음을 동시에 고쳐도 교착하지 않는다', async () => {
    const pairs = [
      { group: 'flg_1', user: owner, a: 'flg_1', b: 'flg_4' },
      { group: 'flg_3', user: other, a: 'flg_3', b: 'flg_2' },
    ];
    for (const { group, user, a, b } of pairs)
      for (const [id, festivalId] of [
        [a, 'fst_0000000a'],
        [b, 'fst_0000000b'],
      ]) {
        await flags().save(
          flags().create({
            id,
            groupId: group,
            festivalId,
            name: group,
            ownerId: user,
          }),
        );
        await db
          .getRepository(FlagBearer)
          .save({ flagId: id, festivalId, userId: user, isOwner: true });
      }
    for (let round = 0; round < 20; round++)
      await Promise.all(
        pairs.map(({ a, user }) =>
          service.patch(a, user, { bio: `소개 ${round}` }),
        ),
      );
  });

  it('제거는 사진 파일을 남기고, 마지막 하나는 거부하며, 삭제는 전부 지운다', async () => {
    const id = await register('깃발');
    await flags().update(
      { id },
      {
        photoKey: 'flags/x/1/photo.webp',
        thumbKey: 'flags/x/1/thumbnail.webp',
      },
    );
    await add(id, ['fst_0000000b', 'fst_0000000c']);
    await service.removeFestival(id, owner, 'fst_0000000a');
    expect(images.delete).not.toHaveBeenCalled();
    const [b] = await groupOf(id);
    await service.removeFestival(b.id, owner, 'fst_0000000c');
    expect(
      await failure(service.removeFestival(b.id, owner, 'fst_0000000b')),
    ).toMatchObject({ status: 409, code: 'LAST_FLAG_FESTIVAL' });
    await add(b.id, ['fst_0000000c']);
    await service.deleteFlag(b.id, owner);
    expect(await flags().count()).toBe(0);
    expect(images.delete.mock.calls.flat().sort()).toEqual([
      'flags/x/1/photo.webp',
      'flags/x/1/thumbnail.webp',
    ]);
  });

  it('상세는 중복 없는 팔로워 수와 공개 가능한 페스티벌만 준다', async () => {
    const id = await register('깃발', ['fst_0000000b', 'fst_0000000c']);
    const rows = await groupOf(id);
    for (const row of rows)
      await db
        .getRepository(FlagFollow)
        .save({ flagId: row.id, festivalId: row.festivalId, userId: other });
    await flags().update({ id: rows[1].id }, { hidden: true });
    const detail = await service.detail(id);
    expect(detail.groupFollowerCount).toBe(1);
    expect(detail.festivals.map((row) => row.festivalId)).toEqual([
      'fst_0000000a',
      'fst_0000000c',
    ]);
    const mine = await service.myBearerFlags(owner, 'fst_0000000a');
    expect(mine.items[0].flag.festivals).toHaveLength(3);
    // 숨김은 새 행이 이어받는다.
    await service.removeFestival(id, owner, 'fst_0000000c');
    await add(id, ['fst_0000000c']);
    expect((await groupOf(id))[2].hidden).toBe(true);
  });

  it('숨겨진 페스티벌은 빼지 못하고 공개 수치와 발행 안 된 축제는 감춘다', async () => {
    const id = await register('깃발', ['fst_0000000b', 'fst_0000000c']);
    const rows = await groupOf(id);
    for (const [index, row] of rows.entries())
      await db.getRepository(FlagFollow).save({
        flagId: row.id,
        festivalId: row.festivalId,
        userId: index === 1 ? other : owner,
      });
    await flags().update({ id: rows[1].id }, { hidden: true });
    expect(
      await failure(service.removeFestival(id, owner, 'fst_0000000b')),
    ).toMatchObject({ status: 409, code: 'FLAG_HIDDEN' });
    expect(await groupOf(id)).toHaveLength(3);
    expect((await service.detail(id)).groupFollowerCount).toBe(1);
    await flags().update({ id: rows[2].id }, { festivalId: 'fst_0000000f' });
    const mine = await service.bearerView(id, owner);
    expect(mine.groupFollowerCount).toBe(2);
    expect(mine.festivals.map((row) => row.festivalId)).toEqual([
      'fst_0000000a',
      'fst_0000000b',
    ]);
  });

  it('관리자 수정은 함께 바뀐 행 ID를 감사 기록에 남긴다', async () => {
    const id = await register('깃발', ['fst_0000000b']);
    const [, sibling] = await groupOf(id);
    await service.adminUpdate(id, { bio: '관리자' }, 'adm_1');
    expect(record).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({
        after: { bio: '관리자', siblingFlagIds: [sibling.id] },
      }),
    );
    expect((await groupOf(id)).map((row) => row.bio)).toEqual([
      '관리자',
      '관리자',
    ]);
  });

  it('축제 이동은 묶음에 이미 있는 축제면 409다', async () => {
    const id = await register('깃발', ['fst_0000000b']);
    expect(
      await failure(
        service.transferFestival(id, owner, randomUUID(), {
          fromFestivalId: 'fst_0000000a',
          toFestivalId: 'fst_0000000b',
        }),
      ),
    ).toMatchObject({ status: 409, code: 'BEARER_LIMIT' });
  });

  it('승계자가 갈리면 묶음을 나눠 남의 행에 번지지 않는다', async () => {
    const id = await register('깃발', ['fst_0000000b', 'fst_0000000c']);
    const rows = await groupOf(id);
    await flags().update({ id: rows[0].id }, { ownerId: other });
    await flags().update({ id: rows[1].id }, { ownerId: null });
    await flags().update({ id: rows[2].id }, { ownerId: null });
    await db.query(SPLIT_FLAG_GROUPS_SQL, [[id]]);
    for (const row of await flags().find()) expect(row.groupId).toBe(row.id);
  });

  it('예전 서버의 INSERT는 groupId가 id로 채워지고, down/up이 기존 행을 지킨다', async () => {
    // 뒤에 마이그레이션이 추가돼도 되돌릴 대상이 마지막이도록 별도 DB에 여기까지만 적용한다.
    // 이후 스키마를 아는 엔티티 대신 SQL로만 조회한다.
    const last = '1792500119000-flag-group-id.ts';
    const directory = join(__dirname, '../../database/migrations');
    const name = `flag_group_migration_test_${randomUUID().replaceAll('-', '')}`;
    const target = new URL(url as string);
    target.pathname = `/${name}`;
    const old = new DataSource({
      type: 'postgres',
      url: target.toString(),
      migrations: readdirSync(directory)
        .filter(
          (file) =>
            /^\d+-.*\.ts$/.test(file) &&
            !file.endsWith('.spec.ts') &&
            file <= last,
        )
        .map((file) => join(directory, file)),
    });
    const insert = `INSERT INTO "flags" ("id", "festivalId", "name") VALUES ($1, 'fst_0000000a', $1)`;
    const groupIds = async () =>
      (
        await old.query<{ groupId: string }[]>(
          `SELECT "groupId" FROM "flags" ORDER BY "id"`,
        )
      ).map((row) => row.groupId);
    const lastMigration = async () =>
      (
        await old.query<{ name: string }[]>(
          `SELECT "name" FROM "migrations" ORDER BY "id" DESC LIMIT 1`,
        )
      )[0].name;
    const column = () =>
      old.query<unknown[]>(
        `SELECT 1 FROM information_schema.columns
         WHERE "table_name" = 'flags' AND "column_name" = 'groupId'`,
      );
    await admin.query(`CREATE DATABASE "${name}"`);
    try {
      await old.initialize();
      await old.runMigrations();
      await old.query(
        `INSERT INTO "admin_festivals" ("id", "draft") VALUES ('fst_0000000a', '{}')`,
      );
      await old.query(insert, ['flg_old']);
      expect(await groupIds()).toEqual(['flg_old']);
      expect(await lastMigration()).toBe('FlagGroupId1792500119000');
      await old.undoLastMigration();
      expect(await column()).toHaveLength(0);
      await old.query(insert, ['flg_between']);
      await old.runMigrations();
      await old.query(insert, ['flg_new']);
      expect(await groupIds()).toEqual(['flg_between', 'flg_new', 'flg_old']);
    } finally {
      if (old.isInitialized) await old.destroy();
      await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
    }
  }, 30_000);
});
