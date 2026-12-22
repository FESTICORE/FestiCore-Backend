import {
  BadRequestException,
  Injectable,
  Logger,
  OnApplicationBootstrap,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { brotliCompressSync } from 'zlib';
import { DataSource, EntityManager } from 'typeorm';
import {
  AdminFestival,
  AdminFestivalVersion,
  FestivalDocument,
} from '../admin/festival/festival.entity';
import {
  normalizeLegacyReturnTimes,
  validateDraft,
} from '../admin/festival/festival-validation';
import { Flag } from './flag.entity';
import { CacheService } from '../redis/service/cache.service';

type Profile = Record<string, unknown> & { id: string };

function profiles(value: unknown): Profile[] {
  return Array.isArray(value)
    ? value.filter(
        (item): item is Profile =>
          item !== null &&
          typeof item === 'object' &&
          typeof (item as Profile).id === 'string',
      )
    : [];
}

function flagProfile(flag: Flag): Profile {
  return {
    id: flag.id,
    name: flag.name,
    thumbUrl: flag.thumbKey
      ? `/api/v1/flags/${encodeURIComponent(flag.id)}/thumbnail`
      : flag.thumbUrl,
    photoUrl: flag.photoKey
      ? `/api/v1/flags/${encodeURIComponent(flag.id)}/photo`
      : flag.photoUrl,
    tags: flag.tags,
    bio: flag.bio,
    followerCount: flag.followerCount,
    planVisible: flag.planVisible,
    plan: flag.planVisible ? flag.plan : [],
    homeZoneId: flag.homeZoneId,
  };
}

function replaceProfile(
  document: FestivalDocument,
  flag: Flag,
): FestivalDocument {
  const current = profiles(document.flags);
  const withoutFlag = current.filter((profile) => profile.id !== flag.id);
  const enabled = document.flagsEnabled !== false;
  if (
    enabled &&
    flag.visibility === 'public' &&
    !flag.hidden &&
    !flag.ownerPaused
  )
    withoutFlag.push(flagProfile(flag));
  return { ...document, flags: withoutFlag };
}

/** Regenerate immutable published pack versions after a flag profile changes. */
@Injectable()
export class FlagPackSyncService implements OnApplicationBootstrap {
  private readonly logger = new Logger(FlagPackSyncService.name);

  constructor(
    @InjectDataSource() private readonly db: DataSource,
    private readonly cache: CacheService,
  ) {}

  /** 깃발 기능이 켜진 발행 팩에 아직 없는 공개 깃발을 부팅 때 한 번 채운다. 바뀐 팩만 버전이 오른다. */
  async onApplicationBootstrap(): Promise<void> {
    try {
      const rows = await this.db.query<{ id: string }[]>(
        `SELECT flag.id FROM flags flag
         JOIN admin_festivals festival ON festival.id = flag."festivalId"
         WHERE flag.visibility = 'public' AND NOT flag.hidden AND NOT flag."ownerPaused"
           AND festival.published IS NOT NULL
           AND festival.published->>'flagsEnabled' IS DISTINCT FROM 'false'
           AND NOT EXISTS (
             SELECT 1 FROM jsonb_array_elements(
               COALESCE(festival.published->'flags', '[]'::jsonb)
             ) profile
             WHERE profile->>'id' = flag.id
           )`,
      );
      if (rows.length) await this.syncMany(rows.map((row) => row.id));
      // 마이그레이션이 팩을 바꿨을 수 있으니 발행 팩 캐시를 비운다.
      const festivals = await this.db.query<{ id: string }[]>(
        `SELECT id FROM admin_festivals WHERE published IS NOT NULL`,
      );
      await this.invalidatePacks(festivals.map((row) => row.id));
    } catch (error) {
      this.logger.warn(
        `공개 깃발 팩 보정 실패: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** detachedFrom을 주면 축제를 옮긴 깃발을 이전 축제 팩에서도 뺀다. */
  async sync(
    flagId: string,
    transaction?: EntityManager,
    detachedFrom?: string,
  ): Promise<string[]> {
    return this.syncMany([flagId], transaction, detachedFrom);
  }

  async syncMany(
    flagIds: string[],
    transaction?: EntityManager,
    detachedFrom?: string,
  ): Promise<string[]> {
    const apply = async (manager: EntityManager) => {
      const changedFestivalIds: string[] = [];
      const flags = manager.getRepository(Flag);
      const byFestival = new Map<string, Flag[]>();
      for (const flagId of new Set(flagIds)) {
        const flag = await flags.findOne({ where: { id: flagId } });
        if (!flag) continue;
        const group = byFestival.get(flag.festivalId) ?? [];
        group.push(flag);
        byFestival.set(flag.festivalId, group);
        // 비공개로 넘기면 replaceProfile이 이전 축제 팩에서 이 깃발을 지운다.
        if (detachedFrom && detachedFrom !== flag.festivalId)
          byFestival.set(detachedFrom, [
            ...(byFestival.get(detachedFrom) ?? []),
            { ...flag, visibility: 'private' },
          ]);
      }
      const festivals = manager.getRepository(AdminFestival);
      // 여러 축제를 잠그는 트랜잭션끼리 교착하지 않게 축제 ID 순서로 고정한다.
      for (const [festivalId, changedFlags] of [...byFestival].sort(
        ([a], [b]) => (a < b ? -1 : 1),
      )) {
        const festival = await festivals.findOne({
          where: { id: festivalId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!festival) continue;

        const draft = normalizeLegacyReturnTimes(
          changedFlags.reduce(replaceProfile, festival.draft),
        );
        const draftErrors = validateDraft(draft);
        if (draftErrors.length)
          throw new BadRequestException({
            code: 'VALIDATION',
            errors: draftErrors,
          });
        if (
          JSON.stringify(draft.flags) !== JSON.stringify(festival.draft.flags)
        ) {
          festival.draft = draft;
          festival.draftVersion += 1;
        }

        if (festival.published) {
          const next = normalizeLegacyReturnTimes(
            changedFlags.reduce(replaceProfile, festival.published),
          );
          if (
            JSON.stringify(next.flags) !==
            JSON.stringify(festival.published.flags)
          ) {
            const packErrors = validateDraft(next, true);
            if (packErrors.length)
              throw new BadRequestException({
                code: 'VALIDATION',
                errors: packErrors,
              });
            const packVersion = festival.publishedVersion + 1;
            const pack = {
              ...next,
              packVersion,
              packUpdatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
            };
            const serialized = JSON.stringify(pack);
            if (brotliCompressSync(Buffer.from(serialized)).length > 200 * 1024)
              throw new BadRequestException('압축된 팩이 200KB를 초과합니다.');
            festival.published = pack;
            festival.publishedVersion = packVersion;
            changedFestivalIds.push(festivalId);
            await manager.getRepository(AdminFestivalVersion).save({
              festivalId: festival.id,
              packVersion,
              pack,
              publishedBy: null,
              note: `Flag profiles update`,
              sizeBytes: Buffer.byteLength(serialized),
            });
          }
        }
        await festivals.save(festival);
      }
      return changedFestivalIds;
    };
    if (transaction) return apply(transaction);
    const changed = await this.db.transaction(apply);
    await this.invalidatePacks(changed);
    return changed;
  }

  async invalidatePacks(festivalIds: string[]): Promise<void> {
    for (const festivalId of festivalIds)
      await this.cache.invalidatePack(festivalId);
  }
}
