import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { Crews1792500007000 } from '../../database/migrations/1792500007000-crews';
import { UserNotifications1792500095000 } from '../../database/migrations/1792500095000-user-notifications';
import { CrewGatherResponses1792500109000 } from '../../database/migrations/1792500109000-crew-gather-responses';
import { UserBlocks1792500113000 } from '../../database/migrations/1792500113000-user-blocks';
import { Moderation1792500114000 } from '../../database/migrations/1792500114000-moderation';
import { FlagsService } from '../flags/flags.service';
import { UserNotificationService } from '../notification/user-notification.service';
import { PublicLiveService } from '../public/public-live.service';
import {
  Crew,
  CrewGather,
  CrewGatherResponse,
  CrewMember,
} from './crew.entity';
import { CrewService } from './crew.service';

const url = process.env.LIVE_ACTIVITY_PG_URL;
const describePostgres = url ? describe : describe.skip;

describePostgres('신고 및 차단 (PostgreSQL)', () => {
  const schema = `moderation_test_${randomUUID().replaceAll('-', '_')}`;
  const owner = randomUUID();
  const viewer = randomUUID();
  const target = randomUUID();
  const festivalId = 'fst_moderation';
  const crewId = 'crw_moderation';
  const gatherId = randomUUID();
  const enqueueUser = jest.fn();
  let admin: DataSource;
  let db: DataSource;
  let crew: CrewService;
  let flags: FlagsService;

  beforeAll(async () => {
    admin = new DataSource({ type: 'postgres', url });
    await admin.initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    db = new DataSource({
      type: 'postgres',
      url,
      extra: { options: `-c search_path=${schema}` },
      entities: [Crew, CrewMember, CrewGather, CrewGatherResponse],
    });
    await db.initialize();
    await db.query('CREATE TABLE "users" ("id" uuid PRIMARY KEY)');
    await db.query(
      'CREATE TABLE "admin_festivals" ("id" varchar(32) PRIMARY KEY)',
    );
    await db.query(`CREATE TABLE public_live_rate_limits (
      device_id uuid NOT NULL, minute bigint NOT NULL, count integer NOT NULL,
      PRIMARY KEY (device_id, minute)
    )`);
    await db.query(`CREATE TABLE "flags" (
      "id" varchar(32) PRIMARY KEY,
      "name" varchar(30) NOT NULL,
      "visibility" varchar(10) NOT NULL,
      "ownerId" uuid NOT NULL
    )`);
    await db.query(
      'CREATE TABLE "flag_bearers" ("flagId" varchar(32), "userId" uuid)',
    );
    const runner = db.createQueryRunner();
    try {
      await new Crews1792500007000().up(runner);
      await new UserNotifications1792500095000().up(runner);
      await new CrewGatherResponses1792500109000().up(runner);
      await new UserBlocks1792500113000().up(runner);
      await new Moderation1792500114000().up(runner);
    } finally {
      await runner.release();
    }
    await db.query('INSERT INTO "users" VALUES ($1), ($2), ($3)', [
      owner,
      viewer,
      target,
    ]);
    await db.query('INSERT INTO "admin_festivals" VALUES ($1)', [festivalId]);
    await db.query(
      `INSERT INTO "crews" ("id", "festivalId", "name", "ownerId", "inviteCode", "inviteExpiresAt", "archivedAt")
       VALUES ($1, $2, '함께', $3, 'ABCDEF', now(), now())`,
      [crewId, festivalId, owner],
    );
    await db.query(
      `INSERT INTO "crew_members" ("crewId", "festivalId", "userId", "nickname", "state")
       VALUES ($1, $2, $3, '크루장', 'here'), ($1, $2, $4, '보는 사람', 'here'), ($1, $2, $5, '다른 사람', 'here')`,
      [crewId, festivalId, owner, viewer, target],
    );
    await db.query(
      `INSERT INTO "crew_gathers" ("id", "crewId", "byUserId", "zoneId")
       VALUES ($1, $2, $3, 'zon_1')`,
      [gatherId, crewId, target],
    );
    await db.query(
      `INSERT INTO "flags" VALUES ('flg_1', '첫 깃발', 'public', $1), ('flg_2', '두 번째 깃발', 'public', $1)`,
      [target],
    );
    await db.query(
      'INSERT INTO "user_blocks" ("userId", "blockedUserId") VALUES ($1, $2)',
      [viewer, target],
    );
    crew = new CrewService(
      db.getRepository(Crew),
      db.getRepository(CrewMember),
      db.getRepository(CrewGather),
      {} as never,
      {} as never,
      {} as never,
      { enqueueUser } as never,
      db.getRepository(CrewGatherResponse),
    );
    flags = Object.assign(
      Object.create(FlagsService.prototype) as FlagsService,
      { db },
    );
  });

  afterAll(async () => {
    if (db?.isInitialized) await db.destroy();
    if (admin?.isInitialized) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.destroy();
    }
  });

  it('보관된 크루에서도 다른 크루원과 크루장을 신고하고 중복 및 자기 신고를 거른다', async () => {
    const first = await crew.reportMember(crewId, viewer, owner, {
      reason: 'nickname',
    });
    await expect(
      crew.reportMember(crewId, viewer, owner, { reason: 'harassment' }),
    ).rejects.toMatchObject({ response: { code: 'ALREADY_REPORTED' } });
    await expect(
      crew.reportMember(crewId, viewer, target, {
        reason: 'harassment',
        note: '설명',
      }),
    ).resolves.toHaveProperty('reportId');
    await expect(
      crew.reportMember(crewId, viewer, viewer, { reason: 'other' }),
    ).rejects.toMatchObject({ response: { code: 'CANNOT_REPORT_SELF' } });
    await expect(
      crew.reportMember(crewId, viewer, target, {
        reason: 'other',
        note: '가'.repeat(201),
      }),
    ).rejects.toMatchObject({ response: { code: 'VALIDATION' } });
    const listed = await crew.reportedMembers();
    expect(listed.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: first.reportId,
          reportedUserId: owner,
          reason: 'nickname',
          note: null,
        }),
        expect.objectContaining({
          reportedUserId: target,
          reason: 'harassment',
          note: '설명',
        }),
      ]),
    );
    expect(listed.items[0]).not.toHaveProperty('userId');
  });

  it('크루원 차단은 요청자 화면·모이기에만 적용하고 실제 인원과 타인의 응답은 유지한다', async () => {
    await expect(crew.blockMember(crewId, viewer, owner)).rejects.toMatchObject(
      { response: { code: 'CANNOT_BLOCK_CREW_OWNER' } },
    );
    await expect(
      crew.blockMember(crewId, viewer, viewer),
    ).rejects.toMatchObject({ response: { code: 'CANNOT_BLOCK_SELF' } });
    await expect(
      crew.blockMember(crewId, randomUUID(), target),
    ).rejects.toMatchObject({ response: { code: 'CREW_NOT_MEMBER' } });
    enqueueUser.mockClear();
    await expect(crew.blockMember(crewId, viewer, target)).resolves.toEqual({
      userId: target,
    });
    await crew.blockMember(crewId, viewer, target);
    expect(enqueueUser).toHaveBeenCalledTimes(1);
    await expect(crew.detail(crewId, viewer)).resolves.toMatchObject({
      memberCount: 3,
      members: [{ userId: owner }, { userId: viewer }],
      live: { memberCount: 3, gatherRequest: null },
    });
    await expect(crew.detail(crewId, owner)).resolves.toMatchObject({
      memberCount: 3,
      live: { gatherRequest: { byUserId: target } },
    });
    await expect(
      crew.respondGather(crewId, gatherId, viewer, 'going'),
    ).rejects.toMatchObject({ response: { code: 'NOT_FOUND' } });
    await expect(flags.blockedList(viewer)).resolves.toMatchObject({
      crewMembers: [{ userId: target, nickname: '다른 사람' }],
    });
    await crew.unblockMember(viewer, target);
    await crew.unblockMember(viewer, target);
    expect(enqueueUser).toHaveBeenCalledTimes(2);
    await expect(crew.detail(crewId, viewer)).resolves.toMatchObject({
      live: { gatherRequest: { byUserId: target } },
    });
    await expect(flags.blockedList(viewer)).resolves.toMatchObject({
      crewMembers: [],
    });
  });

  it('개인화 라이브 보드도 차단 요청자에게만 크루원 상태와 모이기 요청을 가린다', async () => {
    await db.query('UPDATE "crews" SET "archivedAt" = NULL WHERE "id" = $1', [
      crewId,
    ]);
    const board = new PublicLiveService(
      { published: () => ({}) } as never,
      {
        find: () => [
          {
            id: 'flg_1',
            status: 'here',
            zoneId: 'zon_1',
            updatedAt: new Date(),
          },
        ],
      } as never,
      { find: () => [] } as never,
      { findOne: () => null } as never,
      { find: () => [] } as never,
      db.getRepository(Crew),
      db.getRepository(CrewMember),
      db.getRepository(CrewGather),
      {
        verifyAsync: (sub: string) => ({
          sub,
          typ: 'access',
          provider: 'apple',
        }),
      } as never,
      { get: () => undefined } as never,
      db,
    );
    try {
      const before = await board.board(
        festivalId,
        randomUUID(),
        `Bearer ${viewer}`,
      );
      await crew.blockMember(crewId, viewer, target);
      const after = await board.board(
        festivalId,
        randomUUID(),
        `Bearer ${viewer}`,
      );
      expect(after.etag).not.toBe(before.etag);
      expect(after.body.activeFlags).toEqual([]);
      expect(after.body.me?.crew).toMatchObject({
        memberCount: 3,
        members: [{ userId: owner }, { userId: viewer }],
        gatherRequest: null,
      });
      const other = await board.board(
        festivalId,
        randomUUID(),
        `Bearer ${owner}`,
      );
      expect(other.body.activeFlags).toMatchObject([{ flagId: 'flg_1' }]);
      expect(other.body.me?.crew).toMatchObject({
        memberCount: 3,
        gatherRequest: { byUserId: target },
      });
    } finally {
      await crew.unblockMember(viewer, target);
      await db.query(
        'UPDATE "crews" SET "archivedAt" = now() WHERE "id" = $1',
        [crewId],
      );
    }
  });

  it('차단한 깃발의 기존 인앱 알림을 요청자의 목록과 읽지 않은 개수에서 제외한다', async () => {
    await db.query(
      `INSERT INTO "user_notifications" ("userId", "type", "festivalId", "title", "body", "subject", "dedupeKey")
       VALUES
         ($1, 'flag.status', $3, '깃발', '상태', '{"flagId":"flg_2"}', 'flag-update'),
         ($2, 'flag.status', $3, '깃발', '상태', '{"flagId":"flg_2"}', 'flag-update'),
         ($1, 'festival.start', $3, '축제', '안내', '{}', 'festival-start')`,
      [viewer, owner, festivalId],
    );
    const notifications = new UserNotificationService(db);
    const viewerFeed = await notifications.list(viewer, {
      festivalId,
      limit: '1',
    });
    expect(viewerFeed).toMatchObject({
      items: [{ type: 'festival.start' }],
      nextCursor: null,
    });
    await expect(notifications.unreadCount(viewer)).resolves.toEqual({
      unreadCount: 1,
    });
    await expect(notifications.list(owner, {})).resolves.toMatchObject({
      items: [{ type: 'flag.status' }],
    });
  });

  it('기존 깃발 차단을 그대로 읽고 선택한 깃발만 멱등 해제한다', async () => {
    await expect(flags.blockedFlagIds(viewer)).resolves.toEqual([
      'flg_1',
      'flg_2',
    ]);
    await expect(flags.blockedList(viewer)).resolves.toMatchObject({
      flags: [
        { flagId: 'flg_1', name: '첫 깃발' },
        { flagId: 'flg_2', name: '두 번째 깃발' },
      ],
    });
    await flags.unblock('flg_1', owner);
    await expect(flags.blockedFlagIds(viewer)).resolves.toEqual([
      'flg_1',
      'flg_2',
    ]);
    await flags.unblock('flg_1', viewer);
    await flags.unblock('flg_1', viewer);
    await expect(flags.blockedFlagIds(viewer)).resolves.toEqual(['flg_2']);
    await expect(flags.blockedFlagIds(owner)).resolves.toEqual([]);
  });
});
