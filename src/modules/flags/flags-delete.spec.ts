import { ConfigService } from '@nestjs/config';
import { DataSource, Repository } from 'typeorm';
import {
  AdminFestival,
  AdminFestivalVersion,
} from '../admin/festival/festival.entity';
import { AdminAuditService } from '../admin/audit/admin-audit.service';
import { User } from '../auth/entity/user.entity';
import { ImageStorageService } from '../storage/image-storage.service';
import { SocialNotificationService } from '../notification/social-notification.service';
import { LiveActivityService } from '../notification/live-activity.service';
import { CacheService } from '../redis/service/cache.service';
import {
  Flag,
  FlagBearer,
  FlagBearerCode,
  FlagClaimAttempt,
  FlagFollow,
  FlagPin,
  FlagReport,
  FlagStatusEvent,
} from './flag.entity';
import { FlagClaimThrottleService } from './flag-claim-throttle.service';
import { FlagPackSyncService } from './flag-pack-sync.service';
import { FlagsService } from './flags.service';

describe('FlagsService.deleteFlag', () => {
  const festivalId = 'fst_12345678';
  const base = {
    id: festivalId,
    name: 'Festival',
    venue: 'Venue',
    timezone: 'Asia/Seoul',
    days: [
      {
        date: '2026-11-20',
        startsAt: '2026-11-20T12:00:00+09:00',
        endsAt: '2026-11-20T22:00:00+09:00',
      },
    ],
    flagsEnabled: true,
    stages: [{ id: 'stg_12345678', name: 'Main', order: 1 }],
    sets: [],
    zones: [],
    flags: [{ id: 'flg_1234567890', name: 'Blue Flag' }],
    checklist: [],
    rules: [],
    mapImageUrl: null,
    mapAspect: null,
    source: { name: 'Official', verifiedAt: '2026-11-18T12:00:00+09:00' },
  };
  let flag: Flag | null;
  let festival: AdminFestival;
  let bearerRows: { userId: string; createdAt: Date }[];
  const calls: string[] = [];
  const deleted = (name: string) =>
    jest.fn(() => {
      calls.push(name);
      return Promise.resolve({ affected: 1 });
    });
  const flagRepo = {
    find: jest.fn(() => Promise.resolve(flag ? [{ ...flag }] : [])),
    findOne: jest.fn(() => Promise.resolve(flag && { ...flag })),
    update: jest.fn((_: unknown, patch: Partial<Flag>) => {
      if (flag) Object.assign(flag, patch);
      return Promise.resolve({ affected: 1 });
    }),
    delete: jest.fn(() => {
      calls.push('flags');
      flag = null;
      return Promise.resolve({ affected: 1 });
    }),
  };
  const bearerRepo = {
    exists: jest.fn(({ where }: { where: { userId: string } }) =>
      Promise.resolve(bearerRows.some((row) => row.userId === where.userId)),
    ),
    findOne: jest.fn(() =>
      Promise.resolve(
        [...bearerRows].sort(
          (a, b) => a.createdAt.getTime() - b.createdAt.getTime(),
        )[0] ?? null,
      ),
    ),
    delete: deleted('flag_bearers'),
  };
  const pinRepo = {
    update: jest.fn(() => {
      calls.push('flag_pins');
      return Promise.resolve({ affected: 1 });
    }),
  };
  const repos = new Map<unknown, unknown>([
    [Flag, flagRepo],
    [FlagBearer, bearerRepo],
    [FlagPin, pinRepo],
    [FlagBearerCode, { delete: deleted('flag_bearer_codes') }],
    [FlagFollow, { delete: deleted('flag_follows') }],
    [FlagReport, { delete: deleted('flag_reports') }],
    [FlagStatusEvent, { delete: deleted('flag_status_events') }],
    [
      AdminFestival,
      {
        findOne: jest.fn(() => Promise.resolve(festival)),
        save: jest.fn((value: AdminFestival) => Promise.resolve(value)),
      },
    ],
    [AdminFestivalVersion, { save: jest.fn().mockResolvedValue(undefined) }],
  ]);
  const manager = {
    query: jest.fn().mockResolvedValue([{ id: 'user' }]),
    getRepository: (entity: unknown) => repos.get(entity),
  };
  const db = {
    transaction: jest.fn((work: (m: typeof manager) => Promise<unknown>) =>
      work(manager),
    ),
  };
  const cache = { invalidatePack: jest.fn().mockResolvedValue(undefined) };
  const packSync = new FlagPackSyncService(
    db as unknown as DataSource,
    cache as unknown as CacheService,
  );
  const images = { delete: jest.fn().mockResolvedValue(undefined) };
  const liveActivity = {
    enqueueFestival: jest.fn().mockResolvedValue(undefined),
  };
  const service = new FlagsService(
    db as unknown as DataSource,
    {} as ConfigService,
    { exists: () => Promise.resolve(false) } as unknown as Repository<Flag>,
    {} as Repository<FlagFollow>,
    {} as Repository<FlagPin>,
    {} as Repository<FlagBearer>,
    {} as Repository<FlagBearerCode>,
    {} as Repository<FlagClaimAttempt>,
    {} as FlagClaimThrottleService,
    {} as Repository<FlagReport>,
    {} as Repository<AdminFestival>,
    {} as Repository<User>,
    images as unknown as ImageStorageService,
    packSync,
    {} as AdminAuditService,
    {} as SocialNotificationService,
    liveActivity as unknown as LiveActivityService,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    calls.length = 0;
    flag = {
      id: 'flg_1234567890',
      festivalId,
      name: 'Blue Flag',
      visibility: 'public',
      hidden: false,
      ownerPaused: false,
      ownerId: 'owner',
      tags: [],
      bio: null,
      followerCount: 0,
      planVisible: true,
      plan: [],
      homeZoneId: null,
      photoUrl: null,
      thumbUrl: null,
      photoKey: 'flags/flg_1234567890/a.webp',
      thumbKey: 'flags/flg_1234567890/a-thumb.webp',
    } as unknown as Flag;
    festival = {
      id: festivalId,
      draft: { ...base },
      draftVersion: 1,
      published: { ...base, packVersion: 1 },
      publishedVersion: 1,
    } as unknown as AdminFestival;
    bearerRows = [
      { userId: 'owner', createdAt: new Date('2026-11-01T00:00:00Z') },
      { userId: 'co', createdAt: new Date('2026-11-02T00:00:00Z') },
    ];
  });

  it('원래 기수가 지우면 연결 행을 정리하고 발행 팩에서 뺀다', async () => {
    await expect(
      service.deleteFlag('flg_1234567890', 'owner'),
    ).resolves.toEqual({ flagId: 'flg_1234567890', deleted: true });
    expect(calls).toEqual([
      'flag_bearer_codes',
      'flag_pins',
      'flag_follows',
      'flag_reports',
      'flag_status_events',
      'flag_bearers',
      'flags',
    ]);
    expect(pinRepo.update).toHaveBeenCalledWith(
      { flagId: 'flg_1234567890' },
      { flagId: null },
    );
    expect(festival.published?.flags).toEqual([]);
    expect(festival.draft.flags).toEqual([]);
    expect(festival.publishedVersion).toBe(2);
    expect(cache.invalidatePack).toHaveBeenCalledWith(festivalId);
    expect(liveActivity.enqueueFestival).toHaveBeenCalledWith(
      festivalId,
      manager,
    );
    expect(images.delete).toHaveBeenCalledWith('flags/flg_1234567890/a.webp');
  });

  it('소유자가 탈퇴한 깃발은 가장 먼저 등록한 기수가 지운다', async () => {
    flag!.ownerId = null;
    await expect(
      service.deleteFlag('flg_1234567890', 'owner'),
    ).resolves.toEqual({ flagId: 'flg_1234567890', deleted: true });
  });

  it('공동 기수는 403 FLAG_NOT_OWNER이고 아무것도 지우지 않는다', async () => {
    await expect(
      service.deleteFlag('flg_1234567890', 'co'),
    ).rejects.toMatchObject({
      status: 403,
      response: { code: 'FLAG_NOT_OWNER' },
    });
    expect(calls).toEqual([]);
    expect(festival.published?.flags).toHaveLength(1);
  });

  it('기수가 아니면 403 FLAG_NOT_BEARER다', async () => {
    await expect(
      service.deleteFlag('flg_1234567890', 'stranger'),
    ).rejects.toMatchObject({
      status: 403,
      response: { code: 'FLAG_NOT_BEARER' },
    });
    expect(calls).toEqual([]);
  });

  it('없는 깃발은 404다', async () => {
    flag = null;
    await expect(
      service.deleteFlag('flg_missing', 'owner'),
    ).rejects.toMatchObject({ status: 404, response: { code: 'NOT_FOUND' } });
  });
});
