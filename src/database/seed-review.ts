import Redis from 'ioredis';
import type { DataSource, EntityManager } from 'typeorm';
import { AppDataSource } from './data-source';
import { AdminFestival } from '../modules/admin/festival/festival.entity';
import { User } from '../modules/auth/entity/user.entity';
import type { SocialProvider } from '../modules/auth/types/social-profile';
import { crewArchiveTime } from '../modules/crews/crew-archive-time';
import { Crew, CrewMember } from '../modules/crews/crew.entity';
import { Flag, FlagBearer } from '../modules/flags/flag.entity';
import { FlagPackSyncService } from '../modules/flags/flag-pack-sync.service';
import { isRecord } from '../modules/flags/flag-rules';
import type { CacheService } from '../modules/redis/service/cache.service';

/** 심사용 계정. 로그인 수단(토큰·비밀번호)이 없고 provider도 실제 로그인 경로에 없다. */
export const REVIEW_FLAG_OWNER_ID = 'a0000000-0000-4000-8000-0000000000f1';
export const REVIEW_CREW_OWNER_ID = 'a0000000-0000-4000-8000-0000000000c1';
const REVIEW_USERS = [
  { id: REVIEW_FLAG_OWNER_ID, providerId: 'review-flag-owner' },
  { id: REVIEW_CREW_OWNER_ID, providerId: 'review-crew-owner' },
] as const;
const REVIEW_PROVIDER = 'review' as SocialProvider;
const REVIEW_NICKNAME = 'FestiCore Review';

export const REVIEW_FLAG = {
  id: 'flg_review_festicore',
  name: 'FestiCore Review',
  bio: '심사용 깃발입니다. 팔로우·신고·차단을 확인할 수 있어요.',
  tags: ['newbie'],
  planSize: 3,
} as const;

/** 크루 이름은 CrewService 제한(12자) 안이어야 해서 'FestiCore Review Crew'(21자)를 줄였다. */
export const REVIEW_CREW = {
  id: 'flg_review_crew',
  name: 'Review Crew',
  memberNickname: 'FestiCore',
  // 초대 알파벳(I·O·0·1 제외) 6자.
  inviteCode: '234567',
} as const;

export type ReviewSeedArgs = {
  apply: boolean;
  flagFestivalId: string;
  crewFestivalId: string;
};

/** develop·production에서만 연다. production은 --allow-production이 더 필요하다. */
export function assertReviewTarget(
  env: NodeJS.ProcessEnv,
  argv: readonly string[],
): void {
  const target = env.RAILWAY_ENVIRONMENT_NAME;
  if (target !== 'develop' && target !== 'production')
    throw new Error(
      '심사용 시드는 RAILWAY_ENVIRONMENT_NAME이 develop 또는 production일 때만 실행합니다.',
    );
  if (target === 'production' && !argv.includes('--allow-production'))
    throw new Error('production에서는 --allow-production을 붙여야 합니다.');
}

function argValue(argv: readonly string[], name: string): string {
  const index = argv.indexOf(name);
  const value = index >= 0 ? argv[index + 1] : undefined;
  if (!value || value.startsWith('--'))
    throw new Error(`${name} <축제 ID>가 필요합니다.`);
  return value;
}

export function parseReviewArgs(argv: readonly string[]): ReviewSeedArgs {
  return {
    apply: argv.includes('--apply'),
    flagFestivalId: argValue(argv, '--flag-festival'),
    crewFestivalId: argValue(argv, '--crew-festival'),
  };
}

function ids(value: unknown): string[] {
  return Array.isArray(value)
    ? value.flatMap((item) =>
        isRecord(item) && typeof item.id === 'string' ? [item.id] : [],
      )
    : [];
}

async function publishedFestival(
  manager: EntityManager,
  festivalId: string,
): Promise<AdminFestival> {
  const festival = await manager
    .getRepository(AdminFestival)
    .findOne({ where: { id: festivalId } });
  if (!festival?.published)
    throw new Error(`발행된 축제를 찾지 못했습니다: ${festivalId}`);
  return festival;
}

/** 심사용 사용자 두 명을 고정 ID로 덮어쓴다. 다른 ID가 같은 로그인 키를 쓰면 멈춘다. */
async function seedUsers(manager: EntityManager): Promise<void> {
  const users = manager.getRepository(User);
  for (const { id, providerId } of REVIEW_USERS) {
    const sameKey = await users.findOne({
      where: { provider: REVIEW_PROVIDER, providerId },
    });
    if (sameKey && sameKey.id !== id)
      throw new Error(
        `다른 사용자가 심사용 로그인 키를 쓰고 있습니다: ${providerId}`,
      );
    await users.save(
      users.create({
        id,
        provider: REVIEW_PROVIDER,
        providerId,
        email: null,
        nickname: REVIEW_NICKNAME,
        nicknameConfirmed: true,
        nicknameExplicitlySet: true,
        profileImageUrl: null,
        oauthRefreshToken: null,
        oauthClientId: null,
        oauthWebRefreshToken: null,
        oauthWebClientId: null,
      }),
    );
  }
}

