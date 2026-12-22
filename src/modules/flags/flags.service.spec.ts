import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import { DataSource, Repository } from 'typeorm';
import { AdminFestival } from '../admin/festival/festival.entity';
import { AdminAuditService } from '../admin/audit/admin-audit.service';
import { User } from '../auth/entity/user.entity';
import { ImageStorageService } from '../storage/image-storage.service';
import { FlagPackSyncService } from './flag-pack-sync.service';
import { SocialNotificationService } from '../notification/social-notification.service';
import { LiveActivityService } from '../notification/live-activity.service';
import {
  Flag,
  FlagBearer,
  FlagBearerCode,
  FlagClaimAttempt,
  FlagFollow,
  FlagIdempotency,
  FlagPin,
  FlagReport,
} from './flag.entity';
import { FlagClaimThrottleService } from './flag-claim-throttle.service';
import { FlagsService } from './flags.service';

describe('FlagsService security boundaries', () => {
  const flag = {
    id: 'flg_1',
    festivalId: 'fest_1',
    name: '기본 깃발',
    ownerId: 'owner',
    visibility: 'public',
    photoKey: null,
    thumbKey: null,
    tags: ['newbie'],
    plan: [],
    planVisible: true,
    hidden: false,
  } as unknown as Flag;
  const flags = {
    findOne: jest.fn().mockResolvedValue(flag),
    find: jest.fn(),
    exists: jest.fn().mockResolvedValue(false),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
  };
  const festivals = {
    findOne: jest
      .fn()
      .mockResolvedValue({ published: { zones: [], sets: [] } }),
    find: jest.fn().mockResolvedValue([]),
    exists: jest.fn().mockResolvedValue(true),
  };
  const follows = { exists: jest.fn().mockResolvedValue(false) };
  const pins = { exists: jest.fn().mockResolvedValue(false) };
  const bearers = {
    exists: jest.fn().mockResolvedValue(false),
    findOne: jest.fn().mockResolvedValue({ userId: 'owner' }),
    find: jest.fn(),
    count: jest.fn().mockResolvedValue(1),
  };
  const savedCodes: FlagBearerCode[] = [];
  const codes = {
    create: (value: FlagBearerCode) => value,
    save: jest.fn((value: FlagBearerCode) => {
      savedCodes.push(value);
      return Promise.resolve(value);
    }),
    find: jest.fn().mockImplementation(() => Promise.resolve(savedCodes)),
  };
  const users = { find: jest.fn() };
  const transactionalFlags = {
    findOne: jest.fn().mockResolvedValue(flag),
    update: jest.fn().mockResolvedValue({ affected: 1 }),
    find: jest.fn().mockResolvedValue([]),
    save: jest.fn().mockImplementation((value: Flag) => Promise.resolve(value)),
    createQueryBuilder: jest.fn(() => ({
      setLock: () => ({
        where: () => ({ getOne: () => Promise.resolve(flag) }),
      }),
    })),
  };
  const transactionalFollows = {
    exists: jest.fn().mockResolvedValue(true),
    find: jest.fn().mockResolvedValue([]),
    delete: jest.fn().mockResolvedValue({ affected: 1 }),
  };
  const transactionalBearers = { find: jest.fn() };
  // 차단 조회(user_blocks)는 blockedByViewer로 결과를 정한다.
  let blockedByViewer = false;
  const queryMock = jest.fn((sql: string) => {
    if (!sql.includes('"user_blocks"'))
      return Promise.resolve([{ id: 'user' }]);
    if (sql.includes('SELECT DISTINCT'))
      return Promise.resolve([{ id: 'flg_1' }, { id: 'flg_2' }]);
    return Promise.resolve(blockedByViewer ? [{ '?column?': 1 }] : []);
  });
  const insertedBlocks: unknown[] = [];
  const insertBuilder = {
    insert: () => insertBuilder,
    into: () => insertBuilder,
    values: (rows: unknown[]) => {
      insertedBlocks.push(...rows);
      return insertBuilder;
    },
    orIgnore: () => insertBuilder,
    execute: () => Promise.resolve(undefined),
  };
  const transactionalPins = {
    findOne: jest.fn(),
    create: (value: unknown) => value,
    save: jest.fn().mockResolvedValue(undefined),
  };
  const transactionalReports = {
    exists: jest.fn().mockResolvedValue(false),
    create: (value: unknown) => value,
    save: jest.fn().mockResolvedValue({ id: 'report-1' }),
  };
  const manager = {
    query: queryMock,
    createQueryBuilder: jest.fn(() => insertBuilder),
    getRepository: jest.fn((entity: unknown) => {
      if (entity === FlagBearerCode) return codes;
      if (entity === Flag) return transactionalFlags;
      if (entity === FlagFollow) return transactionalFollows;
      if (entity === FlagBearer) return transactionalBearers;
      if (entity === FlagIdempotency)
        return { findOne: jest.fn().mockResolvedValue(null) };
      if (entity === FlagPin) return transactionalPins;
      if (entity === FlagReport) return transactionalReports;
      throw new Error('Unexpected repository');
    }),
  };
  const db = {
    query: queryMock,
    transaction: jest.fn((work: (value: typeof manager) => Promise<unknown>) =>
      work(manager),
    ),
  };
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const liveActivity = {
    enqueueUser: jest.fn().mockResolvedValue(undefined),
    enqueueFestival: jest.fn().mockResolvedValue(undefined),
  };
  const sync = jest.fn().mockResolvedValue(['fest_1']);
  const syncMany = jest.fn().mockResolvedValue([]);
  const invalidatePacks = jest.fn().mockResolvedValue(undefined);
  const service = new FlagsService(
    db as unknown as DataSource,
    { get: () => 'a-long-test-refresh-secret' } as unknown as ConfigService,
    flags as unknown as Repository<Flag>,
    follows as unknown as Repository<FlagFollow>,
    pins as unknown as Repository<FlagPin>,
    bearers as unknown as Repository<FlagBearer>,
    codes as unknown as Repository<FlagBearerCode>,
    {} as Repository<FlagClaimAttempt>,
    {} as FlagClaimThrottleService,
    {} as Repository<FlagReport>,
    festivals as unknown as Repository<AdminFestival>,
    users as unknown as Repository<User>,
    {} as ImageStorageService,
    { sync, syncMany, invalidatePacks } as unknown as FlagPackSyncService,
    audit as unknown as AdminAuditService,
    {
      enqueueFlagStatus: jest.fn().mockResolvedValue(undefined),
    } as unknown as SocialNotificationService,
    liveActivity as unknown as LiveActivityService,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    savedCodes.length = 0;
    blockedByViewer = false;
    insertedBlocks.length = 0;
    transactionalFlags.find.mockResolvedValue([]);
    transactionalFollows.find.mockResolvedValue([]);
    flag.hidden = false;
    flag.reportCount = 0;
    transactionalPins.findOne.mockResolvedValue(null);
    transactionalFollows.exists.mockResolvedValue(true);
    audit.record.mockResolvedValue(undefined);
    festivals.findOne.mockResolvedValue({ published: { zones: [], sets: [] } });
  });

  it('enqueues every festival device when a global pin moves, but not for the same pin', async () => {
    transactionalPins.findOne.mockResolvedValue({ flagId: 'flg_old' });
    await service.pin('user', { flagId: 'flg_1' });
    expect(liveActivity.enqueueUser).toHaveBeenCalledWith(
      'user',
      undefined,
      manager,
    );
    liveActivity.enqueueUser.mockClear();
    transactionalPins.findOne.mockResolvedValue({ flagId: 'flg_1' });
    await service.pin('user', { flagId: 'flg_1' });
    expect(liveActivity.enqueueUser).not.toHaveBeenCalled();
  });

  it('차단한 사용자의 깃발은 팔로우와 대표 지정에서 404이고 팔로우 행을 만들지 않는다', async () => {
    blockedByViewer = true;
    await expect(
      service.pin('user', { flagId: 'flg_1' }),
    ).rejects.toMatchObject({ response: { code: 'NOT_FOUND' } });
    expect(transactionalPins.save).not.toHaveBeenCalled();
    await expect(service.follow('flg_1', 'user', 'key')).rejects.toMatchObject({
      response: { code: 'NOT_FOUND' },
    });
  });

  it('깃발의 모든 기수를 차단하고 차단한 사용자 깃발의 팔로우를 언팔로우와 같은 부수효과로 지운다', async () => {
    transactionalBearers.find
      .mockResolvedValueOnce([
        { flagId: 'flg_1', userId: 'owner' },
        { flagId: 'flg_1', userId: 'co' },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ flagId: 'flg_1', userId: 'co' }]);
    transactionalFlags.find.mockResolvedValue([
      { id: 'flg_2', ownerId: 'owner' },
    ]);
    transactionalFollows.find.mockResolvedValue([{ flagId: 'flg_2' }]);
    transactionalPins.findOne.mockResolvedValue({
      userId: 'user',
      flagId: null,
    });
    await expect(service.block('flg_1', 'user')).resolves.toEqual({
      flagId: 'flg_1',
      blockedFlagIds: ['flg_1', 'flg_2'],
    });
    expect(insertedBlocks).toEqual([
      { userId: 'user', blockedUserId: 'owner' },
      { userId: 'user', blockedUserId: 'co' },
    ]);
    expect(transactionalFollows.delete).toHaveBeenCalledWith({
      flagId: 'flg_2',
      userId: 'user',
    });
    expect(liveActivity.enqueueUser).toHaveBeenCalledWith(
      'user',
      undefined,
      manager,
    );
  });

  it('내가 기수인 깃발은 차단할 수 없다', async () => {
    transactionalBearers.find.mockResolvedValueOnce([
      { flagId: 'flg_1', userId: 'user' },
    ]);
    await expect(service.block('flg_1', 'user')).rejects.toMatchObject({
      response: { code: 'CANNOT_BLOCK_SELF' },
    });
    expect(insertedBlocks).toEqual([]);
  });

  it('숨김 깃발은 차단할 수 없다', async () => {
    flag.hidden = true;
    await expect(service.block('flg_1', 'user')).rejects.toMatchObject({
      response: { code: 'NOT_FOUND' },
    });
    expect(insertedBlocks).toEqual([]);
  });

  it('기수가 모두 탈퇴한 깃발은 차단 행 없이 404다', async () => {
    transactionalFlags.findOne.mockResolvedValueOnce({
      ...flag,
      ownerId: null,
    });
    transactionalBearers.find.mockResolvedValueOnce([]);
    await expect(service.block('flg_1', 'user')).rejects.toMatchObject({
      response: { code: 'NOT_FOUND' },
    });
    expect(insertedBlocks).toEqual([]);
  });

  it('enqueues the festival when a third report hides a flag', async () => {
    flag.reportCount = 2;
    await service.report('flg_1', 'user', { reason: 'fake' });
    expect(flag.hidden).toBe(true);
    expect(liveActivity.enqueueFestival).toHaveBeenCalledWith(
      'fest_1',
      manager,
    );
  });

  it('encrypts generated codes at rest and returns retrievable codes to admin', async () => {
    const created = await service.createCodes(
      'fest_1',
      { count: 1 },
      'admin-1',
    );
    const plaintext = created.codes[0].code;
    expect(savedCodes[0].codeCiphertext).not.toContain(plaintext);
    expect(savedCodes[0].codeHash).not.toBe(plaintext);
    expect(savedCodes[0].codeHash).not.toBe(
      createHash('sha256').update(plaintext).digest('hex'),
    );
    expect((await service.listCodes('fest_1')).items[0].code).toBe(plaintext);
    expect((await service.listCodes('fest_1')).items[0]).not.toHaveProperty(
      'codeHash',
    );
    expect(audit.record).toHaveBeenCalledWith(
      manager,
      expect.objectContaining({
        actor: 'admin-1',
        action: 'flag.bearer-codes.created',
        target: 'festival:fest_1',
        after: {
          count: 1,
          label: null,
          expiresAt: created.codes[0].expiresAt,
        },
      }),
    );
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain(plaintext);
    expect(JSON.stringify(audit.record.mock.calls)).not.toContain(
      savedCodes[0].codeCiphertext,
    );
  });

  it('returns only bearer fields and flag status from the requested festival', async () => {
    const joinedAt = new Date('2026-10-21T00:00:00.000Z');
    bearers.find.mockResolvedValueOnce([
      {
        id: 'b_1',
        festivalId: 'fest_1',
        flagId: 'flg_1',
        userId: 'user_1',
        isOwner: true,
        createdAt: joinedAt,
      },
      {
        id: 'b_2',
        festivalId: 'fest_1',
        flagId: 'other_festival_flag',
        userId: 'user_2',
        isOwner: false,
        createdAt: joinedAt,
      },
    ]);
    flags.find.mockResolvedValueOnce([
      {
        ...flag,
        status: 'active',
        hidden: false,
        zoneId: 'zon_front',
        activity: 'slam',
        statusUpdatedAt: new Date('2026-10-21T12:00:00.000Z'),
      },
    ]);
    users.find.mockResolvedValueOnce([
      {
        id: 'user_1',
        nickname: '기수',
        email: 'secret@example.com',
        oauthRefreshToken: 'secret',
      },
      { id: 'user_2', nickname: '다른 축제 기수' },
    ]);

    await expect(service.adminBearers('fest_1')).resolves.toEqual({
      items: [
        {
          userId: 'user_1',
          nickname: '기수',
          flagId: 'flg_1',
          flagName: '기본 깃발',
          isOwner: true,
          joinedAt: '2026-10-21T00:00:00.000Z',
          hidden: false,
          status: 'active',
          zoneId: 'zon_front',
          activity: 'slam',
          statusUpdatedAt: '2026-10-21T12:00:00.000Z',
        },
      ],
    });
    expect(bearers.find).toHaveBeenCalledWith({
      where: { festivalId: 'fest_1' },
      order: { createdAt: 'ASC', id: 'ASC' },
    });
    const flagCalls = flags.find.mock.calls as unknown as Array<
      [{ where: { festivalId: string } }]
    >;
    const flagQuery = flagCalls[0][0];
    expect(flagQuery.where.festivalId).toBe('fest_1');
    expect(users.find).toHaveBeenCalledWith(
      expect.objectContaining({
        select: { id: true, nickname: true },
      }),
    );
  });

  it('returns an empty list for a festival without bearers and 404 for a missing festival', async () => {
    bearers.find.mockResolvedValueOnce([]);
    await expect(service.adminBearers('fest_1')).resolves.toEqual({
      items: [],
    });
    expect(flags.find).not.toHaveBeenCalled();
    festivals.exists.mockResolvedValueOnce(false);
    await expect(service.adminBearers('missing')).rejects.toMatchObject({
      status: 404,
    });
  });

  it('does not return generated codes if audit recording fails', async () => {
    audit.record.mockRejectedValueOnce(new Error('audit failed'));
    await expect(
      service.createCodes('fest_1', { count: 1 }, 'admin-1'),
    ).rejects.toThrow('audit failed');
  });

  it('records flag visibility changes before refreshing the pack', async () => {
    await expect(service.setHidden('flg_1', true, 'admin-1')).resolves.toEqual({
      flagId: 'flg_1',
      hidden: true,
    });
    expect(transactionalFlags.save).toHaveBeenCalledWith(
      expect.objectContaining({ hidden: true }),
    );
    expect(audit.record).toHaveBeenCalledWith(manager, {
      actor: 'admin-1',
      action: 'flag.hidden',
      target: 'flag:flg_1',
      before: { hidden: false },
      after: { hidden: true },
    });
    expect(sync).toHaveBeenCalledWith('flg_1', manager);
    expect(invalidatePacks).toHaveBeenCalledWith(['fest_1']);
  });

  it('does not refresh the pack when the visibility audit fails', async () => {
    audit.record.mockRejectedValueOnce(new Error('audit failed'));
    await expect(service.setHidden('flg_1', true, 'admin-1')).rejects.toThrow(
      'audit failed',
    );
    expect(sync).not.toHaveBeenCalled();
    expect(invalidatePacks).not.toHaveBeenCalled();
  });

  it('propagates pack refresh failure from the visibility transaction', async () => {
    sync.mockRejectedValueOnce(new Error('pack failed'));
    await expect(service.setHidden('flg_1', true, 'admin-1')).rejects.toThrow(
      'pack failed',
    );
    expect(audit.record).toHaveBeenCalled();
    expect(db.transaction).toHaveBeenCalled();
    expect(invalidatePacks).not.toHaveBeenCalled();
  });

  it('lets the owner invite until three co-bearers join', async () => {
    bearers.count.mockResolvedValueOnce(3);
    const invite = await service.invite('flg_1', 'owner');
    expect(invite.code).toHaveLength(6);
    bearers.count.mockResolvedValueOnce(4);
    await expect(service.invite('flg_1', 'owner')).rejects.toMatchObject({
      status: 409,
      response: { code: 'CO_BEARER_FULL' },
    });
  });

  it('rejects an invitation by a co-bearer', async () => {
    await expect(service.invite('flg_1', 'co-bearer')).rejects.toMatchObject({
      status: 403,
    });
    expect(codes.save).not.toHaveBeenCalled();
  });

  it('updates only requested profile fields and refreshes the pack', async () => {
    transactionalFlags.find.mockResolvedValue([flag]);
    await service.patch('flg_1', 'owner', { bio: '새 소개' });
    expect(transactionalFlags.update).toHaveBeenCalledWith(
      { id: 'flg_1' },
      { bio: '새 소개' },
    );
    expect(syncMany).toHaveBeenCalledWith(['flg_1']);
  });

  it('tells a signed-in follower whether the flag is their pinned flag', async () => {
    flags.findOne.mockResolvedValueOnce({ ...flag, createdAt: new Date(0) });
    follows.exists.mockResolvedValueOnce(true);
    pins.exists.mockResolvedValueOnce(true);
    await expect(service.detail('flg_1', 'user-1')).resolves.toMatchObject({
      isFollowing: true,
      isBearer: false,
      isPinned: true,
    });
    expect(pins.exists).toHaveBeenCalledWith({
      where: { userId: 'user-1', flagId: 'flg_1' },
    });
  });

  it('leaves follow and pin state empty for anonymous detail', async () => {
    flags.findOne.mockResolvedValueOnce({ ...flag, createdAt: new Date(0) });
    await expect(service.detail('flg_1')).resolves.toMatchObject({
      isFollowing: null,
      isBearer: null,
      isPinned: null,
    });
    expect(pins.exists).not.toHaveBeenCalled();
  });

  it('does not expose flags from an unpublished festival', async () => {
    festivals.findOne.mockResolvedValueOnce({ published: null });
    await expect(service.detail('flg_1')).rejects.toMatchObject({
      status: 404,
    });
  });

  it('rejects follow when account disappears after JWT validation', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const db = {
      transaction: (
        work: (manager: { query: typeof query }) => Promise<unknown>,
      ) => work({ query }),
    } as unknown as DataSource;
    const guarded = new FlagsService(
      db,
      { get: () => 'a-long-test-refresh-secret' } as unknown as ConfigService,
      flags as unknown as Repository<Flag>,
      {} as Repository<FlagFollow>,
      {} as Repository<FlagPin>,
      bearers as unknown as Repository<FlagBearer>,
      codes as unknown as Repository<FlagBearerCode>,
      {} as Repository<FlagClaimAttempt>,
      {} as FlagClaimThrottleService,
      {} as Repository<FlagReport>,
      festivals as unknown as Repository<AdminFestival>,
      {} as Repository<User>,
      {} as ImageStorageService,
      { sync } as unknown as FlagPackSyncService,
      {} as AdminAuditService,
      {
        enqueueFlagStatus: jest.fn().mockResolvedValue(undefined),
      } as unknown as SocialNotificationService,
      liveActivity as unknown as LiveActivityService,
    );
    await expect(
      guarded.follow('flg_1', 'departed', 'key-1'),
    ).rejects.toMatchObject({
      status: 401,
    });
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('FROM "users" WHERE "id" = $1 FOR UPDATE'),
      ['departed'],
    );
  });
});

