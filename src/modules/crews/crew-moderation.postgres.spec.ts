import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { Crews1792500007000 } from '../../database/migrations/1792500007000-crews';
import { UserNotifications1792500095000 } from '../../database/migrations/1792500095000-user-notifications';
import { CrewGatherResponses1792500109000 } from '../../database/migrations/1792500109000-crew-gather-responses';
import { UserBlocks1792500113000 } from '../../database/migrations/1792500113000-user-blocks';
import { Moderation1792500114000 } from '../../database/migrations/1792500114000-moderation';
import { FlagsService } from '../flags/flags.service';
import { SocialNotificationService } from '../notification/social-notification.service';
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
      { findOne: () => ({ published: { days: [] } }) } as never,
      {} as never,
      { enqueueCrewDissolved: jest.fn() } as never,
      { enqueueUser, enqueueCrewMembers: jest.fn() } as never,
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
    const note = '🎵'.repeat(200);
    const first = await crew.reportMember(crewId, viewer, owner, {
      reason: 'nickname',
      note: ' \t ',
    });
    await expect(
      crew.reportMember(crewId, viewer, owner, { reason: 'harassment' }),
    ).rejects.toMatchObject({ response: { code: 'ALREADY_REPORTED' } });
    await expect(
      crew.reportMember(crewId, viewer, target, {
        reason: 'harassment',
        note: `  ${note} \n`,
      }),
    ).resolves.toHaveProperty('reportId');
    await expect(
      crew.reportMember(crewId, viewer, viewer, { reason: 'other' }),
    ).rejects.toMatchObject({ response: { code: 'CANNOT_REPORT_SELF' } });
    await expect(
      crew.reportMember(crewId, viewer, target, {
        reason: 'other',
        note: '🎵'.repeat(201),
      }),
    ).rejects.toMatchObject({ response: { code: 'VALIDATION' } });
    await expect(
      crew.reportMember(crewId, viewer, target, { reason: 'other', note: 7 }),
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
          note,
        }),
      ]),
    );
    expect(listed.items[0]).not.toHaveProperty('userId');
  });

  it('크루를 해산해도 신고를 보존하고 관련 계정이 삭제되면 신고를 지운다', async () => {
    const otherFestival = 'fst_dissolve';
    const otherCrew = 'crw_dissolve';
    const reporter = randomUUID();
    await db.query('INSERT INTO "users" VALUES ($1)', [reporter]);
    await db.query('INSERT INTO "admin_festivals" VALUES ($1)', [
      otherFestival,
    ]);
    await db.query(
      `INSERT INTO "crews" ("id", "festivalId", "name", "ownerId", "inviteCode", "inviteExpiresAt")
       VALUES ($1, $2, '해산할 크루', $3, 'DEFGHJ', now())`,
      [otherCrew, otherFestival, owner],
    );
    await db.query(
      `INSERT INTO "crew_members" ("crewId", "festivalId", "userId", "nickname")
       VALUES ($1, $2, $3, '크루장'), ($1, $2, $4, '신고자'), ($1, $2, $5, '다른 멤버')`,
      [otherCrew, otherFestival, owner, reporter, viewer],
    );
    const { reportId } = await crew.reportMember(otherCrew, reporter, owner, {
      reason: 'other',
      note: null,
    });
    const targetReport = await crew.reportMember(otherCrew, viewer, reporter, {
      reason: 'other',
    });
    const relatedReports = async () =>
      (await crew.reportedMembers()).items.filter(
        (row) => row.crewId === otherCrew,
      );
    expect((await relatedReports()).map((row) => row.crewDeleted)).toEqual([
      false,
      false,
    ]);

    await crew.dissolve(otherCrew, owner);
    const surviving = await relatedReports();
    expect(surviving).toHaveLength(2);
    expect(surviving).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: reportId,
          crewId: otherCrew,
          crewDeleted: true,
          reportedUserId: owner,
          note: null,
        }),
        expect.objectContaining({
          id: targetReport.reportId,
          crewDeleted: true,
        }),
      ]),
    );

    await db.query('DELETE FROM "users" WHERE "id" = $1', [reporter]);
    await expect(relatedReports()).resolves.toEqual([]);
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
    const reverse = await crew.detail(crewId, target);
    expect(reverse.members).toEqual(
      expect.arrayContaining([expect.objectContaining({ userId: viewer })]),
    );
    expect(reverse.live?.members).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ userId: viewer, state: 'here' }),
      ]),
    );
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

  it('크루 알림 조회·안읽은 개수·합류 발행에서 요청자만 차단하고 크루장을 유지한다', async () => {
    await db.query('UPDATE "crews" SET "archivedAt" = NULL WHERE "id" = $1', [
      crewId,
    ]);
    const activeCrew = await db
      .getRepository(Crew)
      .findOneByOrFail({ id: crewId });
    const inbox = new UserNotificationService(db);
    const social = new SocialNotificationService(db, {} as never);
    const blockedTypes = ['crew.status', 'crew.gather', 'crew.member_joined'];
    const subject = (userId: string) => JSON.stringify({ crewId, userId });
    try {
      await db.query(
        `INSERT INTO "user_notifications" ("userId", "type", "festivalId", "title", "body", "subject", "dedupeKey")
         SELECT $1, t, $2, t, '', $3::jsonb, t FROM unnest($4::varchar[]) AS t`,
        [viewer, festivalId, subject(target), blockedTypes],
      );
      await db.query(
        `INSERT INTO "user_notifications" ("userId", "type", "festivalId", "title", "body", "subject", "dedupeKey")
         VALUES
           ($1, 'crew.gather', $3, '기존 모이기', '', $4::jsonb, 'legacy-gather'),
           ($2, 'crew.status', $3, '반대 방향', '', $5::jsonb, 'reverse-status'),
           ($1, 'crew.status', $3, '크루장', '', $6::jsonb, 'owner-status'),
           ($1, 'crew.gather', $3, '이전 식별자', '', $7::jsonb, 'malformed-gather')`,
        [
          viewer,
          target,
          festivalId,
          JSON.stringify({ crewId, gatherId }),
          subject(viewer),
          subject(owner),
          JSON.stringify({ crewId, gatherId: 'old_id' }),
        ],
      );
      await crew.blockMember(crewId, viewer, target);
      // 이전 크루에서 차단한 사용자가 이 크루의 장인 경우를 재현한다.
      await db.query(
        'INSERT INTO "crew_member_blocks" ("userId", "blockedUserId", "nickname") VALUES ($1, $2, $3)',
        [viewer, owner, '크루장'],
      );
      const { items } = await inbox.list(viewer, {});
      expect(items).toHaveLength(2);
      expect(items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: 'crew.status',
            subject: { crewId, userId: owner },
          }),
          expect.objectContaining({
            type: 'crew.gather',
            subject: { crewId, gatherId: 'old_id' },
          }),
        ]),
      );
      await expect(inbox.unreadCount(viewer)).resolves.toEqual({
        unreadCount: 2,
      });
      await expect(inbox.list(target, {})).resolves.toMatchObject({
        items: [{ type: 'crew.status', subject: { userId: viewer } }],
      });
      await expect(inbox.unreadCount(target)).resolves.toEqual({
        unreadCount: 1,
      });

      for (const [actorId, nickname] of [
        [target, '다른 사람'],
        [owner, '크루장'],
      ]) {
        await db.transaction((manager) =>
          social.enqueueCrewMemberJoined(
            manager,
            activeCrew,
            actorId,
            nickname,
          ),
        );
        const rows = await db.query<Array<{ userId: string }>>(
          'SELECT "userId" FROM "user_notifications" WHERE "dedupeKey" = $1',
          [`crew.member_joined:${crewId}:${actorId}`],
        );
        expect(rows).toHaveLength(actorId === owner ? 2 : 1);
        expect(rows.some((row) => row.userId === viewer)).toBe(
          actorId === owner,
        );
      }

      await crew.unblockMember(viewer, target);
      await expect(inbox.unreadCount(viewer)).resolves.toEqual({
        unreadCount: 7,
      });
    } finally {
      await db.query('TRUNCATE "user_notifications"');
      await crew.unblockMember(viewer, target);
      await crew.unblockMember(viewer, owner);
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