async function seedFlag(
  manager: EntityManager,
  packSync: Pick<FlagPackSyncService, 'syncMany'>,
  festivalId: string,
  now: Date,
): Promise<{ id: string; existed: boolean; changed: string[] }> {
  const festival = await publishedFestival(manager, festivalId);
  if (festival.published?.flagsEnabled === false)
    throw new Error(`깃발을 쓰지 않는 축제입니다: ${festivalId}`);
  const zones = ids(festival.published?.zones);
  const sets = ids(festival.published?.sets);
  // 운영 팩의 셋에는 id가 없을 수 있다. 그때는 계획 없이 만든다.
  if (!zones.length)
    throw new Error(`발행 팩에 존이 있어야 합니다: ${festivalId}`);

  const flags = manager.getRepository(Flag);
  const sameName = await flags.findOne({
    where: { festivalId: festival.id, name: REVIEW_FLAG.name },
  });
  if (sameName && sameName.id !== REVIEW_FLAG.id)
    throw new Error(`같은 이름의 깃발이 이미 있습니다: ${REVIEW_FLAG.name}`);
  const existing = await flags.findOne({ where: { id: REVIEW_FLAG.id } });
  const bearers = manager.getRepository(FlagBearer);
  const otherFlag = await bearers.findOne({
    where: { userId: REVIEW_FLAG_OWNER_ID, festivalId: festival.id },
  });
  if (otherFlag && otherFlag.flagId !== REVIEW_FLAG.id)
    throw new Error(
      `깃발 기수 사용자가 이 축제의 다른 깃발을 맡고 있습니다: ${otherFlag.flagId}`,
    );

  await flags.save(
    flags.create({
      id: REVIEW_FLAG.id,
      groupId: REVIEW_FLAG.id,
      festivalId: festival.id,
      name: REVIEW_FLAG.name,
      visibility: 'public',
      thumbUrl: null,
      photoUrl: null,
      photoKey: null,
      thumbKey: null,
      tags: [...REVIEW_FLAG.tags],
      bio: REVIEW_FLAG.bio,
      followerCount: existing?.followerCount ?? 0,
      planVisible: true,
      plan: sets.slice(0, REVIEW_FLAG.planSize),
      homeZoneId: zones[0],
      zoneId: zones[0],
      status: 'active',
      activity: 'sing',
      hidden: false,
      ownerPaused: false,
      reportCount: existing?.reportCount ?? 0,
      ownerId: REVIEW_FLAG_OWNER_ID,
      restartDate: null,
      statusUpdatedAt: now,
      statusUpdatedBy: null,
      statusClientAt: now,
    }),
  );
  const bearer = await bearers.findOne({
    where: { flagId: REVIEW_FLAG.id, userId: REVIEW_FLAG_OWNER_ID },
  });
  await bearers.save(
    bearers.create({
      ...(bearer ? { id: bearer.id } : {}),
      flagId: REVIEW_FLAG.id,
      festivalId: festival.id,
      userId: REVIEW_FLAG_OWNER_ID,
      isOwner: true,
    }),
  );
  const movedFrom =
    existing && existing.festivalId !== festival.id
      ? existing.festivalId
      : undefined;
  const changed = await packSync.syncMany([REVIEW_FLAG.id], manager, movedFrom);
  return { id: REVIEW_FLAG.id, existed: !!existing, changed };
}

async function seedCrew(
  manager: EntityManager,
  festivalId: string,
  now: Date,
): Promise<{
  id: string;
  existed: boolean;
  inviteCode: string;
  inviteExpiresAt: Date;
}> {
  const festival = await publishedFestival(manager, festivalId);
  const archiveAt = crewArchiveTime(festival.published?.days);
  if (!Number.isFinite(archiveAt))
    throw new Error(`발행 팩에 공연 종료 시각이 없습니다: ${festivalId}`);
  if (now.getTime() >= archiveAt)
    throw new Error(`이미 크루가 보관되는 축제입니다: ${festivalId}`);
  const inviteExpiresAt = new Date(archiveAt);

  const crews = manager.getRepository(Crew);
  const sameCode = await crews.findOne({
    where: { inviteCode: REVIEW_CREW.inviteCode },
  });
  if (sameCode && sameCode.id !== REVIEW_CREW.id)
    throw new Error(
      `다른 크루가 심사용 초대 코드를 쓰고 있습니다: ${REVIEW_CREW.inviteCode}`,
    );
  const existing = await crews.findOne({ where: { id: REVIEW_CREW.id } });
  const members = manager.getRepository(CrewMember);
  if (existing && existing.festivalId !== festival.id) {
    const joined = await members.count({ where: { crewId: REVIEW_CREW.id } });
    if (joined > 1)
      throw new Error('심사용 크루에 가입자가 있어 축제를 바꿀 수 없습니다.');
  }
  const otherCrew = await members.findOne({
    where: { userId: REVIEW_CREW_OWNER_ID, festivalId: festival.id },
  });
  if (otherCrew && otherCrew.crewId !== REVIEW_CREW.id)
    throw new Error(
      `크루장 사용자가 이 축제의 다른 크루에 속해 있습니다: ${otherCrew.crewId}`,
    );

  await crews.save(
    crews.create({
      id: REVIEW_CREW.id,
      festivalId: festival.id,
      name: REVIEW_CREW.name,
      ownerId: REVIEW_CREW_OWNER_ID,
      inviteCode: REVIEW_CREW.inviteCode,
      inviteExpiresAt,
      archivedAt: null,
      lastGatherAt: existing?.lastGatherAt ?? null,
    }),
  );
  await members.save(
    members.create({
      crewId: REVIEW_CREW.id,
      userId: REVIEW_CREW_OWNER_ID,
      festivalId: festival.id,
      nickname: REVIEW_CREW.memberNickname,
      zoneId: null,
      state: null,
      statusUpdatedAt: null,
    }),
  );
  return {
    id: REVIEW_CREW.id,
    existed: !!existing,
    inviteCode: REVIEW_CREW.inviteCode,
    inviteExpiresAt,
  };
}