describe('FlagsService.blocked', () => {
  const query = jest.fn();
  const service = new FlagsService(
    { query } as unknown as DataSource,
    {} as ConfigService,
    {} as Repository<Flag>,
    {} as Repository<FlagFollow>,
    {} as Repository<FlagPin>,
    {} as Repository<FlagBearer>,
    {} as Repository<FlagBearerCode>,
    {} as Repository<FlagClaimAttempt>,
    {} as FlagClaimThrottleService,
    {} as Repository<FlagReport>,
    {} as Repository<AdminFestival>,
    {} as Repository<User>,
    {} as ImageStorageService,
    {} as FlagPackSyncService,
    {} as AdminAuditService,
    {} as SocialNotificationService,
    {} as LiveActivityService,
  );

  beforeEach(() => query.mockReset());

  it('깃발별 차단 수와 최근 차단 시각을 주고 차단한 사용자 정보는 내보내지 않는다', async () => {
    query.mockResolvedValue([
      {
        id: 'flg_1',
        name: '파란 깃발',
        festivalId: 'fst_1',
        hidden: false,
        blockCount: 2,
        latestAt: new Date('2026-11-30T12:00:00.000Z'),
      },
    ]);
    const result = await service.blocked(2);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('HAVING COUNT(DISTINCT ub."userId") >= $1'),
      [2],
    );
    expect(result).toEqual({
      items: [
        {
          flag: {
            id: 'flg_1',
            name: '파란 깃발',
            festivalId: 'fst_1',
            hidden: false,
          },
          blockCount: 2,
          latestAt: '2026-11-30T12:00:00.000Z',
        },
      ],
    });
    expect(JSON.stringify(result)).not.toContain('userId');
  });

  it('차단 내역이 없으면 빈 목록이고 기본 최소 차단 수는 1이다', async () => {
    query.mockResolvedValue([]);
    await expect(service.blocked()).resolves.toEqual({ items: [] });
    expect(query).toHaveBeenCalledWith(expect.any(String), [1]);
  });

  it.each([0, -1, 1.5, Number.NaN])(
    'minBlocks %p는 400 VALIDATION이다',
    async (value) => {
      await expect(service.blocked(value)).rejects.toMatchObject({
        status: 400,
      });
      expect(query).not.toHaveBeenCalled();
    },
  );
});
