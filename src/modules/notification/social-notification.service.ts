import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { Crew, CrewGather } from '../crews/crew.entity';
import { Flag } from '../flags/flag.entity';
import {
  hasPushTarget,
  PUSH_TARGET_SQL,
  PushService,
  type PushTarget,
} from './push.service';
import { socialAlertText } from './social-notification-text';
import {
  recordUserNotifications,
  withInboxSavepoint,
} from './user-notification.service';

type SocialType = 'flag.status' | 'crew.status' | 'crew.gather';
type DeliveryStatus = 'sent' | 'cancelled' | 'failed';

interface Delivery {
  id: string;
  deviceId: string;
  recipientUserId: string;
  type: SocialType;
  subjectId: string;
  actorUserId: string;
  eventKey: string;
  payload: Record<string, unknown>;
  createdAt: Date;
  leaseUntil: Date;
  attempts: number;
}

/**
 * 설정이 없어 보낼 수 없는 결과는 시도 횟수를 늘리지 않고 15분 뒤 다시 본다(오래된 작업은 EXPIRED).
 * APNs 미설정은 예전에 tick 자체를 건너뛰던 동작과 같다. APNS_CONFIGURATION_ERROR는 기존대로 둔다.
 */
const NOT_CONFIGURED_REASONS: ReadonlySet<string> = new Set([
  'APNS_NOT_CONFIGURED',
  'FCM_NOT_CONFIGURED',
  'FCM_CONFIGURATION_ERROR',
]);

const POLL_MS = 15_000;
const BATCH_SIZE = 50;
const MAX_ATTEMPTS = 6;
const MAX_AGE_MS = 30 * 60_000;

