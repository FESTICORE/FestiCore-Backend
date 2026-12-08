import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { randomBytes } from 'crypto';
import { DataSource, EntityManager, Repository } from 'typeorm';
import { brotliCompressSync } from 'zlib';
import { artistNameKeys } from '../../../common/artist-name';
import { verifiedVenueLocation } from '../../../common/festival-location';
import {
  AdminFestival,
  AdminFestivalVersion,
  FestivalDocument,
} from './festival.entity';
import {
  mergeDraft,
  normalizeLegacyReturnTimes,
  validateDraft,
} from './festival-validation';
import { AdminAuditService } from '../audit/admin-audit.service';
import { CacheService } from '../../redis/service/cache.service';
import { PublicFestivalService } from '../../public/public-festival.service';
import { festivalSetId } from './festival-set-id';
import { officialAccounts } from '../../../../scripts/festival-official-accounts.cjs';
import { generatedTimetableReason } from './generated-timetable';
import { withoutExcludedArtists } from './artist-exclusions';
import { DiscoverySummary } from '../../public/crawl-catalog';
import { LiveActivityService } from '../../notification/live-activity.service';
import { PUSH_TARGET_SQL } from '../../notification/push.service';
import {
  recordUserNotifications,
  withInboxSavepoint,
} from '../../notification/user-notification.service';

export interface CrawledFestivalDetail {
  id: string;
  name: string;
  venue: string;
  firstDate: string;
  lastDate: string;
  sourceUrl: string;
  thumbUrl?: string | null;
  ticketLinks: { label: string; url: string }[];
  artists?: unknown[];
  /** 검증 시간표 공연. 출연진 목록이 비어 시간표에만 있는 아티스트의 사진을 여기서 찾는다. */
  timetable?: unknown[];
  /** 수집 상세가 이름으로 하나로 정한 출연진 사진. 발행본 공연에만 남은 아티스트에도 쓴다. */
  artistPhotos?: unknown[];
  location?: unknown;
  officialInstagramUrl?: string | null;
}

/** 시간표 공연을 아티스트별 한 항목으로 줄인다(같은 아티스트의 여러 공연은 같은 사진이다). */
function timetableArtists(sets: unknown[] | undefined): unknown[] {
  const seen = new Set<string>();
  const result: unknown[] = [];
  for (const value of sets ?? []) {
    const set = item(value);
    if (!set || typeof set.artist !== 'string' || seen.has(set.artist))
      continue;
    seen.add(set.artist);
    result.push({
      name: set.artist,
      imageUrl: set.imageUrl,
      ...(set.imageCredit ? { imageCredit: set.imageCredit } : {}),
    });
  }
  return result;
}

export interface CrawledFestivalTimetable {
  days: unknown[];
  stages: unknown[];
  sets: unknown[];
}

function contentKey(document: FestivalDocument): string {
  return JSON.stringify(publicationContent(document), (_key, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value).sort(([a], [b]) => a.localeCompare(b)),
        )
      : value,
  );
}

function publicationContent(document: FestivalDocument): FestivalDocument {
  const content = { ...document };
  delete content.packVersion;
  delete content.packUpdatedAt;
  return content;
}

type ArtistImage = { imageUrl: string; imageCredit?: unknown };
const STORED_ARTIST_IMAGE =
  /^\/api\/v1\/festivals\/images\/[0-9a-f-]{36}\.webp$/;

