import { SocialNotificationService } from './social-notification.service';

jest.mock('./apns.service', () => ({ ApnsService: class {} }));
jest.mock('./fcm.service', () => ({ FcmService: class {} }));

describe('SocialNotificationService', () => {
  const crewId = 'crew_123';
  const actorUserId = '11111111-1111-4111-8111-111111111111';
  const leaseUntil = new Date('2026-11-20T03:02:00Z');
  const job = {
    id: '22222222-2222-4222-8222-222222222222',
    deviceId: '33333333-3333-4333-8333-333333333333',
    recipientUserId: '44444444-4444-4444-8444-444444444444',
    type: 'crew.gather' as const,
    subjectId: crewId,
    actorUserId,
    eventKey: 'crew.gather:gather_123',
    payload: {
      crewId,
      gatherId: 'gather_123',
      actorUserId,
      zoneId: 'zone_123',
    },
    createdAt: new Date('2026-11-20T02:59:00Z'),
    leaseUntil,
    attempts: 0,
  };

  function setup() {
    const query = jest
      .fn<Promise<unknown>, [string, unknown[]?]>()
      .mockResolvedValue([]);
    const sendSocialNotification = jest
      .fn()
      .mockResolvedValue({ accepted: true, permanent: false });
    // 가짜 PushService: iOS는 기존 APNs 목에 (토큰, 환경, 입력)으로, Android는 fcmSend에 (FCM 토큰, 입력)으로 넘긴다.
    const fcmSend = jest
      .fn()
      .mockResolvedValue({ accepted: true, permanent: false });
    const isConfigured = jest.fn().mockReturnValue(true);
    const push = {
      isConfigured,
      sendSocialNotification: (
        target: {
          platform?: string;
          apnsToken?: string | null;
          apnsEnvironment?: string | null;
          fcmToken?: string | null;
        },
        input: unknown,
      ): unknown =>
        target.platform === 'android'
          ? fcmSend(target.fcmToken, input)
          : sendSocialNotification(
              target.apnsToken,
              target.apnsEnvironment,
              input,
            ),
    };
    const service = new SocialNotificationService(
      { query } as never,
      push as never,
    );
    return { service, query, sendSocialNotification, fcmSend, isConfigured };
  }

  it('enqueues status in the caller transaction with opt-in, per-device merge, and a fixed first-event delay', async () => {
    const { service } = setup();
    const query = jest
      .fn<Promise<unknown>, [string, unknown[]?]>()
      .mockResolvedValue([]);
    await service.enqueueFlagStatus(
      { query } as never,
      {
        id: 'flag_123',
        visibility: 'public',
        hidden: false,
        status: 'active',
        zoneId: 'zone_123',
        activity: 'sing',
      } as never,
      actorUserId,
    );
    expect(query).toHaveBeenCalledTimes(8);
    expect(query.mock.calls[0][0]).toContain('pg_advisory_xact_lock');
    expect(query.mock.calls[1][0]).toContain('ACTOR_CHANGED');
    expect(query.mock.calls[2][0]).toContain('SUPERSEDED');
    expect(query.mock.calls[3][0]).toContain('SET "payload" = $4::jsonb');
    expect(query.mock.calls[4][0]).toContain('u."pushOptIn" = true');
    expect(query.mock.calls[4][0]).toContain('now() + ($5 * interval');
    expect(query.mock.calls[4][1]?.[4]).toBe(5);
  });

  it('sends exactly the parameters each status query references', async () => {
    const query = jest
      .fn<Promise<unknown>, [string, unknown[]?]>()
      .mockResolvedValue([]);
    const { service } = setup();
    await service.enqueueFlagStatus(
      { query } as never,
      {
        id: 'flag_123',
        visibility: 'public',
        hidden: false,
        status: 'active',
        zoneId: 'zone_123',
        activity: 'sing',
      } as never,
      actorUserId,
    );
    // 쓰지 않는 매개변수가 있으면 Postgres가 형식을 정하지 못해 42P18로 실패한다.
    for (const [sql, params = []] of query.mock.calls) {
      const used = new Set(
        [...sql.matchAll(/\$(\d+)/g)].map((match) => Number(match[1])),
      );
      expect(params.length).toBe(used.size === 0 ? 0 : Math.max(...used));
      for (let index = 1; index <= params.length; index++)
        expect(used.has(index)).toBe(true);
    }
  });

  it('types the status type parameter wherever the insert reuses it', async () => {
    const query = jest
      .fn<Promise<unknown>, [string, unknown[]?]>()
      .mockResolvedValue([]);
    const { service } = setup();
    await service.enqueueFlagStatus(
      { query } as never,
      {
        id: 'flag_123',
        visibility: 'public',
        hidden: false,
        status: 'active',
        zoneId: 'zone_123',
        activity: 'sing',
      } as never,
      actorUserId,
    );
    const insert = query.mock.calls.find(([sql]) => sql.includes('INSERT'));
    // 열 값과 문자열 연결에 같은 매개변수를 형식 없이 쓰면 Postgres가 42P08로 실패한다.
    expect(insert?.[0]).toContain('$3::varchar ||');
    expect(insert?.[0].match(/\$3(?!::varchar)/g)).toBeNull();
  });

  it('excludes resting flags and cancels pending status jobs', async () => {
    const { service } = setup();
    const query = jest
      .fn<Promise<unknown>, [string, unknown[]?]>()
      .mockResolvedValue([]);
    await service.enqueueFlagStatus(
      { query } as never,
      {
        id: 'flag_123',
        visibility: 'public',
        hidden: false,
        status: 'resting',
      } as never,
      actorUserId,
    );
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toContain('FLAG_RESTING');
  });

  it('uses a one-minute crew status window and excludes the actor', async () => {
    const { service } = setup();
    const query = jest
      .fn<Promise<unknown>, [string, unknown[]?]>()
      .mockResolvedValueOnce([
        { nickname: '요청자', zoneId: 'zone_123', state: 'here' },
      ])
      .mockResolvedValue([]);
    await service.enqueueCrewStatus(
      { query } as never,
      { id: crewId, archivedAt: null } as never,
      actorUserId,
    );
    expect(query.mock.calls[5][0]).toContain(
      'r."crewId" = $1 AND r."userId" <> $2',
    );
    expect(query.mock.calls[5][1]?.[4]).toBe(1);
    expect(JSON.parse(String(query.mock.calls[5][1]?.[3]))).toMatchObject({
      nickname: '요청자',
      state: 'here',
    });
  });

  it('enqueues gather immediately for other crew members without opt-in', async () => {
    const { service } = setup();
    const query = jest
      .fn<Promise<unknown>, [string, unknown[]?]>()
      .mockResolvedValueOnce([{ nickname: '요청자' }])
      .mockResolvedValue([]);
    await service.enqueueCrewGather(
      { query } as never,
      { id: crewId, archivedAt: null } as never,
      actorUserId,
      { id: 'gather_123', zoneId: 'zone_123' } as never,
    );
    expect(query.mock.calls[1][0]).toContain('now()');
    expect(query.mock.calls[1][0]).toContain('r."userId" <> $2');
    expect(query.mock.calls[1][0]).not.toContain('pushOptIn');
    expect(query.mock.calls[1][1]?.[2]).toBe('crew.gather:gather_123');
  });

  it('snapshots all current crew members for a dissolution notice', async () => {
    const { service } = setup();
    const query = jest
      .fn<Promise<unknown>, [string, unknown[]?]>()
      .mockResolvedValue([]);
    await service.enqueueCrewDissolved(
      { query } as never,
      { id: crewId } as never,
      actorUserId,
    );
    expect(query.mock.calls[0][0]).toContain('CREW_DISSOLVED');
    expect(query.mock.calls[1][0]).toContain('FROM "crew_members" r');
    expect(query.mock.calls[1][0]).toContain('r."crewId" = $1');
    expect(query.mock.calls[1][0]).not.toContain('r."userId" <> $2');
    expect(query.mock.calls[1][0]).toContain('u."pushOptIn" = true');
    expect(query.mock.calls[1][1]?.[2]).toBe(`crew.status:dissolved:${crewId}`);
  });

  describe('inbox records', () => {
    const followerId = '55555555-5555-4555-8555-555555555555';
    const inboxCall = (query: jest.Mock) =>
      query.mock.calls.find(([sql]) =>
        String(sql).includes('INSERT INTO "user_notifications"'),
      ) as [string, unknown[]] | undefined;

    it('merges flag status per flag for followers except the actor', async () => {
      const { service } = setup();
      const query = jest.fn((sql: string) =>
        Promise.resolve(
          sql.startsWith('SELECT "userId" FROM "flag_follows"')
            ? [{ userId: followerId }]
            : [],
        ),
      );
      await service.enqueueFlagStatus(
        { query } as never,
        {
          id: 'flag_123',
          festivalId: 'fst_2026',
          visibility: 'public',
          hidden: false,
          status: 'active',
          zoneId: 'zone_123',
          activity: 'sing',
        } as never,
        actorUserId,
      );
      const follower = query.mock.calls.find(([sql]) =>
        sql.startsWith('SELECT "userId" FROM "flag_follows"'),
      ) as unknown as [string, unknown[]];
      expect(follower[1]).toEqual(['flag_123', actorUserId]);
      const insert = inboxCall(query)!;
      expect(insert[0]).toContain('DO UPDATE SET');
      expect(insert[1]).toEqual([
        [followerId],
        'flag.status',
        'fst_2026',
        '깃발 상태 변경',
        '깃발 상태가 active(으)로 변경됐어요.',
        '/flags/flag_123',
        JSON.stringify({ flagId: 'flag_123' }),
        'flag.status:flag_123',
      ]);
    });

    it('puts the written flag place into the status text and payload', async () => {
      const { service } = setup();
      const query = jest.fn((sql: string) =>
        Promise.resolve(
          sql.startsWith('SELECT "userId" FROM "flag_follows"')
            ? [{ userId: followerId }]
            : [],
        ),
      );
      await service.enqueueFlagStatus(
        { query } as never,
        {
          id: 'flag_123',
          festivalId: 'fst_2026',
          visibility: 'public',
          hidden: false,
          status: 'active',
          zoneId: null,
          zoneLabel: '매표소 앞',
          activity: 'sing',
        } as never,
        actorUserId,
      );
      expect(inboxCall(query)![1][4]).toBe(
        '깃발 상태가 active(으)로 변경됐어요. 위치: 매표소 앞',
      );
      const delivery = query.mock.calls.find(([sql]) =>
        String(sql).includes('INSERT INTO "social_notification_deliveries"'),
      ) as unknown as [string, unknown[]];
      expect(JSON.stringify(delivery[1])).toContain('매표소 앞');
    });

    it('keeps the status push queue when the inbox write fails', async () => {
      const { service } = setup();
      const query = jest.fn((sql: string) =>
        sql.startsWith('SELECT "userId" FROM "flag_follows"')
          ? Promise.reject(new Error('inbox down'))
          : Promise.resolve([]),
      );
      await expect(
        service.enqueueFlagStatus(
          { query } as never,
          {
            id: 'flag_123',
            festivalId: 'fst_2026',
            visibility: 'public',
            hidden: false,
            status: 'active',
          } as never,
          actorUserId,
        ),
      ).resolves.toBeUndefined();
      const sqls = query.mock.calls.map(([sql]) => sql);
      expect(
        sqls.some((sql) =>
          sql.includes('INSERT INTO "social_notification_deliveries"'),
        ),
      ).toBe(true);
      expect(sqls).toContain(
        'ROLLBACK TO SAVEPOINT "user_notifications_record"',
      );
      expect(inboxCall(query)).toBeUndefined();
    });

    it('does not record hidden, owner-paused or resting flags', async () => {
      const { service } = setup();
      const query = jest.fn().mockResolvedValue([{ userId: followerId }]);
      for (const flag of [
        { hidden: true, status: 'active' },
        { hidden: false, ownerPaused: true, status: 'active' },
        { hidden: false, status: 'resting' },
      ])
        await service.enqueueFlagStatus(
          { query } as never,
          { id: 'flag_123', visibility: 'public', ...flag } as never,
          actorUserId,
        );
      expect(inboxCall(query)).toBeUndefined();
    });

    it.each([
      [
        'status',
        (service: SocialNotificationService, query: jest.Mock) =>
          service.enqueueCrewStatus(
            { query } as never,
            { id: crewId, festivalId: 'fst_2026', archivedAt: null } as never,
            actorUserId,
          ),
        'crew.status',
        `crew.status:${crewId}:${actorUserId}`,
        true,
      ],
      [
        'gather',
        (service: SocialNotificationService, query: jest.Mock) =>
          service.enqueueCrewGather(
            { query } as never,
            { id: crewId, festivalId: 'fst_2026', archivedAt: null } as never,
            actorUserId,
            { id: 'gather_123', zoneId: 'zone_123' } as never,
          ),
        'crew.gather',
        'crew.gather:gather_123',
        false,
      ],
      [
        'dissolution',
        (service: SocialNotificationService, query: jest.Mock) =>
          service.enqueueCrewDissolved(
            { query } as never,
            { id: crewId, festivalId: 'fst_2026' } as never,
            actorUserId,
          ),
        'crew.status',
        `crew.status:dissolved:${crewId}`,
        false,
      ],
      [
        'member join',
        (service: SocialNotificationService, query: jest.Mock) =>
          service.enqueueCrewMemberJoined(
            { query } as never,
            { id: crewId, festivalId: 'fst_2026', archivedAt: null } as never,
            actorUserId,
            '새친구',
          ),
        'crew.member_joined',
        `crew.member_joined:${crewId}:${actorUserId}`,
        true,
      ],
    ])(
      'records crew %s for other members only',
      async (_name, run, type, dedupeKey, replace) => {
        const { service } = setup();
        const query = jest.fn((sql: string) =>
          Promise.resolve(
            sql.startsWith('SELECT "nickname"')
              ? [{ nickname: '요청자', zoneId: null, state: 'here' }]
              : sql.startsWith('SELECT "userId" FROM "crew_members"')
                ? [{ userId: followerId }]
                : [],
          ),
        );
        await run(service, query);
        const members = query.mock.calls.find(([sql]) =>
          sql.startsWith('SELECT "userId" FROM "crew_members"'),
        ) as unknown as [string, unknown[]];
        expect(members[0]).toContain('"userId" <> $2');
        expect(members[1]).toEqual([crewId, actorUserId]);
        const insert = inboxCall(query)!;
        expect(insert[1][0]).toEqual([followerId]);
        expect(insert[1][1]).toBe(type);
        expect(insert[1][2]).toBe('fst_2026');
        expect(insert[1][7]).toBe(dedupeKey);
        if (type === 'crew.gather') {
          expect(JSON.parse(String(insert[1][6]))).toMatchObject({
            userId: actorUserId,
          });
        }
        expect(insert[0].includes('DO UPDATE SET')).toBe(replace);
      },
    );

    it('skips member-join records for an archived crew', async () => {
      const { service } = setup();
      const query = jest.fn().mockResolvedValue([{ userId: followerId }]);
      await service.enqueueCrewMemberJoined(
        { query } as never,
        { id: crewId, archivedAt: new Date() } as never,
        actorUserId,
        '새친구',
      );
      expect(query).not.toHaveBeenCalled();
    });
  });

  it('delivers a queued dissolution notice after the crew is deleted', async () => {
    const { service, query, sendSocialNotification } = setup();
    query.mockResolvedValueOnce([
      { apnsToken: 'aabb', apnsEnvironment: 'sandbox' },
    ]);
    const dissolved = {
      ...job,
      type: 'crew.status' as const,
      eventKey: `crew.status:dissolved:${crewId}`,
      payload: { crewId, dissolved: true },
    };
    await service.deliver(dissolved, new Date('2026-11-20T03:00:00Z'));
    expect(query.mock.calls[0][0]).toContain(
      'n."eventKey" = \'crew.status:dissolved:\' || n."subjectId"',
    );
    expect(sendSocialNotification).toHaveBeenCalledWith('aabb', 'sandbox', {
      type: 'crew.status',
      payload: dissolved.payload,
      eventKey: dissolved.eventKey,
    });
  });

  it('rechecks device account, membership and token before sending', async () => {
    const { service, query, sendSocialNotification } = setup();
    await service.deliver(job, new Date('2026-11-20T03:00:00Z'));
    expect(query.mock.calls[0][0]).toContain(
      'd."userId" = n."recipientUserId"',
    );
    expect(query.mock.calls[0][0]).toContain('"crew_members"');
    // 기기 알림 설정에서 끈 종류는 발송 대상이 되지 않는다.
    expect(query.mock.calls[0][0]).toContain('d."notifyFlagStatus" = true');
    expect(query.mock.calls[0][0]).toContain('d."notifyCrewStatus" = true');
    expect(query.mock.calls[0][0]).toContain('d."notifyCrewGather" = true');
    expect(sendSocialNotification).not.toHaveBeenCalled();
    expect(query.mock.calls[1][1]).toEqual([
      job.id,
      leaseUntil,
      'cancelled',
      'TARGET_UNAVAILABLE',
    ]);
  });

  it('clears only the rejected token and fails a permanent APNs rejection', async () => {
    const { service, query, sendSocialNotification } = setup();
    query.mockResolvedValueOnce([
      { apnsToken: 'aabb', apnsEnvironment: 'sandbox' },
    ]);
    sendSocialNotification.mockResolvedValueOnce({
      accepted: false,
      permanent: true,
      reason: 'Unregistered',
    });
    await service.deliver(job, new Date('2026-11-20T03:00:00Z'));
    expect(query.mock.calls[1][0]).toContain(
      '"apnsToken" = $2 AND "apnsEnvironment" = $3',
    );
    expect(query.mock.calls[1][1]).toEqual([job.deviceId, 'aabb', 'sandbox']);
    expect(query.mock.calls[2][1]).toEqual([
      job.id,
      leaseUntil,
      'failed',
      'Unregistered',
    ]);
  });

  it('bounds transient APNs retries', async () => {
    const { service, query, sendSocialNotification } = setup();
    query.mockResolvedValueOnce([
      { apnsToken: 'aabb', apnsEnvironment: 'sandbox' },
    ]);
    sendSocialNotification.mockRejectedValueOnce(new Error('timeout'));
    await service.deliver(
      { ...job, attempts: 5 },
      new Date('2026-11-20T03:00:00Z'),
    );
    expect(query.mock.calls[1][1]).toEqual([
      job.id,
      leaseUntil,
      'failed',
      'APNS_ERROR',
    ]);
  });

  describe('Android(FCM) 대상', () => {
    const androidTarget = {
      platform: 'android',
      apnsToken: null,
      apnsEnvironment: null,
      fcmToken: 'fcm-token',
    };
    const at = new Date('2026-11-20T03:00:00Z');

    it('예약 SQL 세 곳과 발송 확인 SQL이 iOS APNs 기기와 Android FCM 기기를 함께 고른다', async () => {
      const { service } = setup();
      const query = jest
        .fn<Promise<unknown>, [string, unknown[]?]>()
        .mockResolvedValue([]);
      await service.enqueueFlagStatus(
        { query } as never,
        {
          id: 'flag_123',
          visibility: 'public',
          hidden: false,
          status: 'active',
          zoneId: 'zone_123',
          activity: 'sing',
        } as never,
        actorUserId,
      );
      query.mockResolvedValueOnce([{ nickname: '요청자' }]);
      await service.enqueueCrewGather(
        { query } as never,
        { id: crewId, archivedAt: null } as never,
        actorUserId,
        { id: 'gather_123', zoneId: 'zone_123' } as never,
      );
      await service.enqueueCrewDissolved(
        { query } as never,
        { id: crewId } as never,
        actorUserId,
      );
      const inserts = query.mock.calls
        .map(([sql]) => sql)
        .filter((sql) =>
          sql.includes('INSERT INTO "social_notification_deliveries"'),
        );
      expect(inserts.length).toBeGreaterThanOrEqual(3);
      for (const sql of inserts) {
        expect(sql).toContain(
          `d."platform" = 'android' AND d."fcmToken" IS NOT NULL`,
        );
        expect(sql).toContain(
          `d."platform" = 'ios' AND d."apnsToken" IS NOT NULL`,
        );
      }

      const { service: sender, query: deliverQuery } = setup();
      await sender.deliver(job, at);
      expect(deliverQuery.mock.calls[0][0]).toContain(
        'd."platform", d."apnsToken", d."apnsEnvironment", d."fcmToken"',
      );
      expect(deliverQuery.mock.calls[0][0]).toContain(
        `d."platform" = 'android' AND d."fcmToken" IS NOT NULL`,
      );
    });

    it('Android만: FCM으로 보내고 APNs는 부르지 않는다', async () => {
      const { service, query, sendSocialNotification, fcmSend } = setup();
      query.mockResolvedValueOnce([androidTarget]);
      await service.deliver(job, at);
      expect(fcmSend).toHaveBeenCalledWith('fcm-token', {
        type: job.type,
        payload: job.payload,
        eventKey: job.eventKey,
      });
      expect(sendSocialNotification).not.toHaveBeenCalled();
      expect(query.mock.calls[1][1]).toEqual([
        job.id,
        leaseUntil,
        'sent',
        null,
      ]);
    });

    it('혼합: iOS 작업은 APNs, Android 작업은 FCM으로 간다', async () => {
      const { service, query, sendSocialNotification, fcmSend } = setup();
      query
        .mockResolvedValueOnce([
          {
            platform: 'ios',
            apnsToken: 'aabb',
            apnsEnvironment: 'sandbox',
            fcmToken: null,
          },
        ])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([androidTarget]);
      await service.deliver(job, at);
      await service.deliver(job, at);
      expect(sendSocialNotification).toHaveBeenCalledTimes(1);
      expect(sendSocialNotification).toHaveBeenCalledWith(
        'aabb',
        'sandbox',
        expect.objectContaining({ type: job.type }),
      );
      expect(fcmSend).toHaveBeenCalledTimes(1);
    });

    it('FCM 무효 토큰(permanent)은 그 fcmToken만 지우고 APNs 열은 건드리지 않는다', async () => {
      const { service, query, fcmSend } = setup();
      query.mockResolvedValueOnce([androidTarget]);
      fcmSend.mockResolvedValueOnce({
        accepted: false,
        permanent: true,
        reason: 'FCM_UNREGISTERED',
      });
      await service.deliver(job, at);
      expect(query.mock.calls[1][0]).toContain('"fcmToken" = NULL');
      expect(query.mock.calls[1][0]).toContain('"fcmToken" = $2');
      expect(query.mock.calls[1][0]).not.toContain('"apnsToken"');
      expect(query.mock.calls[1][1]).toEqual([job.deviceId, 'fcm-token']);
      expect(query.mock.calls[2][1]).toEqual([
        job.id,
        leaseUntil,
        'failed',
        'FCM_UNREGISTERED',
      ]);
    });

    it.each(['FCM_NOT_CONFIGURED', 'FCM_CONFIGURATION_ERROR'])(
      '%s는 토큰을 지우지 않고 시도 횟수 없이 15분 뒤 다시 본다',
      async (reason) => {
        const { service, query, fcmSend } = setup();
        query.mockResolvedValueOnce([androidTarget]);
        fcmSend.mockResolvedValueOnce({
          accepted: false,
          permanent: false,
          reason,
        });
        await service.deliver({ ...job, attempts: 5 }, at);
        expect(query).toHaveBeenCalledTimes(2);
        expect(query.mock.calls[1][0]).toContain("interval '15 minutes'");
        expect(query.mock.calls[1][0]).not.toContain('"attempts"');
        expect(query.mock.calls[1][1]).toEqual([job.id, leaseUntil, reason]);
      },
    );

    it.each([
      'FCM_HTTP_503',
      'FCM_QUOTA_EXCEEDED',
      'FCM_NETWORK_ERROR',
      'FCM_INVALID_ARGUMENT',
    ])('%s는 토큰을 유지하고 제한된 횟수로 재시도한다', async (reason) => {
      const { service, query, fcmSend } = setup();
      query.mockResolvedValueOnce([androidTarget]);
      fcmSend.mockResolvedValueOnce({
        accepted: false,
        permanent: false,
        reason,
      });
      await service.deliver(job, at);
      expect(query).toHaveBeenCalledTimes(2);
      expect(query.mock.calls[1][0]).toContain('"attempts" = "attempts" + 1');
      expect(query.mock.calls[1][1]).toEqual([job.id, leaseUntil, 2, reason]);
    });

    it('APNs · FCM 둘 다 없으면 작업을 선점하지 않는다', async () => {
      const { service, query, isConfigured } = setup();
      isConfigured.mockReturnValue(false);
      await service.tick();
      expect(query).not.toHaveBeenCalled();
    });
  });
});