@Injectable()
export class SocialNotificationService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(SocialNotificationService.name);
  private timer?: NodeJS.Timeout;
  private running = false;

  constructor(
    private readonly db: DataSource,
    private readonly push: PushService,
  ) {}

  onModuleInit(): void {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), POLL_MS);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async enqueueFlagStatus(
    manager: EntityManager,
    flag: Flag,
    actorUserId: string,
  ): Promise<void> {
    if (flag.visibility !== 'public' || flag.hidden || flag.ownerPaused) return;
    if (flag.status === 'resting') {
      await manager.query(
        `UPDATE "social_notification_deliveries"
        SET "status" = 'cancelled', "lastErrorCode" = 'FLAG_RESTING'
        WHERE "type" = 'flag.status' AND "subjectId" = $1 AND "status" = 'pending'`,
        [flag.id],
      );
      return;
    }
    const payload = {
      flagId: flag.id,
      status: flag.status,
      zoneId: flag.zoneId,
      zoneLabel: flag.zoneLabel,
      activity: flag.activity,
      actorUserId,
    };
    await this.enqueueStatus(
      manager,
      'flag.status',
      flag.id,
      actorUserId,
      5,
      payload,
      '"flag_follows" r',
      'r."flagId" = $1 AND r."userId" <> $2',
    );
    await withInboxSavepoint(manager, async () => {
      const followers = await manager.query<Array<{ userId: string }>>(
        `SELECT "userId" FROM "flag_follows" WHERE "flagId" = $1 AND "userId" <> $2`,
        [flag.id, actorUserId],
      );
      await recordUserNotifications(
        manager,
        followers.map((row) => row.userId),
        {
          type: 'flag.status',
          festivalId: flag.festivalId,
          ...socialAlertText('flag.status', payload),
          subject: { flagId: flag.id },
          dedupeKey: `flag.status:${flag.id}`,
        },
        true,
      );
    });
  }

  async enqueueCrewStatus(
    manager: EntityManager,
    crew: Crew,
    actorUserId: string,
  ): Promise<void> {
    const members = await manager.query<
      Array<{ nickname: string; zoneId: string | null; state: string | null }>
    >(
      `SELECT "nickname", "zoneId", "state" FROM "crew_members" WHERE "crewId" = $1 AND "userId" = $2`,
      [crew.id, actorUserId],
    );
    const actor = members[0];
    if (!actor || crew.archivedAt) return;
    const payload = {
      crewId: crew.id,
      actorUserId,
      nickname: actor.nickname,
      zoneId: actor.zoneId,
      state: actor.state,
    };
    await this.enqueueStatus(
      manager,
      'crew.status',
      crew.id,
      actorUserId,
      1,
      payload,
      '"crew_members" r',
      `r."crewId" = $1 AND r."userId" <> $2 AND NOT EXISTS (
        SELECT 1 FROM "crew_member_blocks" b JOIN "crews" c ON c."id" = r."crewId"
        WHERE b."userId" = r."userId" AND b."blockedUserId" = $2 AND c."ownerId" <> $2
      )`,
    );
    await withInboxSavepoint(manager, async () => {
      await recordUserNotifications(
        manager,
        await this.otherMembers(manager, crew.id, actorUserId, crew.ownerId),
        {
          type: 'crew.status',
          festivalId: crew.festivalId,
          ...socialAlertText('crew.status', payload),
          subject: { crewId: crew.id, userId: actorUserId },
          dedupeKey: `crew.status:${crew.id}:${actorUserId}`,
        },
        true,
      );
    });
  }

  /** 새 크루원 합류는 푸시 없이 다른 크루원의 알림함에만 남긴다. */
  async enqueueCrewMemberJoined(
    manager: EntityManager,
    crew: Crew,
    joinedUserId: string,
    nickname: string,
  ): Promise<void> {
    if (crew.archivedAt) return;
    await withInboxSavepoint(manager, async () => {
      await recordUserNotifications(
        manager,
        await this.otherMembers(manager, crew.id, joinedUserId, crew.ownerId),
        {
          type: 'crew.member_joined',
          festivalId: crew.festivalId,
          title: '새 크루원 합류',
          body: `${nickname}님이 크루에 합류했어요.`,
          route: `/crews/${crew.id}`,
          subject: { crewId: crew.id, userId: joinedUserId },
          dedupeKey: `crew.member_joined:${crew.id}:${joinedUserId}`,
        },
        true,
      );
    });
  }

  private async otherMembers(
    manager: EntityManager,
    crewId: string,
    userId: string,
    ownerId?: string,
  ): Promise<string[]> {
    const rows = await manager.query<Array<{ userId: string }>>(
      `SELECT "userId" FROM "crew_members" r WHERE "crewId" = $1 AND "userId" <> $2
       ${
         ownerId && userId !== ownerId
           ? `AND NOT EXISTS (
         SELECT 1 FROM "crew_member_blocks" b WHERE b."userId" = r."userId" AND b."blockedUserId" = $2
       )`
           : ''
       }`,
      [crewId, userId],
    );
    return rows.map((row) => row.userId);
  }

  async enqueueCrewGather(
    manager: EntityManager,
    crew: Crew,
    actorUserId: string,
    gather: CrewGather,
  ): Promise<void> {
    if (crew.archivedAt) return;
    const members = await manager.query<Array<{ nickname: string }>>(
      `SELECT "nickname" FROM "crew_members" WHERE "crewId" = $1 AND "userId" = $2`,
      [crew.id, actorUserId],
    );
    if (!members[0]) return;
    const payload = {
      crewId: crew.id,
      gatherId: gather.id,
      actorUserId,
      nickname: members[0].nickname,
      zoneId: gather.zoneId,
    };
    await manager.query(
      `INSERT INTO "social_notification_deliveries"
      ("deviceId", "recipientUserId", "type", "subjectId", "actorUserId", "eventKey", "payload", "nextAttemptAt")
      SELECT d."id", d."userId", 'crew.gather', $1, $2, $3, $4::jsonb, now()
      FROM "crew_members" r JOIN "devices" d ON d."userId" = r."userId"
      WHERE r."crewId" = $1 AND r."userId" <> $2
        AND ($2 = $5::uuid OR NOT EXISTS (
          SELECT 1 FROM "crew_member_blocks" b
          WHERE b."userId" = r."userId" AND b."blockedUserId" = $2
        ))
        AND ${PUSH_TARGET_SQL}
      ON CONFLICT ("deviceId", "eventKey") DO NOTHING`,
      [
        crew.id,
        actorUserId,
        `crew.gather:${gather.id}`,
        JSON.stringify(payload),
        crew.ownerId,
      ],
    );
    await withInboxSavepoint(manager, async () => {
      await recordUserNotifications(
        manager,
        await this.otherMembers(manager, crew.id, actorUserId, crew.ownerId),
        {
          type: 'crew.gather',
          festivalId: crew.festivalId,
          ...socialAlertText('crew.gather', payload),
          subject: {
            crewId: crew.id,
            gatherId: gather.id,
            userId: actorUserId,
          },
          dedupeKey: `crew.gather:${gather.id}`,
        },
      );
    });
  }

  async enqueueCrewDissolved(
    manager: EntityManager,
    crew: Crew,
    actorUserId: string,
  ): Promise<void> {
    await manager.query(
      `UPDATE "social_notification_deliveries"
       SET "status" = 'cancelled', "lastErrorCode" = 'CREW_DISSOLVED'
       WHERE "subjectId" = $1 AND "type" IN ('crew.status', 'crew.gather')
         AND "status" = 'pending'`,
      [crew.id],
    );
    await manager.query(
      `INSERT INTO "social_notification_deliveries"
       ("deviceId", "recipientUserId", "type", "subjectId", "actorUserId", "eventKey", "payload", "nextAttemptAt")
       SELECT d."id", d."userId", 'crew.status', $1, $2, $3, $4::jsonb, now()
       FROM "crew_members" r
       JOIN "users" u ON u."id" = r."userId" AND u."pushOptIn" = true
       JOIN "devices" d ON d."userId" = r."userId"
         AND ${PUSH_TARGET_SQL}
       WHERE r."crewId" = $1
       ON CONFLICT ("deviceId", "eventKey") DO NOTHING`,
      [
        crew.id,
        actorUserId,
        `crew.status:dissolved:${crew.id}`,
        JSON.stringify({ crewId: crew.id, dissolved: true }),
      ],
    );
    await withInboxSavepoint(manager, async () => {
      await recordUserNotifications(
        manager,
        await this.otherMembers(manager, crew.id, actorUserId),
        {
          type: 'crew.status',
          festivalId: crew.festivalId,
          ...socialAlertText('crew.status', {
            crewId: crew.id,
            dissolved: true,
          }),
          subject: { crewId: crew.id },
          dedupeKey: `crew.status:dissolved:${crew.id}`,
        },
      );
    });
  }

  private async enqueueStatus(
    manager: EntityManager,
    type: 'flag.status' | 'crew.status',
    subjectId: string,
    actorUserId: string,
    minutes: number,
    payload: Record<string, unknown>,
    recipientTable: string,
    recipientFilter: string,
  ): Promise<void> {
    // The caller owns the write transaction. This lock serializes updates to the same subject.
    await manager.query(
      'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
      [type, subjectId],
    );
    await manager.query(
      `UPDATE "social_notification_deliveries"
       SET "status" = 'cancelled', "lastErrorCode" = 'ACTOR_CHANGED'
       WHERE "type" = $1 AND "subjectId" = $2 AND "recipientUserId" = $3
         AND "status" = 'pending'`,
      [type, subjectId, actorUserId],
    );
    const params = [
      subjectId,
      actorUserId,
      type,
      JSON.stringify(payload),
      minutes,
    ];
    const targetSql = `SELECT d."id" AS "deviceId", d."userId" AS "recipientUserId"
      FROM ${recipientTable}
      JOIN "users" u ON u."id" = r."userId" AND u."pushOptIn" = true
      JOIN "devices" d ON d."userId" = r."userId"
        AND ${PUSH_TARGET_SQL}
      WHERE ${recipientFilter}`;
    // Postgres는 쓰지 않는 매개변수의 형식을 정하지 못해 42P18로 실패하므로 payload($4)를 빼고 보낸다.
    await manager.query(
      `WITH targets AS (${targetSql})
      UPDATE "social_notification_deliveries" n
      SET "status" = 'cancelled', "lastErrorCode" = 'SUPERSEDED'
      FROM targets t
      WHERE n."deviceId" = t."deviceId" AND n."recipientUserId" = t."recipientUserId"
        AND n."type" = $3 AND n."subjectId" = $1 AND n."status" = 'pending'
        AND n."createdAt" <= now() - ($4 * interval '1 minute')`,
      [subjectId, actorUserId, type, minutes],
    );
    await manager.query(
      `WITH targets AS (${targetSql})
      UPDATE "social_notification_deliveries" n
      SET "payload" = $4::jsonb, "actorUserId" = $2
      FROM targets t
      WHERE n."deviceId" = t."deviceId" AND n."recipientUserId" = t."recipientUserId"
        AND n."type" = $3 AND n."subjectId" = $1 AND n."status" = 'pending'
        AND n."createdAt" > now() - ($5 * interval '1 minute')`,
      params,
    );
    // $3을 열 값과 문자열 연결에 함께 쓰면 Postgres가 형식을 하나로 정하지 못해 42P08로 실패하므로 형식을 밝힌다.
    await manager.query(
      `WITH targets AS (${targetSql})
      INSERT INTO "social_notification_deliveries"
        ("deviceId", "recipientUserId", "type", "subjectId", "actorUserId", "eventKey", "payload", "nextAttemptAt")
      SELECT t."deviceId", t."recipientUserId", $3::varchar, $1, $2,
        $3::varchar || ':' || $1 || ':' || gen_random_uuid()::text, $4::jsonb,
        now() + ($5 * interval '1 minute')
      FROM targets t
      WHERE NOT EXISTS (
        SELECT 1 FROM "social_notification_deliveries" n
        WHERE n."deviceId" = t."deviceId" AND n."recipientUserId" = t."recipientUserId"
          AND n."type" = $3::varchar AND n."subjectId" = $1 AND n."status" = 'pending'
          AND n."createdAt" > now() - ($5 * interval '1 minute')
      )`,
      params,
    );
  }

  async tick(): Promise<void> {
    if (this.running || !this.push.isConfigured()) return;
    this.running = true;
    try {
      for (let i = 0; i < BATCH_SIZE; i++) {
        const job = await this.claim();
        if (!job) break;
        await this.deliver(job);
      }
    } catch {
      this.logger.error('소셜 알림 작업 처리에 실패했습니다.');
    } finally {
      this.running = false;
    }
  }

  /**
   * TypeORM Postgres는 최상위 UPDATE에 [rows, rowCount]를 돌려주므로 SELECT로 감싸 행만 받는다.
   * 리스 시각은 JS Date와 같은 밀리초로 잘라 `"leaseUntil" = $2` 비교가 맞게 한다.
   */
  async claim(): Promise<Delivery | null> {
    const jobs = await this.db.query<Delivery[]>(`WITH due AS (
      SELECT "id" FROM "social_notification_deliveries"
      WHERE ("status" = 'pending' AND "nextAttemptAt" <= now())
         OR ("status" = 'leased' AND "leaseUntil" <= now())
      ORDER BY "nextAttemptAt", "id" LIMIT 1 FOR UPDATE SKIP LOCKED
    ), claimed AS (
      UPDATE "social_notification_deliveries" n
      SET "status" = 'leased',
        "leaseUntil" = date_trunc('milliseconds', now() + interval '2 minutes')
      FROM due WHERE n."id" = due."id" RETURNING n.*
    ) SELECT * FROM claimed`);
    return jobs[0] ?? null;
  }

  async deliver(job: Delivery, now = new Date()): Promise<void> {
    if (now.getTime() - new Date(job.createdAt).getTime() > MAX_AGE_MS) {
      await this.finish(job, 'cancelled', 'EXPIRED');
      return;
    }
    const rows = await this.db.query<PushTarget[]>(
      `SELECT d."platform", d."apnsToken", d."apnsEnvironment", d."fcmToken"
      FROM "social_notification_deliveries" n
      JOIN "devices" d ON d."id" = n."deviceId" AND d."userId" = n."recipientUserId"
        AND ((n."type" = 'flag.status' AND d."notifyFlagStatus" = true)
          OR (n."type" = 'crew.status' AND d."notifyCrewStatus" = true)
          OR (n."type" = 'crew.gather' AND d."notifyCrewGather" = true))
      JOIN "users" u ON u."id" = n."recipientUserId"
        AND (n."type" = 'crew.gather' OR u."pushOptIn" = true)
      WHERE n."id" = $1 AND n."status" = 'leased' AND n."leaseUntil" = $2
        AND ${PUSH_TARGET_SQL}
        AND ((n."type" = 'flag.status' AND EXISTS (
          SELECT 1 FROM "flag_follows" f JOIN "flags" flag ON flag."id" = f."flagId"
          WHERE f."flagId" = n."subjectId" AND f."userId" = n."recipientUserId"
            AND flag."visibility" = 'public' AND flag."hidden" = false
            AND flag."ownerPaused" = false
            AND flag."status" <> 'resting'))
          OR (n."type" = 'crew.status'
              AND n."eventKey" = 'crew.status:dissolved:' || n."subjectId"
              AND n."payload"->>'dissolved' = 'true')
          OR (n."type" IN ('crew.status', 'crew.gather') AND EXISTS (
            SELECT 1 FROM "crew_members" m JOIN "crews" c ON c."id" = m."crewId"
            WHERE m."crewId" = n."subjectId" AND m."userId" = n."recipientUserId"
              AND c."archivedAt" IS NULL
              AND (c."ownerId" = n."actorUserId" OR NOT EXISTS (
                SELECT 1 FROM "crew_member_blocks" b
                WHERE b."userId" = n."recipientUserId" AND b."blockedUserId" = n."actorUserId"
              )))))`,
      [job.id, job.leaseUntil],
    );
    const target = rows[0];
    if (!hasPushTarget(target)) {
      await this.finish(job, 'cancelled', 'TARGET_UNAVAILABLE');
      return;
    }
    let result: Awaited<ReturnType<PushService['sendSocialNotification']>>;
    try {
      result = await this.push.sendSocialNotification(target, {
        type: job.type,
        payload: job.payload,
        eventKey: job.eventKey,
      });
    } catch {
      await this.retryOrFail(job, 'APNS_ERROR');
      return;
    }
    if (result.accepted) {
      await this.finish(job, 'sent', null);
    } else if (result.reason && NOT_CONFIGURED_REASONS.has(result.reason)) {
      await this.postpone(job, result.reason);
    } else if (result.permanent) {
      if (target.platform === 'android') {
        await this.db.query(
          `UPDATE "devices" SET "fcmToken" = NULL
          WHERE "id" = $1 AND "fcmToken" = $2`,
          [job.deviceId, target.fcmToken],
        );
      } else {
        await this.db.query(
          `UPDATE "devices" SET "apnsToken" = NULL, "apnsEnvironment" = NULL
          WHERE "id" = $1 AND "apnsToken" = $2 AND "apnsEnvironment" = $3`,
          [job.deviceId, target.apnsToken, target.apnsEnvironment],
        );
      }
      await this.finish(job, 'failed', result.reason ?? 'APNS_REJECTED');
    } else {
      await this.retryOrFail(job, result.reason ?? 'APNS_REJECTED');
    }
  }

  private async retryOrFail(job: Delivery, reason: string): Promise<void> {
    if (job.attempts + 1 >= MAX_ATTEMPTS) {
      await this.finish(job, 'failed', reason);
      return;
    }
    const minutes = Math.min(2 ** (job.attempts + 1), 30);
    await this.db.query(
      `UPDATE "social_notification_deliveries"
      SET "status" = 'pending', "attempts" = "attempts" + 1,
        "nextAttemptAt" = now() + ($3 * interval '1 minute'),
        "leaseUntil" = NULL, "lastErrorCode" = $4
      WHERE "id" = $1 AND "status" = 'leased' AND "leaseUntil" = $2`,
      [job.id, job.leaseUntil, minutes, reason.slice(0, 128)],
    );
  }

  /** 시도 횟수를 늘리지 않고 15분 뒤 다시 본다. */
  private async postpone(job: Delivery, reason: string): Promise<void> {
    await this.db.query(
      `UPDATE "social_notification_deliveries"
      SET "status" = 'pending',
        "nextAttemptAt" = now() + interval '15 minutes',
        "leaseUntil" = NULL, "lastErrorCode" = $3
      WHERE "id" = $1 AND "status" = 'leased' AND "leaseUntil" = $2`,
      [job.id, job.leaseUntil, reason.slice(0, 128)],
    );
  }

  private async finish(
    job: Delivery,
    status: DeliveryStatus,
    reason: string | null,
  ): Promise<void> {
    await this.db.query(
      `UPDATE "social_notification_deliveries"
      SET "status" = $3::varchar, "attempts" = "attempts" + 1,
        "sentAt" = CASE WHEN $3::varchar = 'sent' THEN now() ELSE NULL END,
        "leaseUntil" = NULL, "lastErrorCode" = $4
      WHERE "id" = $1 AND "status" = 'leased' AND "leaseUntil" = $2`,
      [job.id, job.leaseUntil, status, reason?.slice(0, 128) ?? null],
    );
  }
}