function item(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function artistName(value: unknown): string | null {
  if (typeof value === 'string') return value;
  const name = item(value)?.name;
  return typeof name === 'string' ? name : null;
}

/**
 * 수집 출연진의 저장 사진을 이름으로 찾는다. 사진이 없는 출연진도 이름을 등록해,
 * 이름 하나가 출연진 둘 이상과 맞으면 모호한 것으로 보고 고르지 않는다.
 */
function crawledArtistImages(
  artists: unknown[] | undefined,
): (name: unknown) => ArtistImage | null {
  const people = new Map<string, Set<number>>();
  const images: (ArtistImage | null)[] = [];
  (artists ?? []).forEach((value, index) => {
    const name = artistName(value);
    const artist = item(value);
    images[index] =
      typeof artist?.imageUrl === 'string' &&
      STORED_ARTIST_IMAGE.test(artist.imageUrl)
        ? {
            imageUrl: artist.imageUrl,
            ...(artist.imageCredit ? { imageCredit: artist.imageCredit } : {}),
          }
        : null;
    if (name === null) return;
    for (const key of artistNameKeys(name))
      people.set(key, (people.get(key) ?? new Set<number>()).add(index));
  });
  return (name) => {
    if (typeof name !== 'string') return null;
    const found = new Set(
      artistNameKeys(name).flatMap((key) => [...(people.get(key) ?? [])]),
    );
    return found.size === 1 ? (images[[...found][0]] ?? null) : null;
  };
}

/** 이름이 맞는 확정 사진이 하나일 때만 고른다(별명이 겹쳐 같은 사진이 여러 번 맞아도 하나로 본다). */
function resolvedArtistPhotos(
  photos: unknown[] | undefined,
): (name: unknown) => ArtistImage | null {
  const byKey = new Map<string, Map<string, ArtistImage>>();
  for (const value of photos ?? []) {
    const name = artistName(value);
    const photo = item(value);
    if (
      name === null ||
      typeof photo?.imageUrl !== 'string' ||
      !STORED_ARTIST_IMAGE.test(photo.imageUrl)
    )
      continue;
    const image: ArtistImage = {
      imageUrl: photo.imageUrl,
      ...(photo.imageCredit ? { imageCredit: photo.imageCredit } : {}),
    };
    for (const key of artistNameKeys(name))
      byKey.set(
        key,
        (byKey.get(key) ?? new Map<string, ArtistImage>()).set(
          image.imageUrl,
          image,
        ),
      );
  }
  return (name) => {
    if (typeof name !== 'string') return null;
    const found = new Map<string, ArtistImage>();
    for (const key of artistNameKeys(name))
      for (const [url, image] of byKey.get(key) ?? []) found.set(url, image);
    return found.size === 1 ? [...found.values()][0] : null;
  };
}

/** 직전 발행본의 수집 출연진에서 이름이 맞는 사진 주소를 모두 찾는다. */
function collectedImageUrls(artists: unknown): (name: unknown) => Set<string> {
  const urls = new Map<string, Set<string>>();
  for (const value of Array.isArray(artists) ? (artists as unknown[]) : []) {
    const name = artistName(value);
    const imageUrl = item(value)?.imageUrl;
    if (name === null || typeof imageUrl !== 'string' || !imageUrl) continue;
    for (const key of artistNameKeys(name))
      urls.set(key, (urls.get(key) ?? new Set<string>()).add(imageUrl));
  }
  return (name) =>
    typeof name === 'string'
      ? new Set(
          artistNameKeys(name).flatMap((key) => [...(urls.get(key) ?? [])]),
        )
      : new Set<string>();
}

/** 지금 사진이 수집기가 넣은 사진인지 판단한다. (이름, 지금 사진, 새 수집 사진) */
type CollectedImage = (
  name: unknown,
  current: string,
  latest: string,
) => boolean;

function storedImageId(url: unknown): string | null {
  return typeof url === 'string' && STORED_ARTIST_IMAGE.test(url)
    ? url.slice('/api/v1/festivals/images/'.length, -'.webp'.length)
    : null;
}

function imageUrlsIn(items: unknown): unknown[] {
  return Array.isArray(items)
    ? (items as unknown[]).map((value) => item(value)?.imageUrl)
    : [];
}

/**
 * 직전 발행본 출연진에 있던 사진과, 새 사진과 같은 수집 소스가 저장한 사진을 수집 사진으로 본다.
 * 사진 검토(crawl_artist_image_reviews)를 거친 사진, 다른 소스 사진, 외부 주소는 관리자가
 * 고른 사진으로 보고 바꾸지 않는다. 출연진 발행이 소스 재수집보다 늦게 반영된 경우를 위한 보완이다.
 */
async function collectedImages(
  manager: EntityManager,
  previousArtists: unknown,
  urls: unknown[],
): Promise<CollectedImage> {
  const previouslyCollected = collectedImageUrls(previousArtists);
  const ids = [...new Set(urls.map(storedImageId).filter((id) => id !== null))];
  const rows = ids.length
    ? await manager.query<
        { id: string; sourceId: string; reviewed: boolean }[]
      >(
        `SELECT image.id, image."sourceId",
           EXISTS (
             SELECT 1 FROM crawl_artist_image_reviews review
             WHERE review."imageId" = image.id
           ) AS reviewed
         FROM crawl_images image
         WHERE image.id = ANY($1::uuid[])`,
        [ids],
      )
    : [];
  const sourceOf = new Map(
    rows
      .filter((row) => !row.reviewed)
      .map((row) => [row.id, row.sourceId] as const),
  );
  return (name, current, latest) => {
    if (previouslyCollected(name).has(current)) return true;
    const currentSource = sourceOf.get(storedImageId(current) ?? '');
    return (
      currentSource !== undefined &&
      currentSource === sourceOf.get(storedImageId(latest) ?? '')
    );
  };
}

/**
 * 이름이 맞는 항목의 사진을 최신 수집 사진으로 바꾼다. 사진이 비어 있거나 직전에 수집한
 * 사진 그대로일 때만 바꾸고, 관리자가 다른 사진을 골랐으면 그대로 둔다.
 */
function withLatestImages(
  items: unknown,
  nameField: 'artist' | 'name',
  imageFor: (name: unknown) => ArtistImage | null,
  collected: CollectedImage,
): unknown {
  if (!Array.isArray(items)) return items;
  return (items as unknown[]).map((value) => {
    const entry = item(value);
    const image = entry ? imageFor(entry[nameField]) : null;
    if (!entry || !image || entry.imageUrl === image.imageUrl) return value;
    const current = entry.imageUrl;
    if (
      typeof current === 'string' &&
      current &&
      !collected(entry[nameField], current, image.imageUrl)
    )
      return value;
    // 공연에는 사진 출처를 두지 않는다. 공개 응답이 저장된 권리 정보로 다시 붙인다.
    if (nameField === 'artist') return { ...entry, imageUrl: image.imageUrl };
    const next: Record<string, unknown> = {
      ...entry,
      imageUrl: image.imageUrl,
    };
    delete next.imageCredit;
    if (image.imageCredit) next.imageCredit = image.imageCredit;
    return next;
  });
}

const alphabet = '0123456789abcdefghjkmnpqrstvwxyz';
const SOURCE_STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

function sourceWarnings(draft: FestivalDocument): string[] {
  const source = draft.source;
  const verifiedAt =
    source && typeof source === 'object' && 'verifiedAt' in source
      ? source.verifiedAt
      : undefined;
  const verifiedTime =
    typeof verifiedAt === 'string' ? Date.parse(verifiedAt) : NaN;
  return Number.isFinite(verifiedTime) &&
    Date.now() - verifiedTime > SOURCE_STALE_AFTER_MS
    ? ['출처 확인 시각이 7일을 지났습니다. 최신 정보를 확인해 주세요.']
    : [];
}
function newId(): string {
  const bytes = randomBytes(8);
  return 'fst_' + [...bytes].map((b) => alphabet[b % alphabet.length]).join('');
}

/**
 * 수집값이 없으면 발행 행 ID 기준 공식 계정 목록을 쓴다. 수집 상세 ID와 발행 행 ID가
 * 다른 축제(예: 같은 출처로 묶인 히어로 락)도 공식 계정이 빠지지 않게 한다.
 */
export function officialInstagramFor(
  crawled: string | null | undefined,
  publishedId: string,
): string | null {
  return crawled || officialAccounts(publishedId)?.instagram || null;
}

/** 시각만 바뀐 공연은 같은 무대·아티스트·날짜의 기존 ID를 이어받아 저장한 일정을 지킨다. */
export function keepSetIds(previous: unknown, next: unknown): unknown {
  if (!Array.isArray(previous) || !Array.isArray(next)) return next;
  const key = (set: Record<string, unknown>) =>
    JSON.stringify([
      set.stageId,
      set.artist,
      String(set.startsAt).slice(0, 10),
    ]);
  const group = (sets: Record<string, unknown>[]) => {
    const map = new Map<string, Record<string, unknown>[]>();
    for (const set of sets)
      map.set(key(set), [...(map.get(key(set)) ?? []), set]);
    return map;
  };
  const old = group(previous as Record<string, unknown>[]);
  const fresh = group(next as Record<string, unknown>[]);
  return (next as Record<string, unknown>[]).map((set) => {
    const match = old.get(key(set));
    if (
      set.id !== undefined ||
      match?.length !== 1 ||
      fresh.get(key(set))!.length !== 1
    )
      return set;
    const id = festivalSetId(match[0]);
    return id === festivalSetId(set) ? set : { ...set, id };
  });
}

function draftFor(
  id: string,
  input: { name: string; venue: string; days: unknown[] },
  source: { name: string; url: string | null; verifiedAt: string },
  thumbUrl: string | null = null,
  ticketLinks: { label: string; url: string }[] = [],
  eventPeriod?: { firstDate: string; lastDate: string },
): FestivalDocument {
  return {
    id,
    name: input?.name,
    venue: input?.venue,
    timezone: 'Asia/Seoul',
    days: input?.days,
    ...(eventPeriod ? { eventPeriod } : {}),
    thumbUrl,
    ticketLinks,
    flagsEnabled: false,
    stages: [],
    sets: [],
    zones: [],
    flags: [],
    directions: {
      shuttle: null,
      transit: null,
      parking: null,
      memo: null,
      lastShuttleAt: null,
      lastTrainAt: null,
      mapLinks: { naver: null, kakao: null },
      location: null,
      source,
    },
    checklist: [],
    rules: [],
    mapImageUrl: null,
    mapAspect: null,
    mapStages: [],
    source,
  };
}

function draftErrors(draft: FestivalDocument): void {
  const errors = validateDraft(draft);
  if (errors.length)
    throw new BadRequestException({
      code: 'VALIDATION',
      message: errors.join('; '),
      errors,
    });
}

function conflict(current: AdminFestival): never {
  throw new HttpException(
    {
      code: 'DRAFT_CONFLICT',
      message: '초안 버전이 변경되었습니다.',
      draft: current.draft,
      draftVersion: current.draftVersion,
    },
    412,
  );
}

/** 관리자 초안에서 지정해 자동 발행이 발행본으로 옮기는 필드(출연 취소·개최 상태). */
export const ADMIN_DESIGNATIONS = ['excludedArtists', 'eventStatus'] as const;

@Injectable()
export class AdminFestivalService {
  private readonly logger = new Logger(AdminFestivalService.name);

  constructor(
    @InjectRepository(AdminFestival)
    private readonly festivals: Repository<AdminFestival>,
    @InjectRepository(AdminFestivalVersion)
    private readonly versions: Repository<AdminFestivalVersion>,
    private readonly dataSource: DataSource,
    private readonly audit: AdminAuditService,
    private readonly cache: CacheService,
    private readonly publicFestivals: PublicFestivalService,
    private readonly liveActivity: LiveActivityService,
  ) {}

  /** 별칭으로 묶지 않은 같은 행사 후보. 확인하면 scripts/festival-aliases.cjs에 별칭을 추가한다. */
  duplicateCandidates() {
    return this.publicFestivals.duplicateFestivalCandidates();
  }

  async list() {
    const rows = await this.festivals.find({ order: { createdAt: 'DESC' } });
    const table = await this.dataSource.query<{ present: string | null }[]>(
      `SELECT to_regclass('crawl_proposals') AS present`,
    );
    const counts = table[0]?.present
      ? await this.dataSource.query<{ festivalId: string; count: number }[]>(
          `SELECT "festivalId", count(*)::int AS count FROM "crawl_proposals" WHERE status = 'open' AND "festivalId" IS NOT NULL GROUP BY "festivalId"`,
        )
      : [];
    const openByFestival = new Map(
      counts.map((count) => [count.festivalId, count.count]),
    );
    return {
      items: rows.map((f) => ({
        id: f.id,
        name: f.draft.name,
        venue: f.draft.venue,
        days: f.draft.days,
        eventPeriod: f.draft.eventPeriod ?? null,
        thumbUrl: f.draft.thumbUrl ?? null,
        draftVersion: f.draftVersion,
        publishedVersion: f.publishedVersion,
        openProposals: openByFestival.get(f.id) ?? 0,
      })),
    };
  }

  async create(
    input: { name: string; venue: string; days: unknown[] },
    actor: string | null,
  ) {
    const draft = draftFor(newId(), input, {
      name: '관리자 입력',
      url: null,
      verifiedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    });
    draftErrors(draft);
    const row = this.festivals.create({
      id: draft.id as string,
      draft,
      draftVersion: 1,
      draftUpdatedBy: actor,
      published: null,
      publishedVersion: 0,
    });
    await this.dataSource.transaction(async (manager) => {
      await manager.getRepository(AdminFestival).save(row);
      await this.audit.record(manager, {
        actor,
        action: 'festival.created',
        target: `festival:${row.id}`,
        before: null,
        after: { draftVersion: row.draftVersion, draft: row.draft },
      });
    });
    return this.draftResponse(row);
  }

  async importDiscovered(
    id: string,
    input: { days?: unknown[] } | undefined,
    actor: string | null,
  ) {
    if (!/^fst_[0-9a-f]{16}$/.test(id))
      throw new NotFoundException('발견된 축제를 찾을 수 없습니다.');
    if (await this.festivals.exist({ where: { id } }))
      throw new ConflictException('이미 관리 중인 축제입니다.');
    const entry: DiscoverySummary | null =
      await this.publicFestivals.discovered(id);
    if (!entry) throw new NotFoundException('발견된 축제를 찾을 수 없습니다.');
    const days = input?.days === undefined ? [] : input.days;
    if (
      !Array.isArray(days) ||
      (days.length > 0 &&
        ((days[0] as { date?: unknown } | undefined)?.date !==
          entry.firstDate ||
          (days[days.length - 1] as { date?: unknown } | undefined)?.date !==
            entry.lastDate))
    )
      throw new BadRequestException({
        code: 'VALIDATION',
        message:
          'days의 첫날과 마지막 날은 발견된 축제 날짜 범위와 같아야 합니다.',
      });
    const draft = draftFor(
      id,
      { name: entry.name, venue: entry.venue, days },
      {
        name: '공개 수집 카탈로그',
        url: entry.sourceUrl,
        verifiedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      },
      entry.thumbUrl ?? entry.posterUrl ?? null,
      entry.ticketLinks,
      { firstDate: entry.firstDate, lastDate: entry.lastDate },
    );
    if (entry.location)
      draft.directions = {
        ...(draft.directions as Record<string, unknown>),
        location: entry.location,
      };
    draftErrors(draft);
    const row = this.festivals.create({
      id,
      draft,
      draftVersion: 1,
      draftUpdatedBy: actor,
      published: null,
      publishedVersion: 0,
    });
    try {
      await this.dataSource.transaction(async (manager) => {
        const inserted = await manager.query<{ draftUpdatedAt: Date }[]>(
          `INSERT INTO admin_festivals
             ("id", "draft", "draftVersion", "draftUpdatedBy", "published", "publishedVersion")
           VALUES ($1, $2::jsonb, 1, $3, NULL, 0)
           RETURNING "draftUpdatedAt"`,
          [id, JSON.stringify(draft), actor],
        );
        row.draftUpdatedAt = inserted[0].draftUpdatedAt;
        await this.audit.record(manager, {
          actor,
          action: 'festival.discovered.imported',
          target: `festival:${id}`,
          before: null,
          after: { draftVersion: 1, draft },
        });
      });
    } catch (error) {
      const databaseError = error as {
        code?: string;
        driverError?: { code?: string };
      };
      if (
        databaseError.code === '23505' ||
        databaseError.driverError?.code === '23505'
      )
        throw new ConflictException('이미 관리 중인 축제입니다.');
      throw error;
    }
    return this.draftResponse(row);
  }

  async getDraft(id: string) {
    return this.draftResponse(await this.get(id));
  }

  async patch(
    id: string,
    patch: unknown,
    ifMatch: string | undefined,
    actor: string | null,
  ) {
    const expected = this.matchVersion(ifMatch);
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(AdminFestival);
      const row = await repo.findOne({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!row) throw new NotFoundException('페스티벌을 찾을 수 없습니다.');
      if (row.draftVersion !== expected) conflict(row);
      const next = normalizeLegacyReturnTimes(
        mergeDraft(row.draft, patch),
        patch,
      );
      // Metadata drafts must remain editable through the ordinary admin API.
      // A partial schedule is a draft, not an unpublished metadata pack.
      if (
        next.timetableStatus === 'unpublished' &&
        ['days', 'stages', 'sets'].some(
          (key) => Array.isArray(next[key]) && next[key].length > 0,
        )
      )
        delete next.timetableStatus;
      if (
        next.eventPeriod &&
        next.timetableStatus === undefined &&
        validateDraft(next, true).length === 0
      )
        next.timetableStatus = 'verified';
      const errors = validateDraft(next);
      if (errors.length)
        throw new BadRequestException({
          code: 'VALIDATION',
          message: errors.join('; '),
          errors,
        });
      const before = { draftVersion: row.draftVersion, draft: row.draft };
      row.draft = next;
      row.draftVersion++;
      row.draftUpdatedBy = actor;
      await repo.save(row);
      await this.audit.record(manager, {
        actor,
        action: 'festival.draft.updated',
        target: `festival:${id}`,
        before,
        after: { draftVersion: row.draftVersion, draft: row.draft },
      });
      return this.draftResponse(row);
    });
  }

  async replaceArray(
    id: string,
    field: 'sets' | 'zones',
    items: unknown,
    ifMatch: string | undefined,
    actor: string | null,
  ) {
    if (!Array.isArray(items))
      throw new BadRequestException(`${field}: 배열이 필요합니다.`);
    return this.patch(id, { [field]: items }, ifMatch, actor);
  }

  async diff(id: string) {
    const row = await this.get(id);
    const before = row.published ?? {};
    const after = row.draft;
    const items: { path: string; before: unknown; after: unknown }[] = [];
    for (const key of new Set([
      ...Object.keys(before),
      ...Object.keys(after),
    ])) {
      if (JSON.stringify(before[key]) !== JSON.stringify(after[key]))
        items.push({
          path: `/${key}`,
          before: before[key] ?? null,
          after: after[key] ?? null,
        });
    }
    return { items };
  }

  async publish(
    id: string,
    note: string,
    ifMatch: string | undefined,
    actor: string | null,
  ) {
    if (typeof note !== 'string' || [...note].length > 500)
      throw new BadRequestException('note는 500자 이하의 문자열이어야 합니다.');
    const expected = this.matchVersion(ifMatch);
    const result = await this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(AdminFestival);
      const row = await repo.findOne({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!row) throw new NotFoundException('페스티벌을 찾을 수 없습니다.');
      if (row.draftVersion !== expected) conflict(row);
      const draft = withoutExcludedArtists(
        normalizeLegacyReturnTimes(row.draft),
      );
      const errors = validateDraft(draft, true);
      if (errors.length)
        throw new BadRequestException({
          code: 'VALIDATION',
          message: errors.join('; '),
          errors,
        });
      return this.writePublication(manager, row, draft, note, actor);
    });
    await this.cache.invalidatePack(id);
    return result;
  }

  /**
   * `keepPublishedTimetable`: 새 시간표 초안이 검증에서 보류된 축제다. 이미 발행된 축제만
   * 발행된 시간표를 그대로 두고 출연진 사진·예매 링크 같은 나머지 정보만 갱신한다.
   */
  async publishCrawled(
    detail: CrawledFestivalDetail,
    timetable: CrawledFestivalTimetable | null,
    options: { keepPublishedTimetable?: boolean } = {},
  ): Promise<{ packVersion: number; changed: boolean }> {
    if (!/^fst_[0-9a-f]{16}$/.test(detail.id))
      throw new BadRequestException('수집된 축제 ID가 올바르지 않습니다.');
    const result = await this.dataSource.transaction(async (manager) => {
      // Serialize corrections to the same source before resolving its stable ID.
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`crawl-source:${detail.sourceUrl}`],
      );
      const matches = await manager.query<{ id: string }[]>(
        `SELECT "id" FROM "admin_festivals"
         WHERE "published"->'source'->>'url' = $1
            OR ("published" IS NULL AND "draft"->'source'->>'url' = $1)`,
        [detail.sourceUrl],
      );
      if (matches.length > 1)
        throw new ConflictException('같은 출처의 관리 축제가 여러 개입니다.');
      const id = matches[0]?.id ?? detail.id;
      // Covers absent rows; manual publishers take the same existing-row lock.
      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [id],
      );
      const repo = manager.getRepository(AdminFestival);
      let row = await repo.findOne({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      // 관리자가 보유한 미발행 초안은 자동 발행으로 덮어쓰지 않는다.
      if (row && !row.published)
        return { id, packVersion: row.publishedVersion, changed: false };
      const previous = row?.published;
      if (options.keepPublishedTimetable && !previous)
        return { id, packVersion: row?.publishedVersion ?? 0, changed: false };
      const previousSource = previous?.source as
        { verifiedAt?: string } | undefined;
      const source = {
        name: '공개 수집 카탈로그',
        url: detail.sourceUrl,
        verifiedAt:
          previousSource?.verifiedAt ??
          new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      };
      const document = previous
        ? publicationContent(previous)
        : draftFor(id, { ...detail, days: [] }, source);
      Object.assign(document, {
        name: detail.name,
        venue: detail.venue,
        eventPeriod: { firstDate: detail.firstDate, lastDate: detail.lastDate },
        thumbUrl: detail.thumbUrl ?? null,
        ticketLinks: detail.ticketLinks,
        source,
      });
      // 공식 원본 없이 만든 시간표는 새 검증 시간표가 없을 때도 유지하지 않는다.
      const generated =
        timetable || options.keepPublishedTimetable
          ? null
          : generatedTimetableReason(previous?.sets);
      // 관리자가 초안에 지정한 출연 취소·개최 상태는 따로 발행하지 않아도 함께 발행한다.
      for (const key of ADMIN_DESIGNATIONS) {
        if (row?.draft[key] !== undefined) document[key] = row.draft[key];
        else if (row) delete document[key];
      }
      // Date corrections cannot invalidate a retained verified timetable.
      // Adopt their new period only together with its complete replacement.
      if (
        !timetable &&
        !generated &&
        Array.isArray(previous?.days) &&
        previous.days.length
      ) {
        if (previous.eventPeriod === undefined) delete document.eventPeriod;
        else document.eventPeriod = previous.eventPeriod;
      }
      if (detail.artists !== undefined) document.artists = detail.artists;
      const scheduledArtists = timetableArtists(detail.timetable);
      const fromArtists = crawledArtistImages(detail.artists);
      const fromTimetable = crawledArtistImages(scheduledArtists);
      const fromPhotos = resolvedArtistPhotos(detail.artistPhotos);
      const imageFor = (name: unknown) =>
        fromArtists(name) ?? fromTimetable(name) ?? fromPhotos(name);
      const collected = await collectedImages(manager, previous?.artists, [
        ...imageUrlsIn(detail.artists),
        ...imageUrlsIn(scheduledArtists),
        ...imageUrlsIn(detail.artistPhotos),
        ...imageUrlsIn(previous?.sets),
        ...imageUrlsIn(row?.draft.sets),
        ...imageUrlsIn(row?.draft.artists),
      ]);
      // 수집값이 비어 있으면 관리자가 지정한 공식 계정을 지우지 않는다.
      const instagram = officialInstagramFor(detail.officialInstagramUrl, id);
      if (instagram) document.officialInstagramUrl = instagram;
      if (detail.location !== undefined) {
        const directions = document.directions as Record<string, unknown>;
        const oldLocation = verifiedVenueLocation(directions?.location);
        const nextLocation = verifiedVenueLocation(detail.location);
        const stableLocation =
          oldLocation?.source && nextLocation?.source
            ? {
                ...nextLocation,
                source: {
                  ...nextLocation.source,
                  verifiedAt: oldLocation.source.verifiedAt,
                },
              }
            : nextLocation;
        document.directions = {
          ...directions,
          location:
            oldLocation &&
            stableLocation &&
            contentKey(oldLocation) === contentKey(stableLocation)
              ? oldLocation
              : detail.location,
        };
      }
      if (timetable) {
        if (
          !timetable.days.length ||
          !timetable.stages.length ||
          !timetable.sets.length
        )
          throw new BadRequestException('완전한 검증 시간표가 필요합니다.');
        Object.assign(document, timetable, {
          sets: keepSetIds(previous?.sets, timetable.sets),
          timetableStatus: 'verified',
        });
      } else if (
        generated ||
        !Array.isArray(document.days) ||
        !document.days.length
      ) {
        Object.assign(document, {
          days: [],
          stages: [],
          sets: [],
          timetableStatus: 'unpublished',
        });
        // 비운 무대를 가리키는 지도 핀이 검증을 막지 않게 함께 비운다.
        if (generated) document.mapStages = [];
      }
      // 남겨 둔 공연도 다시 수집한 출연진 사진을 쓴다.
      document.sets = withLatestImages(
        document.sets,
        'artist',
        imageFor,
        collected,
      );
      // 출연 취소로 지정한 아티스트는 수집 출처에 남아 있어도 발행하지 않는다.
      Object.assign(document, withoutExcludedArtists(document));
      const errors = validateDraft(document, true);
      if (errors.length)
        throw new BadRequestException({
          code: 'VALIDATION',
          message: errors.join('; '),
          errors,
        });
      if (row)
        await this.refreshDraftImages(
          manager,
          row,
          detail,
          imageFor,
          collected,
        );
      if (previous && contentKey(previous) === contentKey(document))
        return { id, packVersion: row!.publishedVersion, changed: false };
      if (!row) {
        row = repo.create({
          id,
          draft: document,
          draftVersion: 1,
          draftUpdatedBy: null,
          published: null,
          publishedVersion: 0,
        });
        // A concurrent manual import does not take our advisory lock. Insert
        // explicitly so its draft wins instead of save() updating that row.
        await manager.query(
          `INSERT INTO "admin_festivals"
           ("id", "draft", "draftVersion", "draftUpdatedBy", "published", "publishedVersion")
           VALUES ($1, $2::jsonb, 1, NULL, NULL, 0)`,
          [id, JSON.stringify(document)],
        );
      }
      // Existing drafts belong to their editors, even when actor is null.
      const published = await this.writePublication(
        manager,
        row,
        document,
        '공개 수집 정보 자동 발행',
        null,
      );
      if (generated)
        this.logger.warn(`추정 시간표를 내렸다 ${id}: ${generated}`);
      return { id, packVersion: published.packVersion, changed: true };
    });
    if (result.changed) await this.cache.invalidatePack(result.id);
    return { packVersion: result.packVersion, changed: result.changed };
  }

  /**
   * 관리 초안에 다시 수집한 출연진 사진을 넣는다. 초안의 다른 편집 내용은 건드리지 않고,
   * 초안과 직전 발행본 모두 출연진을 채운 적이 없을 때만 수집 목록을 채운다.
   */
  private async refreshDraftImages(
    manager: EntityManager,
    row: AdminFestival,
    detail: CrawledFestivalDetail,
    imageFor: (name: unknown) => ArtistImage | null,
    collected: CollectedImage,
  ) {
    const draft = row.draft;
    const next: FestivalDocument = {
      ...draft,
      sets: withLatestImages(draft.sets, 'artist', imageFor, collected),
    };
    if (draft.sets === undefined) delete next.sets;
    const filled = (artists: unknown) =>
      Array.isArray(artists) && artists.length > 0;
    if (filled(draft.artists))
      next.artists = withLatestImages(
        draft.artists,
        'name',
        imageFor,
        collected,
      );
    // 관리자가 비운 출연진은 다시 채우지 않는다.
    else if (!filled(row.published?.artists) && detail.artists?.length)
      next.artists = detail.artists;
    if (contentKey(next) === contentKey(draft)) return;
    const before = { draftVersion: row.draftVersion, draft };
    row.draft = next;
    row.draftVersion++;
    await manager.getRepository(AdminFestival).save(row);
    await this.audit.record(manager, {
      actor: null,
      action: 'festival.draft.updated',
      target: `festival:${row.id}`,
      before,
      after: { draftVersion: row.draftVersion, draft: row.draft },
    });
  }

  private async writePublication(
    manager: EntityManager,
    row: AdminFestival,
    draft: FestivalDocument,
    note: string,
    actor: string | null,
  ) {
    const id = row.id;
    const repo = manager.getRepository(AdminFestival);
    const packVersion = row.publishedVersion + 1;
    const pack = {
      ...draft,
      packVersion,
      packUpdatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    };
    if (
      brotliCompressSync(Buffer.from(JSON.stringify(pack))).length >
      200 * 1024
    )
      throw new BadRequestException('압축된 팩이 200KB를 초과합니다.');
    const sizeBytes = Buffer.byteLength(JSON.stringify(pack));
    const previousVersion = row.publishedVersion;
    row.published = pack;
    row.publishedVersion = packVersion;
    await repo.save(row);
    await manager.getRepository(AdminFestivalVersion).save({
      festivalId: id,
      packVersion,
      pack,
      publishedBy: actor,
      note,
      sizeBytes,
    });
    const pushedDevices = await this.queuePackUpdate(manager, id, packVersion);
    await this.liveActivity.enqueueFestival(id, manager);
    await this.audit.record(manager, {
      actor,
      action: 'festival.published',
      target: `festival:${id}`,
      before: { packVersion: previousVersion },
      after: { packVersion, note },
    });
    return {
      packVersion,
      etag: `"v${packVersion}"`,
      pushedDevices,
      warnings: sourceWarnings(row.draft),
    };
  }

  async versionsList(id: string) {
    await this.get(id);
    const rows = await this.versions.find({
      where: { festivalId: id },
      order: { packVersion: 'DESC' },
    });
    return {
      items: rows.map(
        ({ packVersion, publishedAt, publishedBy, note, sizeBytes }) => ({
          packVersion,
          publishedAt,
          publishedBy,
          note,
          sizeBytes,
        }),
      ),
    };
  }

  async rollback(id: string, toVersion: number, actor: string | null) {
    if (!Number.isSafeInteger(toVersion) || toVersion < 1)
      throw new BadRequestException('toVersion은 양의 정수여야 합니다.');
    const result = await this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(AdminFestival);
      const row = await repo.findOne({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!row) throw new NotFoundException('페스티벌을 찾을 수 없습니다.');
      const target = await manager
        .getRepository(AdminFestivalVersion)
        .findOneBy({ festivalId: id, packVersion: toVersion });
      if (!target) throw new NotFoundException('발행 버전을 찾을 수 없습니다.');
      const packVersion = row.publishedVersion + 1;
      const pack = {
        ...target.pack,
        packVersion,
        packUpdatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      };
      if (
        brotliCompressSync(Buffer.from(JSON.stringify(pack))).length >
        200 * 1024
      )
        throw new BadRequestException('압축된 팩이 200KB를 초과합니다.');
      const previousVersion = row.publishedVersion;
      row.published = pack;
      row.publishedVersion = packVersion;
      await repo.save(row);
      await manager.getRepository(AdminFestivalVersion).save({
        festivalId: id,
        packVersion,
        pack,
        publishedBy: actor,
        note: `Rollback to ${toVersion}`,
        sizeBytes: Buffer.byteLength(JSON.stringify(pack)),
      });
      const pushedDevices = await this.queuePackUpdate(
        manager,
        id,
        packVersion,
      );
      await this.liveActivity.enqueueFestival(id, manager);
      await this.audit.record(manager, {
        actor,
        action: 'festival.rolled_back',
        target: `festival:${id}`,
        before: { packVersion: previousVersion },
        after: { packVersion, toVersion },
      });
      return { packVersion, etag: `"v${packVersion}"`, pushedDevices };
    });
    await this.cache.invalidatePack(id);
    return result;
  }

  private async queuePackUpdate(
    manager: EntityManager,
    id: string,
    version: number,
  ): Promise<number> {
    const queued = await manager.query<{ id: string }[]>(
      `INSERT INTO "notification_deliveries"
        ("id", "deviceId", "festivalId", "eventKey", "scheduledAt", "nextAttemptAt")
       SELECT gen_random_uuid(), s."deviceId", $1::varchar, $2::varchar, now(), now()
       FROM "device_subscriptions" s
       JOIN "devices" d ON d."id" = s."deviceId"
       WHERE s."festivalId" = $1 AND s."packUpdates" = true
         AND d."notifyPackUpdates" = true
         AND ${PUSH_TARGET_SQL}
       ON CONFLICT ("deviceId", "eventKey") DO NOTHING
       RETURNING "id"`,
      [id, `pack-updated:${id}:${version}`],
    );
    await withInboxSavepoint(manager, async () => {
      // 알림함은 푸시 설정과 무관하게 이 축제를 핀한 로그인 계정에 남긴다.
      const owners = await manager.query<
        Array<{ userId: string; name: string | null }>
      >(
        `SELECT DISTINCT d."userId", f."published"->>'name' AS "name"
         FROM "device_subscriptions" s
         JOIN "devices" d ON d."id" = s."deviceId" AND d."userId" IS NOT NULL
         JOIN "admin_festivals" f ON f."id" = s."festivalId"
         WHERE s."festivalId" = $1::varchar AND s."pinned" = true`,
        [id],
      );
      await recordUserNotifications(
        manager,
        owners.map((row) => row.userId),
        {
          type: 'pack.updated',
          festivalId: id,
          title: `${owners[0]?.name ?? '축제'} 정보 업데이트`,
          body: '새 축제 정보가 준비됐어요. 앱에서 팩을 받아 두세요.',
          route: `/festivals/${id}`,
          subject: { packVersion: String(version) },
          dedupeKey: `pack.updated:${id}:${version}`,
        },
      );
    });
    return queued.length;
  }

  private async get(id: string): Promise<AdminFestival> {
    const row = await this.festivals.findOneBy({ id });
    if (!row) throw new NotFoundException('페스티벌을 찾을 수 없습니다.');
    return row;
  }

  private matchVersion(value: string | undefined): number {
    if (!value || !/^"d[1-9]\d*"$/.test(value))
      throw new HttpException(
        'If-Match: "d{draftVersion}" 헤더가 필요합니다.',
        428,
      );
    return Number(value.slice(2, -1));
  }

  private draftResponse(row: AdminFestival) {
    return {
      ...row.draft,
      draftVersion: row.draftVersion,
      draftUpdatedAt: row.draftUpdatedAt,
      draftUpdatedBy: row.draftUpdatedBy,
      warnings: sourceWarnings(row.draft),
    };
  }
}