export type ReviewSeedResult = {
  mode: 'apply' | 'dry-run';
  users: { id: string; providerId: string; existed: boolean }[];
  flag: { id: string; name: string; festivalId: string; existed: boolean };
  crew: {
    id: string;
    name: string;
    festivalId: string;
    inviteCode: string;
    inviteExpiresAt: Date;
    existed: boolean;
  };
  /** 공개 팩이 바뀐 축제. apply 뒤 캐시 세대를 올릴 대상이다. */
  changedPacks: string[];
};

class DryRunRollback extends Error {}

/**
 * 심사용 사용자·깃발·크루를 고정 ID로 넣는다. dry-run은 같은 검사를 거친 뒤 트랜잭션을 되돌려
 * 무엇이 새로 생기고 무엇이 덮이는지만 돌려준다.
 */
export async function seedReview(
  db: DataSource,
  packSync: Pick<FlagPackSyncService, 'syncMany'>,
  args: ReviewSeedArgs,
  now = new Date(),
): Promise<ReviewSeedResult> {
  let result: ReviewSeedResult | null = null;
  try {
    await db.transaction(async (manager) => {
      const existingUsers = await manager.getRepository(User).find({
        where: REVIEW_USERS.map(({ id }) => ({ id })),
      });
      await seedUsers(manager);
      const flag = await seedFlag(manager, packSync, args.flagFestivalId, now);
      const crew = await seedCrew(manager, args.crewFestivalId, now);
      result = {
        mode: args.apply ? 'apply' : 'dry-run',
        users: REVIEW_USERS.map(({ id, providerId }) => ({
          id,
          providerId,
          existed: existingUsers.some((user) => user.id === id),
        })),
        flag: {
          id: flag.id,
          name: REVIEW_FLAG.name,
          festivalId: args.flagFestivalId,
          existed: flag.existed,
        },
        crew: {
          id: crew.id,
          name: REVIEW_CREW.name,
          festivalId: args.crewFestivalId,
          inviteCode: crew.inviteCode,
          inviteExpiresAt: crew.inviteExpiresAt,
          existed: crew.existed,
        },
        changedPacks: flag.changed,
      };
      if (!args.apply) throw new DryRunRollback();
    });
  } catch (error: unknown) {
    if (!(error instanceof DryRunRollback)) throw error;
  }
  if (!result) throw new Error('심사용 시드 결과가 없습니다.');
  return result;
}

if (require.main === module) {
  void (async () => {
    let redis: Redis | null = null;
    try {
      assertReviewTarget(process.env, process.argv);
      const args = parseReviewArgs(process.argv);
      const redisUrl = process.env.REDIS_PUBLIC_URL ?? process.env.REDIS_URL;
      redis =
        args.apply && redisUrl ? new Redis(redisUrl, { family: 0 }) : null;
      // 시드는 Nest 없이 돌므로 팩 캐시 세대 키만 직접 올린다.
      const cache = {
        invalidatePack: async (id: string) => {
          await redis?.incr(`pack:${id}:gen`);
        },
      } as unknown as CacheService;
      await AppDataSource.initialize();
      const packSync = new FlagPackSyncService(AppDataSource, cache);
      const result = await seedReview(AppDataSource, packSync, args);
      if (args.apply) await packSync.invalidatePacks(result.changedPacks);
      console.log(
        JSON.stringify({
          ...result,
          ...(args.apply ? { cacheInvalidated: !!redis } : {}),
        }),
      );
    } catch (error: unknown) {
      console.error(
        `심사용 시드 실패: ${error instanceof Error ? error.message : 'unknown'}`,
      );
      process.exitCode = 1;
    } finally {
      redis?.disconnect();
      if (AppDataSource.isInitialized) await AppDataSource.destroy();
    }
  })();
}
