import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash } from 'crypto';
import {
  canonicalFestivalId,
  FESTIVAL_ALIASES,
  HIDDEN_FESTIVAL_IDS,
  isHiddenFestival,
} from '../../../scripts/festival-aliases.cjs';
import { officialAccounts } from '../../../scripts/festival-official-accounts.cjs';
import {
  duplicateCandidates,
  DuplicateCandidate,
  mergeAliasedSummaries,
} from './festival-duplicates';
import { DataSource, Repository } from 'typeorm';
import { AdminFestival } from '../admin/festival/festival.entity';
import { festivalSetId } from '../admin/festival/festival-set-id';
import { setNote } from '../../common/set-note';
import { CrawlTimetableSet } from '../admin/crawl/entity/crawl-timetable-revision.entity';
import { PUBLIC_CRAWL_IMAGE_SQL } from './crawl-image-policy';
import { projectSearchArtists } from './public-artist-search';
import {
  invalidStoredImagePath,
  overlayPublishedImages,
  PublicImageRow,
  storedImageId,
} from './published-image-overlay';
import { Flag } from '../flags/flag.entity';
import { artistNameKeys, normalizeArtistName } from '../../common/artist-name';
import { isIsoInstant } from '../../common/iso-instant';
import {
  mapPoint,
  venueLabelMatches,
  verifiedVenueLocation,
} from '../../common/festival-location';
import {
  CacheService,
  PUBLIC_PACK_PROJECTION_VERSION,
} from '../redis/service/cache.service';
import {
  attachPrugioLineup,
  discoverySummaries,
  DiscoveryRow,
  DiscoverySummary,
  PublishedDiscoveryRow,
  ticketDateRange,
  ticketDateSpanLimit,
} from './crawl-catalog';
import {
  PRUGIO_LINEUP_SEED,
  PRUGIO_LINEUP_URL,
} from '../admin/crawl/service/prugio-lineup';
import {
  WONDERLIVET_DETAIL_SEED,
  WONDERLIVET_LINK_PAGE,
  WONDERLIVET_TICKET_SEED,
} from '../admin/crawl/service/wonderlivet-ticket-link';
import { WONDERLIVET_FESTIVAL_URL } from '../admin/crawl/service/wonderlivet-lineup';
import { instagramUsername } from '../notification/official-news.service';
import {
  SOHYANG_COMMONS_CREDIT,
  SOHYANG_COMMONS_SEED,
} from '../admin/crawl/service/sohyang-commons-profile';
import { festivalZones, isDefaultZoneId } from '../../common/festival-zones';

type Document = Record<string, unknown>;

type ListSortKey = { bucket: 0 | 1 | 2; date: string; id: string };

function listSortKey(
  entry: { id: string; firstDate: string; lastDate: string },
  today: string,
): ListSortKey {
  const bucket =
    entry.firstDate <= today && entry.lastDate >= today
      ? 0
      : entry.firstDate > today
        ? 1
        : 2;
  return {
    bucket,
    date: bucket === 2 ? entry.lastDate : entry.firstDate,
    id: entry.id,
  };
}

function compareListSortKeys(a: ListSortKey, b: ListSortKey): number {
  const dateOrder = a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
  return (
    a.bucket - b.bucket ||
    (a.bucket === 2 ? -dateOrder : dateOrder) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
}

function object(value: unknown): value is Document {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fields(value: unknown, names: readonly string[]): Document {
  if (!object(value)) return {};
  return Object.fromEntries(
    names.filter((name) => name in value).map((name) => [name, value[name]]),
  );
}

function projectedArray(value: unknown, names: readonly string[]): Document[] {
  return requiredArray(value).map((item) => fields(item, names));
}

function unitNumber(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1;
}

/** 존 지도 영역 `{x,y,w,h}`(0..1). 형식이 다르면 null로 보낸다. */
function projectMapArea(value: unknown): Document | null {
  if (!object(value)) return null;
  const { x, y, w, h } = value;
  if (!unitNumber(x) || !unitNumber(y) || !unitNumber(w) || !unitNumber(h))
    return null;
  return { x, y, w, h };
}

function projectZones(value: unknown): Document[] {
  return requiredArray(value).map((zone) => ({
    ...fields(zone, ['id', 'name', 'kind', 'x', 'y', 'order']),
    area: projectMapArea(zone.area),
    landmark: typeof zone.landmark === 'string' ? zone.landmark : null,
  }));
}

function projectMapStages(value: unknown): Document[] {
  return requiredArray(value)
    .filter(
      (item) =>
        typeof item.stageId === 'string' &&
        unitNumber(item.x) &&
        unitNumber(item.y) &&
        unitNumber(item.w),
    )
    .map((item) => fields(item, ['stageId', 'x', 'y', 'w']));
}

/**
 * 존 지도 버전. 지도 이미지·종횡비·존(이름·영역·좌표)·무대 머리글 위치가 바뀔 때만 바뀐다.
 * 앱은 받아 둔 팩의 값과 `GET :id/pack/version`의 값을 비교해 "지도 바뀜(팩 업데이트 필요)"을 띄운다.
 * 존이 없으면 null이다.
 */
export function zoneMapVersion(pack: Document): string | null {
  // 기본 존은 지도에 놓이지 않으므로 존 지도 버전에 넣지 않는다.
  const zones = projectZones(pack.zones).filter(
    (zone) => !isDefaultZoneId(zone.id),
  );
  if (zones.length === 0) return null;
  const canonical = JSON.stringify({
    imageUrl: typeof pack.mapImageUrl === 'string' ? pack.mapImageUrl : null,
    aspect: typeof pack.mapAspect === 'number' ? pack.mapAspect : null,
    zones,
    stages: projectMapStages(pack.mapStages),
  });
  return `zm-${createHash('sha256').update(canonical).digest('hex').slice(0, 12)}`;
}

function projectSource(value: unknown): Document {
  return fields(value, ['name', 'url', 'verifiedAt']);
}

function publicImageUrl(value: unknown): string | null {
  return typeof value === 'string' &&
    (value.startsWith('https://') ||
      value.startsWith('/api/v1/flags/') ||
      value.startsWith('/api/v1/festivals/images/'))
    ? value
    : null;
}

function storedArtistImageUrl(value: unknown): string | null {
  return typeof value === 'string' &&
    /^\/api\/v1\/festivals\/images\/[0-9a-f-]{36}\.webp$/.test(value)
    ? value
    : null;
}

/** 사람이 공식 출처와 대조해 넣은 출연진 사진 소스(공식 사진 출처·저장소 사진 파일). */
const CURATED_ARTIST_PHOTO_SEEDS = new Set([
  'reviewed-artist-photo',
  'reviewed-artist-photo-file',
]);

function artistImageForName(
  name: string,
  imageByName: Map<string, Set<string>>,
): string | null {
  const images = new Set(
    artistNameKeys(name).flatMap((key) => [...(imageByName.get(key) ?? [])]),
  );
  return images.size === 1 ? [...images][0] : null;
}

function projectDirections(value: unknown, venue: unknown): Document {
  const direction = fields(value, [
    'shuttle',
    'transit',
    'parking',
    'memo',
    'lastShuttleAt',
    'lastTrainAt',
    'lastDepartures',
    'mapLinks',
    'location',
    'source',
  ]);
  for (const key of ['shuttle', 'transit', 'parking'] as const) {
    if (direction[key] !== null) {
      const section = fields(direction[key], [
        'body',
        'links',
        ...(key === 'transit'
          ? ['stationName', 'walkMinutes', 'location']
          : []),
        ...(key === 'shuttle' ? ['stopName', 'location'] : []),
      ]);
      section.links = projectedArray(section.links, ['label', 'url']);
      // 역·정류장 좌표는 위도·경도만 보내고 형식이 다르면 null로 보낸다.
      if ('location' in section) section.location = mapPoint(section.location);
      direction[key] = section;
    }
  }
  // 형식이 정해지기 전에 발행된 자유 문장은 앱이 시각으로 해석하지 않도록 null로 보낸다.
  for (const key of ['lastShuttleAt', 'lastTrainAt'] as const)
    if (key in direction && !isIsoInstant(direction[key]))
      direction[key] = null;
  direction.lastDepartures = projectedArray(direction.lastDepartures, [
    'date',
    'shuttleAt',
    'trainAt',
  ]);
  direction.mapLinks = fields(direction.mapLinks, ['naver', 'kakao']);
  const location = verifiedVenueLocation(direction.location);
  direction.location =
    location && venueLabelMatches(location.label, venue) ? location : null;
  direction.source = projectSource(direction.source);
  return direction;
}

export interface PackValueChange {
  before: string | null;
  after: string | null;
}

export interface DepartureTimes {
  shuttleAt: string | null;
  trainAt: string | null;
}

export interface DepartureChange {
  date: string;
  before: DepartureTimes | null;
  after: DepartureTimes | null;
}

export interface PackChanges {
  fromVersion: number;
  toVersion: number;
  sizeBytes: number;
  changedSets: number | null;
  lastShuttleAt: PackValueChange | null;
  lastTrainAt: PackValueChange | null;
  lastDepartures: DepartureChange[] | null;
}

/** 추가·삭제되었거나 아티스트·무대·시각이 바뀐 공연 수 */
export function changedSetCount(previous: Document, current: Document): number {
  const key = (set: Document) =>
    JSON.stringify([set.artist, set.stageId, set.startsAt, set.endsAt]);
  const before = new Map(
    requiredArray(previous.sets).map((set) => [String(set.id), key(set)]),
  );
  const after = new Map(
    requiredArray(current.sets).map((set) => [String(set.id), key(set)]),
  );
  let count = 0;
  for (const [id, value] of after) if (before.get(id) !== value) count += 1;
  for (const id of before.keys()) if (!after.has(id)) count += 1;
  return count;
}

export function changedDirection(
  previous: Document,
  current: Document,
  field: 'lastShuttleAt' | 'lastTrainAt',
): PackValueChange | null {
  const value = (pack: Document) => {
    const directions = pack.directions as Document | null | undefined;
    const raw = directions?.[field];
    return typeof raw === 'string' ? raw : null;
  };
  const before = value(previous);
  const after = value(current);
  return before === after ? null : { before, after };
}

/** 날짜별 마지막 셔틀·막차 시각이 추가·삭제·변경된 날짜만 날짜순으로 돌려준다. 변경이 없으면 null */
export function changedDepartures(
  previous: Document,
  current: Document,
): DepartureChange[] | null {
  const byDate = (pack: Document) => {
    const directions = pack.directions as Document | null | undefined;
    return new Map(
      requiredArray(directions?.lastDepartures)
        .filter((item) => typeof item.date === 'string')
        .map((item) => [
          item.date as string,
          {
            shuttleAt:
              typeof item.shuttleAt === 'string' ? item.shuttleAt : null,
            trainAt: typeof item.trainAt === 'string' ? item.trainAt : null,
          },
        ]),
    );
  };
  const before = byDate(previous);
  const after = byDate(current);
  const changes = [...new Set([...before.keys(), ...after.keys()])]
    .sort()
    .flatMap((date) => {
      const from = before.get(date) ?? null;
      const to = after.get(date) ?? null;
      return JSON.stringify(from) === JSON.stringify(to)
        ? []
        : [{ date, before: from, after: to }];
    });
  return changes.length ? changes : null;
}

/**
 * 변경 요약 ETag. 현재 팩 ETag를 키에 넣어, 같은 packVersion이라도
 * 이미지 승인으로 공개 팩 본문·sizeBytes가 바뀌면 함께 바뀐다.
 */
export function packChangesEtag(fromVersion: number, packEtag: string): string {
  const pack = packEtag.replace(/^W\//, '').replace(/^"|"$/g, '');
  return `"cdm${PUBLIC_PACK_PROJECTION_VERSION}-chg${fromVersion}-${pack}"`;
}

export function publicPackEtag(packVersion: number): string {
  return `"cdm${PUBLIC_PACK_PROJECTION_VERSION}-v${packVersion}"`;
}

/** 관리자가 지정한 연기·취소 상태. 모르는 값이나 지정이 없으면 `scheduled`다. */
function eventStatus(value: unknown): string {
  return value === 'postponed' || value === 'cancelled' ? value : 'scheduled';
}

function projectPack(pack: Document): Document {
  const result = fields(pack, [
    'id',
    'name',
    'venue',
    'timezone',
    'eventPeriod',
    'flagsEnabled',
    'packVersion',
    'packUpdatedAt',
    'rules',
    'mapImageUrl',
    'mapAspect',
  ]);
  if (object(pack.eventPeriod))
    result.eventPeriod = fields(pack.eventPeriod, ['firstDate', 'lastDate']);
  if (
    pack.timetableStatus === 'unpublished' ||
    pack.timetableStatus === 'verified'
  )
    result.timetableStatus = pack.timetableStatus;
  result.eventStatus = eventStatus(pack.eventStatus);
  result.thumbUrl = publicImageUrl(pack.thumbUrl);
  result.ticketLinks = projectedArray(pack.ticketLinks, ['label', 'url']);
  result.days = projectedArray(pack.days, ['date', 'startsAt', 'endsAt']);
  result.source = projectSource(pack.source);
  result.stages = projectedArray(pack.stages, ['id', 'name', 'order', 'color']);
  result.sets = projectedArray(pack.sets, [
    'id',
    'stageId',
    'artist',
    'startsAt',
    'endsAt',
    'note',
    'imageUrl',
  ]).map((set) => ({
    ...set,
    id: festivalSetId(set),
    note: setNote(set.note),
    imageUrl: storedArtistImageUrl(set.imageUrl),
  }));
  const artists = new Map<string, { name: string; imageUrl: string | null }>();
  for (const set of requiredArray(result.sets)) {
    if (typeof set.artist !== 'string' || !set.artist.trim()) continue;
    const name = set.artist.trim();
    const key = artistNameKeys(name)[0];
    const imageUrl = set.imageUrl as string | null;
    const existing = artists.get(key);
    if (!existing) artists.set(key, { name, imageUrl });
    else if (!existing.imageUrl && imageUrl) existing.imageUrl = imageUrl;
  }
  if (requiredArray(result.sets).length === 0) {
    for (const artist of requiredArray(pack.artists)) {
      if (typeof artist.name !== 'string' || !artist.name.trim()) continue;
      const name = artist.name.trim();
      const key = artistNameKeys(name)[0];
      if (!artists.has(key))
        artists.set(key, {
          name,
          imageUrl: storedArtistImageUrl(artist.imageUrl),
        });
    }
  }
  result.artists = [...artists.values()];
  const stageNames = new Map(
    requiredArray(result.stages)
      .filter((stage) => typeof stage.id === 'string')
      .map((stage) => [stage.id, stage.name]),
  );
  result.timetable = requiredArray(result.sets)
    .sort((a, b) => String(a.startsAt).localeCompare(String(b.startsAt)))
    .map((set) => ({
      ...set,
      date:
        typeof set.startsAt === 'string'
          ? dateInSeoul(new Date(set.startsAt))
          : null,
      stageName: stageNames.get(set.stageId) ?? null,
    }));
  result.timetableStatus =
    requiredArray(result.sets).length > 0 ? 'available' : 'pending';
  result.zones = projectZones(festivalZones(pack));
  result.mapStages = projectMapStages(pack.mapStages);
  result.mapVersion = zoneMapVersion(pack);
  result.flags = requiredArray(pack.flags)
    .filter(
      (flag) =>
        (flag.visibility === undefined || flag.visibility === 'public') &&
        flag.hidden !== true,
    )
    .map((flag) => {
      const profile = fields(flag, [
        'id',
        'name',
        'bio',
        'followerCount',
        'planVisible',
        'homeZoneId',
      ]);
      profile.thumbUrl = publicImageUrl(flag.thumbUrl);
      profile.photoUrl = publicImageUrl(flag.photoUrl);
      profile.tags = Array.isArray(flag.tags)
        ? flag.tags.filter((tag): tag is string => typeof tag === 'string')
        : [];
      profile.plan =
        flag.planVisible === true && Array.isArray(flag.plan)
          ? flag.plan.filter((id): id is string => typeof id === 'string')
          : [];
      return profile;
    });
  result.directions = projectDirections(pack.directions, pack.venue);
  result.checklist = projectedArray(pack.checklist, [
    'id',
    'label',
    'required',
    'note',
  ]);
  result.rules = Array.isArray(pack.rules)
    ? pack.rules.filter((rule): rule is string => typeof rule === 'string')
    : [];
  return result;
}

const MAX_ARTIST_NAMES = 50;

/** 목록 검색용 출연진 이름. 표기 변형은 첫 표기만 남기고 최대 50개로 자른다. */
function artistNames(artists: unknown): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const artist of requiredArray(artists)) {
    if (typeof artist.name !== 'string') continue;
    const name = artist.name.trim();
    const keys = name ? artistNameKeys(name) : [];
    if (!keys.length || keys.some((key) => seen.has(key))) continue;
    keys.forEach((key) => seen.add(key));
    names.push(name);
    if (names.length === MAX_ARTIST_NAMES) break;
  }
  return names;
}

function requiredArray(value: unknown): Document[] {
  return Array.isArray(value)
    ? value.filter(
        (item): item is Document =>
          item !== null && typeof item === 'object' && !Array.isArray(item),
      )
    : [];
}

function dateInSeoul(now: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export function envelopeEtag(etag: string): string {
  return `"cdm1-${etag.slice(1, -1)}"`;
}

export interface PublicPosterRow {
  objectKey: string;
  seed: string | null;
  festivalId: string | null;
  festivalSourceUrl: string | null;
  artistName: string | null;
}

/** 공식 인스타그램 공개 조회에서 돌려주는 최근 게시물 수 */
const OFFICIAL_NEWS_LIMIT = 6;

export interface OfficialNewsView {
  festivalId: string;
  available: boolean;
  account: { username: string; url: string } | null;
  fetchedAt: string | null;
  posts: {
    id: string;
    caption: string | null;
    mediaType: string;
    imageUrl: string | null;
    permalink: string;
    postedAt: string;
  }[];
}

@Injectable()
export class PublicFestivalService {
  constructor(
    @InjectRepository(AdminFestival)
    private readonly festivals: Repository<AdminFestival>,
    @InjectRepository(Flag)
    private readonly flagRecords: Repository<Flag>,
    private readonly dataSource: DataSource,
    private readonly cache: CacheService,
  ) {}

  /** 공개 정책을 통과한 수집 포스터 한 장과 승인 출연진 사진 검토 정보를 찾는다. */
  async findPublicPoster(imageId: string): Promise<PublicPosterRow | null> {
    const rows = await this.dataSource.query<PublicPosterRow[]>(
      `SELECT image."objectKey", source."parserConfig"->>'seed' AS seed,
         review."festivalId" AS "festivalId",
         review."festivalSourceUrl" AS "festivalSourceUrl",
         review."artistName" AS "artistName"
       FROM crawl_images image
       JOIN crawl_sources source ON source.id = image."sourceId"
       LEFT JOIN crawl_artist_image_reviews review ON
         review."sourceId" = source.id AND review."imageId" = image.id
         AND review.status = 'approved'
       WHERE image.id = $1
         AND ${PUBLIC_CRAWL_IMAGE_SQL}`,
      [imageId],
    );
    return rows[0] ?? null;
  }

  /** Require one current catalog artist, without relying on any image source. */
  async hasCurrentArtist(
    festivalId: string,
    festivalSourceUrl: string,
    artistName: string,
  ): Promise<boolean> {
    if (!/^fst_[0-9a-z]+$/.test(festivalId)) return false;
    const name = normalizeArtistName(artistName);
    if (!name) return false;
    const published = await this.festivals.findOne({
      where: { id: festivalId },
    });
    if (published?.published && published.publishedVersion > 0) {
      const pack = projectPack(published.published);
      if (!object(pack.source) || pack.source.url !== festivalSourceUrl)
        return false;
      return (
        requiredArray(pack.artists).filter(
          (artist) =>
            typeof artist.name === 'string' &&
            normalizeArtistName(artist.name) === name,
        ).length === 1
      );
    }
    const entry = (await this.discoveryCatalog()).find(
      (item) => item.id === festivalId,
    );
    return (
      entry?.sourceUrl === festivalSourceUrl &&
      (entry.artists ?? []).filter(
        (artist) => normalizeArtistName(artist.name) === name,
      ).length === 1
    );
  }

  /** Private crawl input. Keep the exact displayed name and festival source together. */
  async missingArtistImages(): Promise<
    { festivalId: string; festivalSourceUrl: string; artistName: string }[]
  > {
    const published = await this.dataSource.query<
      { id: string; published: Document }[]
    >(
      `SELECT id, published FROM admin_festivals WHERE published IS NOT NULL AND "publishedVersion" > 0`,
    );
    const publishedPacks = published.map((row) => ({
      id: row.id,
      pack: projectPack(row.published),
    }));
    const publishedImageRows = await this.publicImageRows(
      publishedPacks.map((row) => row.id),
      publishedPacks.flatMap((row) => this.storedImageIds(row.pack)),
    );
    const discovered = await this.discoveryCatalog();
    const profileImages = await this.attachStoredImages(discovered, true);
    const publishedIds = new Set(published.map((row) => row.id));
    const discoveredSources = [
      ...new Set(
        discovered
          .filter((row) => !publishedIds.has(row.id))
          .flatMap((row) => row.sourceUrls),
      ),
    ];
    const timetableRevisions = discoveredSources.length
      ? await this.dataSource.query<
          {
            festivalSourceUrl: string;
            linkedSourceUrl: string | null;
            sets: CrawlTimetableSet[];
          }[]
        >(
          `SELECT DISTINCT ON (revision."sourceId")
             revision."festivalSourceUrl",
             CASE WHEN timetable_source.kind = 'timetable'
               AND timetable_source.enabled = true
               AND timetable_source."parserConfig"->>'festivalSourceUrl' = revision."festivalSourceUrl"
               THEN (
                 SELECT official_source."parserConfig"->>'festivalSourceUrl'
                 FROM crawl_sources official_source
                 WHERE official_source.kind = 'discovery'
                   AND official_source.enabled = true
                   AND official_source.url = revision."festivalSourceUrl"
                   AND official_source."parserConfig"->>'festivalSourceUrl' = ANY($1::text[])
                 LIMIT 1
               )
               ELSE NULL END AS "linkedSourceUrl",
             revision.sets
           FROM crawl_timetable_revisions revision
           LEFT JOIN crawl_sources timetable_source ON timetable_source.id = revision."sourceId"
           WHERE revision.status = 'verified'
             AND (
               revision."festivalSourceUrl" = ANY($1::text[])
               OR (timetable_source.kind = 'timetable'
                 AND timetable_source.enabled = true
                 AND timetable_source."parserConfig"->>'festivalSourceUrl' = revision."festivalSourceUrl"
                 AND EXISTS (
                   SELECT 1 FROM crawl_sources official_source
                   WHERE official_source.kind = 'discovery'
                     AND official_source.enabled = true
                     AND official_source.url = revision."festivalSourceUrl"
                     AND official_source."parserConfig"->>'festivalSourceUrl' = ANY($1::text[])
                 ))
             )
           ORDER BY revision."sourceId", revision."verifiedAt" DESC,
             revision."createdAt" DESC, revision.id DESC`,
          [discoveredSources],
        )
      : [];
    const products = discoveredSources.filter((url) =>
      /^https:\/\/world\.nol\.com\/en\/ticket\/products\/\d+$/.test(url),
    );
    const reviewedLineups = products.length
      ? await this.dataSource.query<
          { productUrl: string; artists: { name: string }[] }[]
        >(
          `SELECT revision."productUrl", revision.artists
           FROM crawl_lineup_revisions revision
           JOIN crawl_sources lineup_source ON lineup_source.id = revision."sourceId"
           WHERE revision.status = 'approved'
             AND revision."productUrl" = ANY($1::text[])
             AND lineup_source.url = revision."productUrl"
             AND lineup_source.kind = 'discovery'
             AND lineup_source.parser = 'ticket-list'
             AND lineup_source.enabled = TRUE
             AND EXISTS (
               SELECT 1 FROM crawl_runs run
               WHERE run."sourceId" = revision."sourceId"
                 AND run.id = (
                   SELECT newest.id FROM crawl_runs newest
                   WHERE newest."sourceId" = revision."sourceId"
                   ORDER BY newest."startedAt" DESC LIMIT 1
                 )
                 AND run.result <> 'failed' AND run."finishedAt" IS NOT NULL
                 AND EXISTS (
                   SELECT 1 FROM jsonb_array_elements(COALESCE(run."lineupEvidence", '[]'::jsonb)) evidence
                   WHERE evidence->>'sourceUrl' = revision."productUrl"
                     AND evidence->>'imageUrl' = revision."imageUrl"
                     AND evidence->>'imageHash' = revision."imageHash"
                     AND evidence->>'parserVersion' = revision."parserVersion"
                     AND evidence->>'status' = 'ok'
                     AND evidence->'rawLines' = revision."rawLines"
                 )
             )
           ORDER BY revision."reviewedAt" DESC, revision.id DESC`,
          [products],
        )
      : [];
    const targets: {
      festivalId: string;
      festivalSourceUrl: string;
      artistName: string;
    }[] = [];
    const entries: { id: string; detail: Document }[] = [
      ...publishedPacks.map((row) => ({
        id: row.id,
        detail: this.overlayPublishedPack(
          row.pack,
          row.id,
          publishedImageRows,
          row.pack,
        ).document,
      })),
      ...discovered
        .filter((row) => !publishedIds.has(row.id))
        .map((row) => ({
          id: row.id,
          detail: {
            artists: row.artists ?? [],
            sourceUrl: row.sourceUrl,
          },
        })),
    ];
    for (const { id, detail } of entries) {
      const source = object(detail.source)
        ? detail.source.url
        : detail.sourceUrl;
      if (typeof source !== 'string' || !source.startsWith('https://'))
        continue;
      for (const artist of requiredArray(detail.artists)) {
        if (
          typeof artist.name === 'string' &&
          artist.name.trim() &&
          artist.name.length <= 160 &&
          !artist.imageUrl
        ) {
          targets.push({
            festivalId: id,
            festivalSourceUrl: source,
            artistName: artist.name,
          });
        }
      }
    }
    for (const entry of discovered) {
      if (publishedIds.has(entry.id)) continue;
      const primaryImages = new Map<string, Set<string>>();
      const relatedImages = new Map<string, Set<string>>();
      const addImage = (
        map: Map<string, Set<string>>,
        name: string,
        url: string,
      ) => {
        for (const key of artistNameKeys(name)) {
          const images = map.get(key) ?? new Set<string>();
          images.add(url);
          map.set(key, images);
        }
      };
      for (const artist of entry.artists ?? [])
        if (artist.imageUrl)
          addImage(primaryImages, artist.name, artist.imageUrl);
      for (const [key, imageId] of profileImages) {
        const [scope, sourceUrl, name] = key.split('\u0000');
        if (
          (scope !== '*' && scope !== entry.id) ||
          !entry.sourceUrls.includes(sourceUrl)
        )
          continue;
        const url = `/api/v1/festivals/images/${imageId}.webp`;
        addImage(relatedImages, name, url);
        if (sourceUrl === entry.sourceUrl) addImage(primaryImages, name, url);
      }
      const existingNames = new Set(
        (entry.artists ?? []).flatMap((artist) => artistNameKeys(artist.name)),
      );
      for (const lineup of reviewedLineups) {
        if (!entry.sourceUrls.includes(lineup.productUrl)) continue;
        for (const artist of lineup.artists ?? []) {
          if (
            typeof artist.name !== 'string' ||
            !artist.name.trim() ||
            artist.name.length > 160
          )
            continue;
          const keys = artistNameKeys(artist.name);
          if (keys.some((key) => existingNames.has(key))) continue;
          if (
            artistImageForName(artist.name, primaryImages) ??
            artistImageForName(artist.name, relatedImages)
          ) {
            keys.forEach((key) => existingNames.add(key));
            continue;
          }
          targets.push({
            festivalId: entry.id,
            festivalSourceUrl: entry.sourceUrl,
            artistName: artist.name,
          });
          keys.forEach((key) => existingNames.add(key));
        }
      }
      for (const revision of timetableRevisions) {
        if (
          !entry.sourceUrls.includes(revision.festivalSourceUrl) &&
          (!revision.linkedSourceUrl ||
            !entry.sourceUrls.includes(revision.linkedSourceUrl))
        )
          continue;
        for (const set of revision.sets ?? []) {
          if (
            typeof set.artist !== 'string' ||
            !set.artist.trim() ||
            set.artist.length > 160
          )
            continue;
          const keys = artistNameKeys(set.artist);
          if (keys.some((key) => existingNames.has(key))) continue;
          if (
            artistImageForName(set.artist, primaryImages) ||
            artistImageForName(set.artist, relatedImages)
          ) {
            keys.forEach((key) => existingNames.add(key));
            continue;
          }
          targets.push({
            festivalId: entry.id,
            festivalSourceUrl: entry.sourceUrl,
            artistName: set.artist,
          });
          keys.forEach((key) => existingNames.add(key));
        }
      }
    }
    return targets.sort((a, b) =>
      `${a.festivalId}\u0000${a.artistName}`.localeCompare(
        `${b.festivalId}\u0000${b.artistName}`,
      ),
    );
  }

  private async cachedPublished(id: string): Promise<Document> {
    const generation = await this.cache.packGeneration(id);
    if (generation !== null) {
      const cached = await this.cache.getPack<Document>(id, generation);
      if (cached !== null) return cached;
    }
    const row = await this.festivals.findOne({ where: { id } });
    if (!row?.published || row.publishedVersion < 1)
      throw new NotFoundException({
        code: 'FESTIVAL_NOT_FOUND',
        message: '공개된 페스티벌을 찾을 수 없습니다.',
      });
    const document = projectPack(row.published);
    if (generation !== null) await this.cache.setPack(id, generation, document);
    return document;
  }

  private async publishedWithEtag(
    id: string,
  ): Promise<{ document: Document; etag: string }> {
    id = canonicalFestivalId(id);
    const pack = await this.cachedPublished(id);
    const rows = await this.publicImageRows([id], this.storedImageIds(pack));
    // Check the current roster once even if Redis still holds an older pack.
    const hasApprovedImage = rows.some(
      (row) =>
        row.seed === 'commons-approved-profile' && row.reviewFestivalId === id,
    );
    const currentFestival = hasApprovedImage
      ? await this.festivals.findOne({ where: { id } })
      : null;
    const currentPack =
      currentFestival?.published && currentFestival.publishedVersion > 0
        ? projectPack(currentFestival.published)
        : null;
    return this.overlayPublishedPack(pack, id, rows, currentPack);
  }

  private storedImageIds(pack: Document): string[] {
    return [
      ...new Set(
        [
          pack.thumbUrl,
          ...requiredArray(pack.sets).map((set) => set.imageUrl),
          // 공연 없이 출연진만 있는 팩도 저장된 출연진 사진을 공개한다.
          ...requiredArray(pack.artists).map((artist) => artist.imageUrl),
        ]
          .map(storedImageId)
          .filter((imageId): imageId is string => imageId !== null),
      ),
    ];
  }

  private async publicImageRows(
    festivalIds: string[],
    storedIds: string[],
  ): Promise<PublicImageRow[]> {
    if (!festivalIds.length) return [];
    return this.dataSource.query<PublicImageRow[]>(
      `SELECT image.id, source."parserConfig"->>'seed' AS seed,
         review."artistName" AS "artistName",
         review."festivalId" AS "reviewFestivalId",
         review."festivalSourceUrl" AS "festivalSourceUrl",
         review.author, review.license, review."licenseUrl",
         review."filePageUrl" AS "sourceUrl",
         rights_run.id AS "rightsRunId"
       FROM crawl_images image
       JOIN crawl_sources source ON source.id = image."sourceId"
       LEFT JOIN crawl_artist_image_reviews review ON
         review."sourceId" = source.id AND review."imageId" = image.id
         AND review.status = 'approved'
       LEFT JOIN LATERAL (
         SELECT rights.id FROM crawl_runs rights
         WHERE rights."sourceId" = source.id
           AND rights."finishedAt" IS NOT NULL
         ORDER BY rights."startedAt" DESC, rights.id DESC LIMIT 1
       ) rights_run ON review.id IS NOT NULL
       WHERE (image.id = ANY($2::uuid[]) OR review."festivalId" = ANY($1::text[]))
         AND (source."parserConfig"->>'seed' IS DISTINCT FROM 'commons-approved-profile'
           OR review."festivalId" = ANY($1::text[]))
         AND ${PUBLIC_CRAWL_IMAGE_SQL}`,
      [festivalIds, [...new Set(storedIds)]],
    );
  }

  private overlayPublishedPack(
    pack: Document,
    id: string,
    rows: PublicImageRow[],
    currentPack: Document | null,
  ): { document: Document; etag: string } {
    const storedIds = new Set(this.storedImageIds(pack));
    const sourceUrl =
      currentPack && object(currentPack.source) ? currentPack.source.url : null;
    const artistCounts = new Map<string, number>();
    for (const artist of requiredArray(currentPack?.artists)) {
      if (typeof artist.name !== 'string') continue;
      const name = normalizeArtistName(artist.name);
      if (name) artistCounts.set(name, (artistCounts.get(name) ?? 0) + 1);
    }
    return overlayPublishedImages(
      pack,
      id,
      rows.filter(
        (row) =>
          (storedIds.has(row.id) || row.reviewFestivalId === id) &&
          (row.seed !== 'commons-approved-profile' ||
            (row.reviewFestivalId === id &&
              row.festivalSourceUrl === sourceUrl &&
              !!row.artistName &&
              artistCounts.get(normalizeArtistName(row.artistName)) === 1)),
      ),
    );
  }

  async published(id: string): Promise<Document> {
    return (await this.publishedWithEtag(id)).document;
  }

  async publishedPack(
    id: string,
  ): Promise<{ document: Document; etag: string }> {
    return this.publishedWithEtag(id);
  }

  /**
   * 수집 카탈로그. 별칭 항목의 예매처·출처·출연진은 다른 보정을 모두 마친 뒤 대표 항목에 합친다
   * (자동 발행이 대표 팩을 새 버전으로 낸다).
   */
  private async discoveryCatalog(
    includePublished = false,
  ): Promise<DiscoverySummary[]> {
    const summaries = await this.unmergedDiscoveryCatalog(includePublished);
    mergeAliasedSummaries([
      ...summaries,
      ...(await this.publishedAliasSummaries(summaries)),
    ]);
    return summaries;
  }

  /**
   * 수집 목록에 없고 발행본만 남은 별칭 항목. 예매 링크·출처·출연진·공식 계정을 대표 항목에 합치는 데만 쓰고
   * 카탈로그에는 넣지 않는다.
   */
  private async publishedAliasSummaries(
    summaries: DiscoverySummary[],
  ): Promise<DiscoverySummary[]> {
    const listed = new Set(summaries.map((summary) => summary.id));
    const ids = Object.entries(FESTIVAL_ALIASES)
      .filter(
        ([alias, canonical]) => listed.has(canonical) && !listed.has(alias),
      )
      .map(([alias]) => alias);
    if (!ids.length) return [];
    const rows = await this.dataSource.query<
      { id: string; published: Document | null }[]
    >(
      `SELECT id, published FROM admin_festivals
       WHERE id = ANY($1::text[]) AND published IS NOT NULL AND "publishedVersion" > 0`,
      [ids],
    );
    return (rows ?? []).flatMap(({ id, published }) => {
      if (!object(published)) return [];
      const source = object(published.source) ? published.source : {};
      const sourceUrl = typeof source.url === 'string' ? source.url : null;
      const ticketLinks = projectedArray(published.ticketLinks, [
        'label',
        'url',
      ]).filter(
        (link): link is { label: string; url: string } =>
          typeof link.label === 'string' && typeof link.url === 'string',
      );
      const artists = requiredArray(published.artists)
        .filter((artist) => typeof artist.name === 'string')
        // 사진은 합친 출처 URL로 기존 공식 사진 매칭이 다시 찾는다(출처 표기 누락 방지).
        .map((artist) => ({ name: artist.name as string }));
      const instagram = published.officialInstagramUrl;
      return [
        {
          id,
          name: typeof published.name === 'string' ? published.name : id,
          venue: typeof published.venue === 'string' ? published.venue : '',
          firstDate: '',
          lastDate: '',
          packVersion: 0,
          flagsEnabled: false,
          thumbUrl: null,
          ticketLinks,
          status: 'discovered',
          sourceUrl: sourceUrl ?? '',
          sourceUrls: sourceUrl ? [sourceUrl] : [],
          sortAt: '',
          ...(artists.length ? { artists } : {}),
          ...(typeof instagram === 'string'
            ? { officialInstagramUrl: instagram }
            : {}),
        } satisfies DiscoverySummary,
      ];
    });
  }

  private async unmergedDiscoveryCatalog(
    includePublished: boolean,
  ): Promise<DiscoverySummary[]> {
    const discoveryRows = await this.dataSource.transaction(
      'REPEATABLE READ',
      async (manager) => {
        const dateRows = await manager.query<{ url: string; date: string }[]>(
          `SELECT DISTINCT item->'after'->>'url' AS url,
             item->'after'->>'date' AS date
           FROM crawl_proposals proposal
           CROSS JOIN LATERAL jsonb_array_elements(proposal.items) item
           WHERE proposal.kind = 'festival.new'
             AND item->'after'->>'url' IS NOT NULL
             AND item->>'decision' IS DISTINCT FROM 'rejected'
             AND proposal.status IS DISTINCT FROM 'rejected'
             AND NULLIF(btrim(item->'after'->>'name'), '') IS NOT NULL
             AND NULLIF(btrim(item->'after'->>'venue'), '') IS NOT NULL
             AND NULLIF(btrim(item->'after'->>'date'), '') IS NOT NULL`,
        );
        const validDates = dateRows.filter(({ url, date }) =>
          ticketDateRange(date, ticketDateSpanLimit(url)),
        );
        if (!validDates.length) return [];
        return manager.query<DiscoveryRow[]>(
          `WITH candidates AS (
         SELECT item->'after' AS candidate,
           item->'after'->>'url' AS url,
           source.url AS "sourceUrl",
           catalog.url AS "catalogUrl",
           source."parserConfig"->>'seed' AS "sourceSeed",
           item->>'decision' AS decision,
           p.status AS "proposalStatus",
           p."createdAt" AS created_at,
           p.id AS proposal_id
         FROM crawl_proposals p
         LEFT JOIN crawl_sources source ON source.id = p."sourceId"
         CROSS JOIN LATERAL jsonb_array_elements(p.items) item
         CROSS JOIN LATERAL jsonb_array_elements_text(
           CASE WHEN jsonb_typeof(source."parserConfig"->'festivalSourceUrls') = 'array'
             THEN source."parserConfig"->'festivalSourceUrls'
             ELSE jsonb_build_array(COALESCE(
               NULLIF(source."parserConfig"->>'festivalSourceUrl', ''),
               item->'after'->>'url')) END
         ) catalog(url)
         WHERE p.kind = 'festival.new'
           AND item->'after'->>'url' IS NOT NULL
       ), latest_decision AS (
         SELECT DISTINCT ON (url) url, decision, "proposalStatus"
         FROM candidates
         ORDER BY url, created_at DESC, proposal_id DESC
       ), latest AS (
         SELECT DISTINCT ON (url) * FROM candidates
         WHERE decision IS DISTINCT FROM 'rejected'
           AND "proposalStatus" IS DISTINCT FROM 'rejected'
           AND NULLIF(btrim(candidate->>'name'), '') IS NOT NULL
           AND NULLIF(btrim(candidate->>'venue'), '') IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM jsonb_to_recordset($3::jsonb)
               AS valid(url text, date text)
             WHERE valid.url = candidates.url
               AND valid.date = candidates.candidate->>'date'
           )
         ORDER BY url, COALESCE("sourceUrl" = url, false) DESC,
           created_at DESC, proposal_id DESC
       ), details AS (
         SELECT "catalogUrl" AS url,
           (array_agg(candidate->>'officialInstagramUrl' ORDER BY created_at DESC, proposal_id DESC)
             FILTER (WHERE "sourceSeed" IS DISTINCT FROM 'official-ticket-link-detail'
               AND decision IS DISTINCT FROM 'rejected'
               AND "proposalStatus" IS DISTINCT FROM 'rejected'
               AND candidate->>'officialInstagramUrl' IS NOT NULL))[1] AS account,
           (array_agg(candidate->>'posterUrl' ORDER BY created_at DESC, proposal_id DESC)
             FILTER (WHERE "sourceSeed" IS DISTINCT FROM 'official-ticket-link-detail'
               AND decision IS DISTINCT FROM 'rejected'
               AND "proposalStatus" IS DISTINCT FROM 'rejected'
               AND candidate->>'posterUrl' IS NOT NULL))[1] AS poster,
           (array_agg(jsonb_build_object(
               'artists', candidate->'artists', 'url', candidate->>'url')
               ORDER BY created_at DESC, proposal_id DESC, candidates.url DESC)
             FILTER (WHERE "sourceSeed" IS DISTINCT FROM 'official-ticket-link-detail'
               AND decision IS DISTINCT FROM 'rejected'
               AND "proposalStatus" IS DISTINCT FROM 'rejected'
               AND regexp_replace(candidate->>'url', '[?#].*$', '') NOT IN (
                 'https://www.mintpaper.co.kr/posts/4819',
                 'https://mintpaper.co.kr/posts/4819')
               AND jsonb_array_length(CASE WHEN jsonb_typeof(candidate->'artists') = 'array'
                 THEN candidate->'artists' ELSE '[]'::jsonb END) > 0))[1] AS "artistDetails",
           (array_agg(candidate->'artists'
               ORDER BY created_at DESC, proposal_id DESC, candidates.url DESC)
             FILTER (WHERE "sourceSeed" = 'official-lineup'
               AND decision IS DISTINCT FROM 'rejected'
               AND "proposalStatus" IS DISTINCT FROM 'rejected'
               AND regexp_replace(candidate->>'url', '[?#].*$', '') IN (
                 'https://www.mintpaper.co.kr/posts/4819',
                 'https://mintpaper.co.kr/posts/4819',
                 'https://www.mintpaper.co.kr/posts/4870',
                 'https://mintpaper.co.kr/posts/4870',
                 'https://www.mintpaper.co.kr/festivals/178/notice/4870',
                 'https://mintpaper.co.kr/festivals/178/notice/4870')
               AND jsonb_array_length(CASE WHEN jsonb_typeof(candidate->'artists') = 'array'
                 THEN candidate->'artists' ELSE '[]'::jsonb END) > 0))[1] AS "officialProfileArtists",
           (array_agg(jsonb_build_object(
               'point', candidate->'location',
               'sourceUrl', candidate->>'url',
               'verifiedAt', created_at)
               ORDER BY created_at DESC, proposal_id DESC)
             FILTER (WHERE candidate->'location' IS NOT NULL
               AND decision IS DISTINCT FROM 'rejected'
               AND "proposalStatus" IS DISTINCT FROM 'rejected'
               AND candidate->>'url' = "catalogUrl"
               AND candidate->>'url' ~ '^https://ticket[.]melon[.]com/performance/index[.]htm[?]prodId=[1-9][0-9]*$'))[1] AS "locationEvidence"
         FROM candidates GROUP BY "catalogUrl"
       ), location_diff AS (
         SELECT DISTINCT ON (source.url) source.url,
           jsonb_build_object(
             'point', item->'after',
             'sourceUrl', source.url,
             'verifiedAt', proposal."createdAt"
           ) AS evidence
         FROM crawl_proposals proposal
         JOIN crawl_sources source ON source.id = proposal."sourceId"
         CROSS JOIN LATERAL jsonb_array_elements(proposal.items) item
         WHERE proposal.kind = 'directions.diff'
           AND proposal.status <> 'rejected'
           AND item->>'decision' <> 'rejected'
           AND item->>'path' = '/directions/location'
           AND source.url ~ '^https://ticket[.]melon[.]com/performance/index[.]htm[?]prodId=[1-9][0-9]*$'
         ORDER BY source.url, proposal."createdAt" DESC, proposal.id DESC
       )
       SELECT (latest.candidate - 'artistSourceUrl' - 'officialProfileArtists') || jsonb_strip_nulls(jsonb_build_object(
           'officialInstagramUrl', details.account, 'posterUrl', details.poster,
           'artists', details."artistDetails"->'artists',
           'artistSourceUrl', details."artistDetails"->>'url',
           'officialProfileArtists', details."officialProfileArtists",
           'locationEvidence', COALESCE(location_diff.evidence, details."locationEvidence")
         )) AS candidate,
         latest_decision.decision,
         latest_decision."proposalStatus",
         (SELECT item->'after'
          FROM crawl_proposals proposal
          JOIN crawl_sources source ON source.id = proposal."sourceId"
          CROSS JOIN LATERAL jsonb_array_elements(proposal.items) item
          WHERE source.kind = 'discovery' AND source.url = $1::text
            AND source."parserConfig"->>'seed' = $2::text
            AND proposal.kind = 'festival.new'
            AND proposal.status <> 'rejected'
            AND item->>'decision' <> 'rejected'
          ORDER BY proposal."createdAt" DESC, proposal.id DESC
          LIMIT 1) AS "prugioCandidate"
       FROM latest JOIN latest_decision USING (url)
       JOIN details USING (url)
       LEFT JOIN location_diff ON location_diff.url = latest.url`,
          [PRUGIO_LINEUP_URL, PRUGIO_LINEUP_SEED, JSON.stringify(validDates)],
        );
      },
    );
    const publishedRows = await this.dataSource.query<PublishedDiscoveryRow[]>(
      `SELECT published->>'name' AS name,
         published->>'venue' AS venue,
         COALESCE(published->'days'->0->>'date', published->'eventPeriod'->>'firstDate') AS "firstDate",
         COALESCE(published->'days'->-1->>'date', published->'eventPeriod'->>'lastDate') AS "lastDate",
         published->'source'->>'url' AS "sourceUrl"
       FROM admin_festivals
       WHERE published IS NOT NULL AND "publishedVersion" > 0`,
    );
    const summaries = discoverySummaries(
      discoveryRows,
      includePublished ? [] : publishedRows,
    );
    attachPrugioLineup(summaries, discoveryRows[0]?.prugioCandidate);
    await this.attachVerifiedWonderlivetTicket(summaries);
    const festivalSourceUrl = 'https://mintpaper.co.kr/festivals/178';
    const related = summaries.filter(
      (summary) =>
        summary.sourceUrl === festivalSourceUrl ||
        summary.sourceUrls.includes(festivalSourceUrl),
    );
    if (!related.length) return summaries;

    const linkRows = await this.dataSource.query<
      { url: string; verifiedTicketUrls: string }[]
    >(
      `SELECT child.url, parent."parserConfig"->>'verifiedTicketUrls' AS "verifiedTicketUrls"
       FROM crawl_sources parent JOIN crawl_sources child
         ON child."parserConfig"->>'festivalSourceUrl' =
            parent."parserConfig"->>'festivalSourceUrl'
       WHERE parent.url = $1 AND parent.enabled = true AND child.enabled = true
         AND parent."parserConfig"->>'seed' = 'official-ticket-links'
         AND parent."parserConfig"->>'festivalSourceUrl' = $2
         AND child."parserConfig"->>'seed' = 'official-ticket-link-detail'
       ORDER BY child.url`,
      ['https://www.mintpaper.co.kr/posts/4821', festivalSourceUrl],
    );
    const verifiedUrls: string[] = [];
    let noticeOrder: string[] = [];
    for (const row of linkRows) {
      let allowed: unknown;
      try {
        allowed = JSON.parse(row.verifiedTicketUrls);
      } catch {
        continue;
      }
      if (
        !Array.isArray(allowed) ||
        allowed.length > 5 ||
        !allowed.every(
          (url) =>
            typeof url === 'string' &&
            /^https:\/\/(?:nol\.yanolja\.com\/ticket\/products|ticket\.yes24\.com\/Perf)\/\d+$/.test(
              url,
            ),
        ) ||
        !allowed.includes(row.url) ||
        verifiedUrls.includes(row.url)
      )
        continue;
      if (!noticeOrder.length) noticeOrder = allowed as string[];
      verifiedUrls.push(row.url);
    }
    verifiedUrls.sort(
      (a, b) => noticeOrder.indexOf(a) - noticeOrder.indexOf(b),
    );
    const verifiedYes24Ids = new Set(
      verifiedUrls
        .map(
          (url) => /^https:\/\/ticket\.yes24\.com\/Perf\/(\d+)$/.exec(url)?.[1],
        )
        .filter((id): id is string => !!id),
    );
    const verifiedYes24Product = (url: string) => {
      if (!url.startsWith('https://ticket.yes24.com/')) return true;
      const id =
        /^https:\/\/ticket\.yes24\.com\/(?:English\/)?Perf\/(\d+)$/.exec(
          url,
        )?.[1];
      return !!id && verifiedYes24Ids.has(id);
    };
    const official =
      related.find((summary) => summary.sourceUrl === festivalSourceUrl) ??
      related.find((summary) => summary.sourceUrls.includes(festivalSourceUrl));
    if (official) {
      const eventName = official.name
        .normalize('NFKC')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
      for (const summary of summaries) {
        if (summary === official) continue;
        const productId =
          /^https:\/\/ticket\.yes24\.com\/(?:English\/)?Perf\/(\d+)$/.exec(
            summary.sourceUrl,
          )?.[1];
        if (
          !productId ||
          !verifiedYes24Ids.has(productId) ||
          summary.name
            .normalize('NFKC')
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase() !== eventName ||
          summary.firstDate !== official.firstDate ||
          summary.lastDate < summary.firstDate ||
          summary.lastDate > official.lastDate ||
          summary.sourceUrls.some((url) => {
            const match =
              /^https:\/\/ticket\.yes24\.com\/(?:English\/)?Perf\/(\d+)$/.exec(
                url,
              );
            return (
              url.startsWith('https://ticket.yes24.com/') &&
              match?.[1] !== productId
            );
          })
        )
          continue;
        summary.sourceUrls = [
          ...new Set([
            ...summary.sourceUrls,
            festivalSourceUrl,
            `https://ticket.yes24.com/Perf/${productId}`,
          ]),
        ];
        official.sourceUrls = [
          ...new Set([
            ...official.sourceUrls,
            summary.sourceUrl,
            `https://ticket.yes24.com/Perf/${productId}`,
          ]),
        ];
      }
    }
    for (const summary of related) {
      if (
        /^https:\/\/nol\.yanolja\.com\/ticket\/products\//.test(
          summary.sourceUrl,
        ) ||
        !verifiedYes24Product(summary.sourceUrl)
      )
        summary.sourceUrl = festivalSourceUrl;
      summary.sourceUrls = [
        ...new Set([
          ...summary.sourceUrls.filter(
            (url) =>
              (!/^https:\/\/nol\.yanolja\.com\//.test(url) ||
                verifiedUrls.includes(url)) &&
              verifiedYes24Product(url),
          ),
          festivalSourceUrl,
        ]),
      ];
      const primary = summary.ticketLinks.find(
        (link) =>
          link.url === summary.sourceUrl &&
          (link.label !== 'NOL' || verifiedUrls.includes(link.url)) &&
          verifiedYes24Product(link.url),
      );
      const nol = verifiedUrls
        .filter(
          (url) =>
            url !== primary?.url && url.startsWith('https://nol.yanolja.com/'),
        )
        .map((url) => ({ label: 'NOL', url }));
      const yes24 = verifiedUrls
        .filter(
          (url) =>
            url !== primary?.url && url.startsWith('https://ticket.yes24.com/'),
        )
        .map((url) => ({ label: '예스24', url }));
      const other = summary.ticketLinks.filter(
        (link) =>
          link.url !== primary?.url &&
          link.label !== 'NOL' &&
          !verifiedUrls.includes(link.url) &&
          !/^https:\/\/nol\.yanolja\.com\//.test(link.url) &&
          verifiedYes24Product(link.url) &&
          link.label !== '공식 인스타그램',
      );
      const instagram = summary.ticketLinks.filter(
        (link) => link.label === '공식 인스타그램',
      );
      summary.ticketLinks = [
        ...(primary ? [primary] : []),
        ...nol,
        ...yes24,
        ...other,
        ...instagram,
      ].slice(0, 5);
    }
    return summaries;
  }

  private async attachVerifiedWonderlivetTicket(
    summaries: DiscoverySummary[],
  ): Promise<void> {
    const eventName = /^WONDERLIVET 2026(?: \(원더리벳 2026\))?$/;
    if (
      !summaries.some(
        (summary) =>
          eventName.test(summary.name) &&
          summary.firstDate === '2026-11-20' &&
          summary.lastDate === '2026-11-22' &&
          /^https:\/\/ticket\.melon\.com\/performance\/index\.htm\?prodId=[1-9]\d*$/.test(
            summary.sourceUrl,
          ),
      )
    )
      return;
    const rows = await this.dataSource.query<
      { url: string; candidate: unknown }[]
    >(
      `SELECT child.url, latest.candidate
       FROM crawl_sources parent
       JOIN crawl_runs verified ON verified.id::text =
         parent."parserConfig"->>'verifiedRunId'
       JOIN crawl_sources child ON child.url =
         parent."parserConfig"->>'verifiedTicketUrl'
       JOIN LATERAL (
         SELECT run.result, run."contentHash", run."proposalId" FROM crawl_runs run
         WHERE run."sourceId" = child.id
         ORDER BY run."startedAt" DESC, run.id DESC LIMIT 1
       ) childRun ON childRun.result IN ('proposed', 'unchanged', 'nochange-parsed')
       JOIN LATERAL (
         SELECT p.id AS "proposalId", p.status, p."runId", item->>'decision' AS decision,
           item->'after' AS candidate
         FROM crawl_proposals p
         CROSS JOIN LATERAL jsonb_array_elements(p.items) item
         WHERE p."sourceId" = child.id AND p.kind = 'festival.new'
           AND item->'after'->>'url' = child.url
         ORDER BY p."createdAt" DESC, p.id DESC
         LIMIT 1
       ) latest ON true
       JOIN crawl_runs proposedRun ON proposedRun.id = latest."runId"
         AND proposedRun."sourceId" = child.id
         AND proposedRun.result = 'proposed'
         AND proposedRun."contentHash" IS NOT NULL
         AND (
           (childRun.result IN ('proposed', 'unchanged')
             AND proposedRun."contentHash" = childRun."contentHash")
           OR (childRun.result = 'nochange-parsed'
             AND childRun."proposalId" = latest."proposalId")
         )
       WHERE parent.kind = 'discovery' AND parent.url = $1::text
         AND parent.enabled = true
         AND parent."parserConfig"->>'seed' = $2::text
         AND parent."parserConfig"->>'festivalSourceUrl' = $3::text
         AND verified."sourceId" = parent.id
         AND verified.result IN ('nochange-parsed', 'unchanged')
         AND NOT EXISTS (
           SELECT 1 FROM crawl_runs newer
           WHERE newer."sourceId" = parent.id
             AND newer."startedAt" > verified."startedAt"
         )
         AND child.kind = 'discovery' AND child.enabled = true
         AND child."parserConfig"->>'seed' = $4::text
         AND child."parserConfig"->>'festivalSourceUrl' = $3::text
         AND child."parserConfig"->'festivalSourceUrls' =
           jsonb_build_array(child.url, $3::text)
         AND latest.status IS DISTINCT FROM 'rejected'
         AND latest.decision IS DISTINCT FROM 'rejected'`,
      [
        WONDERLIVET_LINK_PAGE,
        WONDERLIVET_TICKET_SEED,
        WONDERLIVET_FESTIVAL_URL,
        WONDERLIVET_DETAIL_SEED,
      ],
    );
    for (const row of rows) {
      if (
        !/^https:\/\/ticket\.melon\.com\/performance\/index\.htm\?prodId=[1-9]\d*$/.test(
          row.url,
        )
      )
        continue;
      const candidate = row.candidate;
      if (
        !object(candidate) ||
        candidate.url !== row.url ||
        typeof candidate.name !== 'string' ||
        !eventName.test(candidate.name)
      )
        continue;
      const verified = discoverySummaries([{ candidate }]);
      if (
        verified.length !== 1 ||
        verified[0].firstDate !== '2026-11-20' ||
        verified[0].lastDate !== '2026-11-22'
      )
        continue;
      for (const summary of summaries) {
        if (
          summary.sourceUrl !== row.url ||
          !eventName.test(summary.name) ||
          summary.firstDate !== verified[0].firstDate ||
          summary.lastDate !== verified[0].lastDate
        )
          continue;
        if (!summary.sourceUrls.includes(WONDERLIVET_FESTIVAL_URL))
          summary.sourceUrls.push(WONDERLIVET_FESTIVAL_URL);
      }
    }
  }

  async discovered(id: string): Promise<DiscoverySummary | null> {
    if (canonicalFestivalId(id) !== id || isHiddenFestival(id)) return null;
    const entry = (await this.discoveryCatalog()).find(
      (item) => item.id === id,
    );
    if (!entry) return null;
    await this.attachStoredImages([entry]);
    return entry;
  }

  private async attachStoredImages(
    entries: DiscoverySummary[],
    includeTimetableArtists = false,
  ): Promise<Map<string, string>> {
    const imageUrls = [
      ...new Set(
        entries.flatMap((entry) => [
          ...(entry.posterUrl ? [entry.posterUrl] : []),
          ...(entry.artists?.flatMap((artist) =>
            artist.sourceUrl ? [artist.sourceUrl] : [],
          ) ?? []),
        ]),
      ),
    ];
    const images = imageUrls.length
      ? await this.dataSource.query<{ originUrl: string; id: string }[]>(
          `SELECT DISTINCT ON (image."originUrl") image."originUrl", image.id
       FROM crawl_images image
       JOIN crawl_sources source ON source.id = image."sourceId"
       WHERE image."originUrl" = ANY($1::text[])
         AND ${PUBLIC_CRAWL_IMAGE_SQL}
       ORDER BY image."originUrl", image."lastSeenAt" DESC`,
          [imageUrls],
        )
      : [];
    const imageByUrl = new Map(
      images.map((image) => [image.originUrl, image.id]),
    );
    const domesticProductUrls = [
      ...new Set(
        entries.flatMap((entry) =>
          entry.posterUrl &&
          !imageByUrl.has(entry.posterUrl) &&
          /^https:\/\/ticket\.yes24\.com\/Perf\/\d+$/.test(entry.sourceUrl)
            ? [entry.sourceUrl]
            : [],
        ),
      ),
    ];
    const domesticPosterByProduct = new Map<string, string>();
    if (domesticProductUrls.length) {
      const posters = await this.dataSource.query<
        { sourceUrl: string; originUrl: string; id: string }[]
      >(
        `SELECT source.url AS "sourceUrl", image."originUrl", image.id
         FROM crawl_images image
         JOIN crawl_sources source ON source.id = image."sourceId"
         WHERE source.kind = 'discovery'
           AND source.enabled = true
           AND source.url = ANY($1::text[])
           AND image."originUrl" ~ (
             '^https://tkfile[.]yes24[.]com/upload2/PerfBlog/[A-Za-z0-9/_-]+-'
             || substring(source.url from '^https://ticket[.]yes24[.]com/Perf/([0-9]+)$')
             || '[.](jpg|jpeg|png|webp)$')
           AND ${PUBLIC_CRAWL_IMAGE_SQL}
         ORDER BY image."lastSeenAt" DESC`,
        [domesticProductUrls],
      );
      for (const poster of posters) {
        const productId = /^https:\/\/ticket\.yes24\.com\/Perf\/(\d+)$/.exec(
          poster.sourceUrl,
        )?.[1];
        if (
          productId &&
          domesticProductUrls.includes(poster.sourceUrl) &&
          new RegExp(
            `^https://tkfile\\.yes24\\.com/upload2/PerfBlog/[A-Za-z0-9/_-]+-${productId}\\.(?:jpg|jpeg|png|webp)$`,
          ).test(poster.originUrl) &&
          !domesticPosterByProduct.has(poster.sourceUrl)
        )
          domesticPosterByProduct.set(poster.sourceUrl, poster.id);
      }
    }
    const festivalSourceUrls = [
      ...new Set(
        entries
          .filter((entry) => includeTimetableArtists || entry.artists?.length)
          .flatMap((entry) => entry.sourceUrls),
      ),
    ];
    const officialGallerySourceSql = `source."parserConfig"->>'seed' = 'official-artist-gallery'
      AND source."parserConfig"->>'artistOfficialNameSource' =
        'official-notice-and-modal-site'
      AND EXISTS (
        SELECT 1 FROM crawl_sources gallery
        WHERE gallery.kind = 'artist-gallery'
          AND gallery.enabled = true
          AND gallery.url = source.url
          AND gallery."parserConfig"->>'seed' = 'xmf-official-gallery'
          AND gallery."parserConfig"->>'festivalSourceUrl' =
            source."parserConfig"->>'festivalSourceUrl'
      )`;
    const profileImages = festivalSourceUrls.length
      ? await this.dataSource.query<
          {
            festivalSourceUrl: string;
            artistName: string;
            artistAlias: string | null;
            artistOfficialName: string | null;
            seed: string | null;
            reviewFestivalId: string | null;
            id: string;
            author: string | null;
            license: string | null;
            licenseUrl: string | null;
            creditSourceUrl: string | null;
            contentHash?: string | null;
          }[]
        >(
          `SELECT DISTINCT ON (source."parserConfig"->>'festivalSourceUrl', source."parserConfig"->>'artistName', COALESCE(review."festivalId", ''))
             source."parserConfig"->>'festivalSourceUrl' AS "festivalSourceUrl",
             source."parserConfig"->>'artistName' AS "artistName",
             source."parserConfig"->>'artistAlias' AS "artistAlias",
             source."parserConfig"->>'seed' AS seed,
             review."festivalId" AS "reviewFestivalId",
             review.author, review.license, review."licenseUrl",
             review."filePageUrl" AS "creditSourceUrl",
             CASE WHEN ${officialGallerySourceSql}
               THEN source."parserConfig"->>'artistOfficialName'
               ELSE NULL END AS "artistOfficialName", image.id,
             image."contentHash" AS "contentHash"
           FROM crawl_images image
           JOIN crawl_sources source ON source.id = image."sourceId"
           LEFT JOIN crawl_artist_image_reviews review ON
             review."sourceId" = source.id AND review."imageId" = image.id
             AND review.status = 'approved'
           WHERE source.kind = 'artist-image'
             AND source."parserConfig"->>'festivalSourceUrl' = ANY($1::text[])
             AND ${PUBLIC_CRAWL_IMAGE_SQL}
           ORDER BY source."parserConfig"->>'festivalSourceUrl',
             source."parserConfig"->>'artistName',
             COALESCE(review."festivalId", ''),
             CASE WHEN source."parserConfig"->>'seed' = 'official-gmf-lineup'
               THEN 0
               WHEN ${officialGallerySourceSql}
               THEN 1 ELSE 2 END, image."lastSeenAt" DESC`,
          [festivalSourceUrls],
        )
      : [];
    // 같은 사진 파일을 예매 주소(티켓 종류)마다 등록하면 행이 여러 개다. 내용이 같으면 한 사진으로 본다.
    // Commons 사진은 축제별 승인·출처 표기가 따로라 합치지 않는다.
    const sameContentId = new Map<string, string>();
    for (const image of profileImages) {
      if (image.seed === 'commons-approved-profile' || !image.contentHash)
        continue;
      const known = sameContentId.get(image.contentHash);
      if (!known || image.id < known)
        sameContentId.set(image.contentHash, image.id);
    }
    for (const image of profileImages)
      if (image.seed !== 'commons-approved-profile' && image.contentHash)
        image.id = sameContentId.get(image.contentHash) ?? image.id;
    // 사람이 공식 출처와 대조해 넣은 사진이 있으면 같은 축제의 다른 수집 사진(갤러리·예매처 등)보다 우선한다.
    // 그러지 않으면 후보가 여럿이라 대조한 사진까지 버려진다. Commons 승인 사진은 그대로 둔다.
    const curated = (seed: string | null) =>
      seed !== null && CURATED_ARTIST_PHOTO_SEEDS.has(seed);
    const superseded = new Set<(typeof profileImages)[number]>();
    for (const entry of entries) {
      const urls = new Set(entry.sourceUrls);
      const rows = profileImages.filter((image) =>
        urls.has(image.festivalSourceUrl),
      );
      const curatedNames = new Set(
        rows
          .filter((image) => curated(image.seed))
          .flatMap((image) => artistNameKeys(image.artistName)),
      );
      if (!curatedNames.size) continue;
      for (const image of rows)
        if (
          !curated(image.seed) &&
          image.seed !== 'commons-approved-profile' &&
          artistNameKeys(image.artistName).some((key) => curatedNames.has(key))
        )
          superseded.add(image);
    }
    if (superseded.size)
      profileImages.splice(
        0,
        profileImages.length,
        ...profileImages.filter((image) => !superseded.has(image)),
      );
    const profileImageIdsByArtist = new Map<string, Set<string>>();
    for (const image of profileImages) {
      const scope =
        image.seed === 'commons-approved-profile'
          ? image.reviewFestivalId
          : '*';
      if (!scope) continue;
      for (const name of [
        image.artistName,
        image.artistAlias,
        image.artistOfficialName,
      ]) {
        if (!name) continue;
        const key = `${scope}\u0000${image.festivalSourceUrl}\u0000${name}`;
        const ids = profileImageIdsByArtist.get(key) ?? new Set<string>();
        ids.add(image.id);
        profileImageIdsByArtist.set(key, ids);
      }
    }
    const profileImageByArtist = new Map<string, string>();
    for (const [key, ids] of profileImageIdsByArtist) {
      if (ids.size === 1) profileImageByArtist.set(key, [...ids][0]);
    }
    const profileImageByName = new Map<string, Set<string>>();
    const imageCreditById = new Map<
      string,
      NonNullable<DiscoverySummary['artists']>[number]['imageCredit']
    >();
    for (const image of profileImages) {
      const scope =
        image.seed === 'commons-approved-profile'
          ? image.reviewFestivalId
          : '*';
      if (!scope) continue;
      if (image.seed === SOHYANG_COMMONS_SEED)
        imageCreditById.set(image.id, SOHYANG_COMMONS_CREDIT);
      else if (
        image.seed === 'commons-approved-profile' &&
        image.author &&
        image.license &&
        image.licenseUrl &&
        image.creditSourceUrl
      )
        imageCreditById.set(image.id, {
          author: image.author,
          license: image.license,
          licenseUrl: image.licenseUrl,
          sourceUrl: image.creditSourceUrl,
          changes: 'WebP 변환',
        });
      for (const name of [
        image.artistName,
        image.artistAlias,
        image.artistOfficialName,
      ]) {
        if (!name) continue;
        for (const nameKey of artistNameKeys(name)) {
          const normalizedKey = `${scope}\u0000${image.festivalSourceUrl}\u0000${nameKey}`;
          const imageIds =
            profileImageByName.get(normalizedKey) ?? new Set<string>();
          imageIds.add(image.id);
          profileImageByName.set(normalizedKey, imageIds);
        }
      }
    }
    const englishProductIds = [
      ...new Set(
        entries.flatMap((entry) => {
          if (entry.posterUrl) return [];
          const id =
            /^https:\/\/ticket\.yes24\.com\/English\/Perf\/(\d+)$/.exec(
              entry.sourceUrl,
            )?.[1];
          return id ? [id] : [];
        }),
      ),
    ];
    const englishPosterByProduct = new Map<string, string>();
    if (englishProductIds.length) {
      const pattern = `-(${englishProductIds.join('|')})[.](?:jpg|jpeg|png|webp)$`;
      const posters = await this.dataSource.query<
        { originUrl: string; id: string }[]
      >(
        `SELECT image."originUrl", image.id
         FROM crawl_images image
         JOIN crawl_sources source ON source.id = image."sourceId"
         WHERE source.url = 'https://ticket.yes24.com/English/Genre/Concert'
           AND image."originUrl" ~ $1
           AND ${PUBLIC_CRAWL_IMAGE_SQL}
         ORDER BY image."lastSeenAt" DESC`,
        [pattern],
      );
      for (const poster of posters) {
        const id = /-(\d+)\.(?:jpg|jpeg|png|webp)$/i.exec(
          poster.originUrl,
        )?.[1];
        if (id && !englishPosterByProduct.has(id))
          englishPosterByProduct.set(id, poster.id);
      }
    }
    for (const entry of entries) {
      if (
        includeTimetableArtists &&
        entry.sourceUrl === 'https://mintpaper.co.kr/festivals/172' &&
        !entry.artists?.length
      ) {
        const names = new Set(
          (entry.artists ?? []).flatMap((artist) =>
            artistNameKeys(artist.name),
          ),
        );
        for (const image of profileImages) {
          if (
            image.seed !== 'official-gmf-lineup' ||
            image.festivalSourceUrl !== entry.sourceUrl
          )
            continue;
          const keys = artistNameKeys(image.artistName);
          if (keys.some((key) => names.has(key))) continue;
          entry.artists = [
            ...(entry.artists ?? []),
            { name: image.artistName },
          ];
          keys.forEach((key) => names.add(key));
        }
      }
      const englishProductId =
        /^https:\/\/ticket\.yes24\.com\/English\/Perf\/(\d+)$/.exec(
          entry.sourceUrl,
        )?.[1];
      const posterId =
        (entry.posterUrl && imageByUrl.get(entry.posterUrl)) ||
        (entry.posterUrl && domesticPosterByProduct.get(entry.sourceUrl)) ||
        (englishProductId && englishPosterByProduct.get(englishProductId));
      if (posterId)
        entry.thumbUrl = `/api/v1/festivals/images/${posterId}.webp`;
      entry.artists = entry.artists?.map((artist) => {
        const profileIds = (sourceUrl: string, nameKey: string) => [
          ...(profileImageByName.get(
            `${entry.id}\u0000${sourceUrl}\u0000${nameKey}`,
          ) ?? []),
          ...(profileImageByName.get(`*\u0000${sourceUrl}\u0000${nameKey}`) ??
            []),
        ];
        const primaryProfileIds = new Set(
          artistNameKeys(artist.name).flatMap((nameKey) =>
            profileIds(entry.sourceUrl, nameKey),
          ),
        );
        const matchingProfileIds = new Set(
          entry.sourceUrls.flatMap((sourceUrl) =>
            artistNameKeys(artist.name).flatMap((nameKey) =>
              profileIds(sourceUrl, nameKey),
            ),
          ),
        );
        // 이 축제에 승인된 Commons 사진이 하나로 정해지면 기존 사진보다 우선한다.
        const reviewedProfileIds = new Set(
          artistNameKeys(artist.name).flatMap((nameKey) => [
            ...(profileImageByName.get(
              `${entry.id}\u0000${entry.sourceUrl}\u0000${nameKey}`,
            ) ?? []),
          ]),
        );
        const imageId =
          (reviewedProfileIds.size === 1 ? [...reviewedProfileIds][0] : null) ??
          (primaryProfileIds.size === 1 ? [...primaryProfileIds][0] : null) ??
          (artist.sourceUrl && imageByUrl.get(artist.sourceUrl)) ??
          (primaryProfileIds.size === 0 && matchingProfileIds.size === 1
            ? [...matchingProfileIds][0]
            : null);
        return {
          ...artist,
          imageUrl: imageId ? `/api/v1/festivals/images/${imageId}.webp` : null,
          ...(imageId && imageCreditById.has(imageId)
            ? { imageCredit: imageCreditById.get(imageId) }
            : {}),
        };
      });
    }
    return profileImageByArtist;
  }

  private async reviewedLineup(
    sourceUrls: string[],
  ): Promise<{ name: string; date?: string }[]> {
    const products = sourceUrls.filter((url) =>
      /^https:\/\/world\.nol\.com\/en\/ticket\/products\/\d+$/.test(url),
    );
    if (!products.length) return [];
    const rows = await this.dataSource.query<
      { artists: { name: string; date?: string }[] }[]
    >(
      `SELECT revision.artists FROM crawl_lineup_revisions revision
       JOIN crawl_sources lineup_source ON lineup_source.id = revision."sourceId"
       WHERE revision.status = 'approved' AND revision."productUrl" = ANY($1::text[])
         AND lineup_source.url = revision."productUrl"
         AND lineup_source.kind = 'discovery' AND lineup_source.parser = 'ticket-list'
         AND lineup_source.enabled = TRUE
         AND EXISTS (
           SELECT 1 FROM crawl_runs run
           WHERE run."sourceId" = revision."sourceId"
             AND run.id = (
               SELECT newest.id FROM crawl_runs newest
               WHERE newest."sourceId" = revision."sourceId"
               ORDER BY newest."startedAt" DESC LIMIT 1
             )
             AND run.result <> 'failed' AND run."finishedAt" IS NOT NULL
             AND EXISTS (
               SELECT 1 FROM jsonb_array_elements(COALESCE(run."lineupEvidence", '[]'::jsonb)) evidence
               WHERE evidence->>'sourceUrl' = revision."productUrl"
                 AND evidence->>'imageUrl' = revision."imageUrl"
                 AND evidence->>'imageHash' = revision."imageHash"
                 AND evidence->>'parserVersion' = revision."parserVersion"
                 AND evidence->>'status' = 'ok'
                 AND evidence->'rawLines' = revision."rawLines"
             )
         )
       ORDER BY revision."reviewedAt" DESC, revision.id DESC`,
      [products],
    );
    const names = new Set<string>();
    return rows
      .flatMap((row) => row.artists ?? [])
      .filter((artist) => {
        const keys = artistNameKeys(artist.name);
        if (keys.some((key) => names.has(key))) return false;
        keys.forEach((key) => names.add(key));
        return true;
      });
  }

  async detail(id: string): Promise<Document> {
    id = canonicalFestivalId(id);
    if (!/^fst_[0-9a-z]+$/.test(id) || isHiddenFestival(id))
      throw new NotFoundException({
        code: 'FESTIVAL_NOT_FOUND',
        message: '축제를 찾을 수 없습니다.',
      });
    const published = await this.festivals.findOne({ where: { id } });
    if (published?.published && published.publishedVersion > 0) {
      return this.published(id);
    }
    return this.discoveryDetail(id);
  }

  /** Internal reconciliation view, including festivals that already have a pack. */
  /** 별칭으로 묶지 않은 같은 행사 후보(관리자 검토용). */
  async duplicateFestivalCandidates(): Promise<DuplicateCandidate[]> {
    return duplicateCandidates(await this.discoveryCatalog(true));
  }

  async crawlCandidates(): Promise<DiscoverySummary[]> {
    return (await this.discoveryCatalog(true)).filter(
      (entry) => canonicalFestivalId(entry.id) === entry.id,
    );
  }

  async crawlDetail(id: string) {
    return this.discoveryDetail(id, true);
  }

  private async discoveryDetail(id: string, includePublished = false) {
    const entry = (await this.discoveryCatalog(includePublished)).find(
      (item) => item.id === id,
    );
    if (!entry)
      throw new NotFoundException({
        code: 'FESTIVAL_NOT_FOUND',
        message: '축제를 찾을 수 없습니다.',
      });
    const reviewed = await this.reviewedLineup(entry.sourceUrls);
    const knownArtists = new Set(
      (entry.artists ?? []).flatMap((artist) => artistNameKeys(artist.name)),
    );
    for (const artist of reviewed) {
      const keys = artistNameKeys(artist.name);
      if (keys.some((key) => knownArtists.has(key))) continue;
      entry.artists = [...(entry.artists ?? []), { name: artist.name }];
      keys.forEach((key) => knownArtists.add(key));
    }
    const profileImages = await this.attachStoredImages([entry], true);
    const imageCreditByUrl = new Map<
      string,
      NonNullable<DiscoverySummary['artists']>[number]['imageCredit']
    >();
    for (const artist of entry.artists ?? []) {
      if (artist.imageUrl && artist.imageCredit)
        imageCreditByUrl.set(artist.imageUrl, artist.imageCredit);
    }
    const imageCredit = (imageUrl: string | null) =>
      imageUrl ? imageCreditByUrl.get(imageUrl) : undefined;
    const revisions = await this.dataSource.query<
      {
        id: string;
        sourceUrl: string;
        sourceImageId: string | null;
        verifiedAt: Date;
        sets: CrawlTimetableSet[];
      }[]
    >(
      `SELECT DISTINCT ON (revision."sourceId")
         revision.id, revision."sourceUrl", revision."verifiedAt", revision."sets",
         CASE WHEN image.id IS NOT NULL AND ${PUBLIC_CRAWL_IMAGE_SQL}
           THEN image.id ELSE NULL END AS "sourceImageId"
       FROM crawl_timetable_revisions revision
       LEFT JOIN crawl_sources timetable_source
         ON timetable_source.id = revision."sourceId"
       LEFT JOIN crawl_images image ON image.id = revision."imageId"
       LEFT JOIN crawl_sources source ON source.id = image."sourceId"
       WHERE revision.status = 'verified'
         AND (
           revision."festivalSourceUrl" = ANY($1::text[])
           OR (
             timetable_source.kind = 'timetable'
             AND timetable_source.enabled = true
             AND timetable_source."parserConfig"->>'festivalSourceUrl' =
               revision."festivalSourceUrl"
             AND EXISTS (
               SELECT 1 FROM crawl_sources official_source
               WHERE official_source.kind = 'discovery'
                 AND official_source.enabled = true
                 AND official_source.url = revision."festivalSourceUrl"
                 AND official_source."parserConfig"->>'festivalSourceUrl' =
                   ANY($1::text[])
             )
           )
         )
       ORDER BY revision."sourceId", revision."verifiedAt" DESC,
         revision."createdAt" DESC, revision.id DESC`,
      [entry.sourceUrls],
    );
    const artistImages = new Map<string, Set<string>>();
    const primaryArtistImages = new Map<string, Set<string>>();
    const reviewedArtistImages = new Map<string, Set<string>>();
    const addArtistImage = (
      imagesByName: Map<string, Set<string>>,
      name: string,
      imageUrl: string,
    ) => {
      for (const key of artistNameKeys(name)) {
        const images = imagesByName.get(key) ?? new Set<string>();
        images.add(imageUrl);
        imagesByName.set(key, images);
      }
    };
    for (const artist of entry.artists ?? []) {
      if (artist.imageUrl)
        addArtistImage(primaryArtistImages, artist.name, artist.imageUrl);
    }
    const photoNames = new Set<string>();
    const commonsImageUrls = new Set<string>();
    for (const [key, imageId] of profileImages) {
      const [scope, festivalSourceUrl, artistName] = key.split('\u0000');
      if (
        (scope !== '*' && scope !== entry.id) ||
        !entry.sourceUrls.includes(festivalSourceUrl)
      )
        continue;
      const imageUrl = `/api/v1/festivals/images/${imageId}.webp`;
      photoNames.add(artistName);
      if (scope !== '*') commonsImageUrls.add(imageUrl);
      addArtistImage(artistImages, artistName, imageUrl);
      if (festivalSourceUrl === entry.sourceUrl)
        addArtistImage(primaryArtistImages, artistName, imageUrl);
      if (festivalSourceUrl === entry.sourceUrl && scope === entry.id)
        addArtistImage(reviewedArtistImages, artistName, imageUrl);
    }
    // 이 축제에 승인된 Commons 사진이 하나로 정해지면 기존 사진보다 우선한다.
    const artistImage = (name: string) =>
      artistImageForName(name, reviewedArtistImages) ??
      artistImageForName(name, primaryArtistImages) ??
      artistImageForName(name, artistImages);
    const timetable = (revisions ?? []).flatMap((revision) =>
      revision.sets.map((set, index) => ({
        id: `${revision.id}-${index}`,
        artist: set.artist,
        date: set.date,
        stageName: set.stageName,
        startsAt: set.startsAt,
        endsAt: set.endsAt,
        imageUrl: artistImage(set.artist),
        ...(imageCredit(artistImage(set.artist))
          ? { imageCredit: imageCredit(artistImage(set.artist)) }
          : {}),
        sourceUrl: revision.sourceUrl,
        sourceImageUrl: revision.sourceImageId
          ? `/api/v1/festivals/images/${revision.sourceImageId}.webp`
          : null,
        verifiedAt: revision.verifiedAt,
      })),
    );
    timetable.sort(
      (a, b) =>
        Date.parse(a.startsAt) - Date.parse(b.startsAt) ||
        a.date.localeCompare(b.date) ||
        normalizeArtistName(a.stageName).localeCompare(
          normalizeArtistName(b.stageName),
        ) ||
        artistNameKeys(a.artist)[0].localeCompare(
          artistNameKeys(b.artist)[0],
        ) ||
        new Date(b.verifiedAt).getTime() - new Date(a.verifiedAt).getTime() ||
        a.id.localeCompare(b.id),
    );
    const seenSets = new Set<string>();
    const uniqueTimetable = timetable.filter((set) => {
      const key = JSON.stringify([
        set.date,
        normalizeArtistName(set.stageName),
        Number.isNaN(Date.parse(set.startsAt))
          ? set.startsAt
          : Date.parse(set.startsAt),
        artistNameKeys(set.artist)[0],
      ]);
      if (seenSets.has(key)) return false;
      seenSets.add(key);
      return true;
    });
    const artists = new Map(
      (entry.artists ?? []).map((artist) => [
        artist.name,
        {
          imageUrl: artistImage(artist.name),
          ...(imageCredit(artistImage(artist.name))
            ? { imageCredit: imageCredit(artistImage(artist.name)) }
            : {}),
          ...(artist.profileUrl ? { profileUrl: artist.profileUrl } : {}),
          ...(artist.dates ? { dates: artist.dates } : {}),
        },
      ]),
    );
    for (const set of uniqueTimetable) {
      if (!artists.has(set.artist))
        artists.set(set.artist, {
          imageUrl: set.imageUrl,
          ...(imageCredit(set.imageUrl)
            ? { imageCredit: imageCredit(set.imageUrl) }
            : {}),
        });
    }
    return {
      id: entry.id,
      name: entry.name,
      venue: entry.venue,
      firstDate: entry.firstDate,
      lastDate: entry.lastDate,
      status: entry.status,
      packVersion: entry.packVersion,
      flagsEnabled: entry.flagsEnabled,
      thumbUrl: entry.thumbUrl,
      ticketLinks: entry.ticketLinks,
      sourceUrl: entry.sourceUrl,
      location: entry.location ?? null,
      officialInstagramUrl:
        entry.officialInstagramUrl ??
        officialAccounts(entry.id)?.instagram ??
        null,
      artists: [...artists].map(([name, details]) => ({ name, ...details })),
      timetable: uniqueTimetable,
      // 자동 발행 전용: 출연진·검증 시간표에 없고 발행본 공연에만 남은 아티스트도 사진을 받게 한다.
      // 출처 표기가 필요한 Commons 사진은 표기 정보가 있을 때만 싣는다.
      ...(includePublished
        ? {
            artistPhotos: [...photoNames].flatMap((name) => {
              const imageUrl = artistImage(name);
              if (!imageUrl) return [];
              const credit = imageCredit(imageUrl);
              if (commonsImageUrls.has(imageUrl) && !credit) return [];
              return [
                { name, imageUrl, ...(credit ? { imageCredit: credit } : {}) },
              ];
            }),
          }
        : {}),
    };
  }

  async list(
    after: string | undefined,
    limitValue: string | undefined,
    now = new Date(),
  ) {
    if (after !== undefined && typeof after !== 'string')
      throw new BadRequestException({
        code: 'VALIDATION',
        message: 'after는 단일 날짜 또는 커서여야 합니다.',
      });
    if (limitValue !== undefined && typeof limitValue !== 'string')
      throw new BadRequestException({
        code: 'VALIDATION',
        message: 'limit은 단일 정수여야 합니다.',
      });
    const cursor = after?.match(
      /^(\d{4}-\d{2}-\d{2})~v2~(\d{4}-\d{2}-\d{2})~([012])~(\d{4}-\d{2}-\d{2})~(fst_[0-9a-z]+)$/,
    );
    const legacyCursor = after?.match(
      /^(\d{4}-\d{2}-\d{2})~(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2}))~(fst_[0-9a-z]+)$/,
    );
    if (
      after?.includes('~') &&
      !cursor &&
      (!legacyCursor || Number.isNaN(Date.parse(legacyCursor[2])))
    )
      throw new BadRequestException({
        code: 'VALIDATION',
        message: '지원하지 않는 after 커서입니다.',
      });
    if (
      cursor &&
      ![cursor[2], cursor[4]].every(
        (date) =>
          !Number.isNaN(Date.parse(`${date}T00:00:00Z`)) &&
          new Date(`${date}T00:00:00Z`).toISOString().slice(0, 10) === date,
      )
    )
      throw new BadRequestException({
        code: 'VALIDATION',
        message: 'after 커서의 날짜가 올바르지 않습니다.',
      });
    const afterDate = cursor?.[1] ?? legacyCursor?.[1] ?? after;
    if (afterDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(afterDate))
      throw new BadRequestException({
        code: 'VALIDATION',
        message: 'after는 YYYY-MM-DD여야 합니다.',
      });
    if (
      afterDate &&
      (Number.isNaN(Date.parse(`${afterDate}T00:00:00Z`)) ||
        new Date(`${afterDate}T00:00:00Z`).toISOString().slice(0, 10) !==
          afterDate)
    )
      throw new BadRequestException({
        code: 'VALIDATION',
        message: '유효하지 않은 after 날짜입니다.',
      });
    const limit = limitValue === undefined ? 20 : Number(limitValue);
    if (
      !/^(?:[1-9]|[1-4]\d|50)$/.test(limitValue ?? '20') ||
      !Number.isInteger(limit)
    )
      throw new BadRequestException({
        code: 'VALIDATION',
        message: 'limit은 1..50이어야 합니다.',
      });

    const today = dateInSeoul(now);
    const sortToday = cursor?.[2] ?? today;
    const floor =
      afterDate ??
      new Date(Date.parse(`${today}T00:00:00Z`) - 30 * 86_400_000)
        .toISOString()
        .slice(0, 10);
    const firstDate = `COALESCE(festival.published->'days'->0->>'date', festival.published->'eventPeriod'->>'firstDate')`;
    const lastDate = `COALESCE(festival.published->'days'->-1->>'date', festival.published->'eventPeriod'->>'lastDate')`;
    const bucket = `CASE WHEN ${firstDate} <= '${sortToday}' AND ${lastDate} >= '${sortToday}' THEN 0 WHEN ${firstDate} > '${sortToday}' THEN 1 ELSE 2 END`;
    const sortDate = `CASE WHEN ${bucket} = 2 THEN ${lastDate} ELSE ${firstDate} END`;
    const query = this.festivals
      .createQueryBuilder('festival')
      .where('festival.published IS NOT NULL')
      .andWhere('festival.publishedVersion > 0')
      .andWhere(`${lastDate} >= :floor`, { floor })
      // 별칭·숨김 축제는 SQL에서 빼야 limit이 보이는 행 기준으로 걸리고, 다음 커서가 사라지지 않는다.
      .andWhere('festival.id NOT IN (:...excludedIds)', {
        excludedIds: [...Object.keys(FESTIVAL_ALIASES), ...HIDDEN_FESTIVAL_IDS],
      });
    if (cursor) {
      const cursorBucket = Number(cursor[3]);
      query.andWhere(
        `(${bucket} > :cursorBucket OR (${bucket} = :cursorBucket AND (${sortDate} ${cursorBucket === 2 ? '<' : '>'} :cursorDate OR (${sortDate} = :cursorDate AND festival.id > :cursorId))))`,
        { cursorBucket, cursorDate: cursor[4], cursorId: cursor[5] },
      );
    }
    const rows = await query
      .orderBy(bucket, 'ASC')
      .addOrderBy(
        `CASE WHEN ${bucket} = 2 THEN NULL ELSE ${firstDate} END`,
        'ASC',
      )
      .addOrderBy(
        `CASE WHEN ${bucket} = 2 THEN ${lastDate} ELSE NULL END`,
        'DESC',
      )
      .addOrderBy('festival.id', 'ASC')
      .take(limit + 1)
      .getMany();
    const summaries = rows.flatMap((row) => {
      const pack = row.published;
      if (!pack || row.publishedVersion < 1) return [];
      const days = requiredArray(pack.days);
      const period = object(pack.eventPeriod) ? pack.eventPeriod : {};
      const firstDate = days[0]?.date ?? period.firstDate;
      const startsAt = days[0]?.startsAt;
      const lastDate = days[days.length - 1]?.date ?? period.lastDate;
      if (
        typeof firstDate !== 'string' ||
        typeof lastDate !== 'string' ||
        lastDate < floor
      )
        return [];
      return [
        {
          id: row.id,
          name: pack.name,
          venue: pack.venue,
          firstDate,
          ...(typeof startsAt === 'string' ? { startsAt } : {}),
          lastDate,
          packVersion: row.publishedVersion,
          flagsEnabled: pack.flagsEnabled,
          thumbUrl:
            publicImageUrl(pack.thumbUrl) ??
            (pack.flagsEnabled ? requiredArray(pack.flags) : [])
              .filter(
                (flag) =>
                  object(flag) &&
                  (flag.visibility === undefined ||
                    flag.visibility === 'public') &&
                  flag.hidden !== true,
              )
              .map((flag) => publicImageUrl(flag.thumbUrl))
              .find((url) => url !== null) ??
            null,
          ticketLinks: projectedArray(pack.ticketLinks, ['label', 'url']),
          artistNames: artistNames(projectPack(pack).artists),
          eventStatus: eventStatus(pack.eventStatus),
          status:
            today < firstDate
              ? 'upcoming'
              : today > lastDate
                ? 'ended'
                : 'live',
        },
      ];
    });
    for (const summary of summaries)
      if (invalidStoredImagePath(summary.thumbUrl)) summary.thumbUrl = null;
    const summaryImageIds = [
      ...new Set(
        summaries
          .map((summary) => storedImageId(summary.thumbUrl))
          .filter((imageId): imageId is string => imageId !== null),
      ),
    ];
    if (summaryImageIds.length) {
      const visible = await this.dataSource.query<
        {
          id: string;
          seed: string | null;
          reviewFestivalId: string | null;
          festivalSourceUrl: string | null;
          artistName: string | null;
        }[]
      >(
        `SELECT image.id, source."parserConfig"->>'seed' AS seed,
           review."festivalId" AS "reviewFestivalId",
           review."festivalSourceUrl" AS "festivalSourceUrl",
           review."artistName" AS "artistName"
         FROM crawl_images image
         JOIN crawl_sources source ON source.id = image."sourceId"
         LEFT JOIN crawl_artist_image_reviews review ON
           review."sourceId" = source.id AND review."imageId" = image.id
           AND review.status = 'approved'
         WHERE image.id = ANY($1::uuid[])
           AND ${PUBLIC_CRAWL_IMAGE_SQL}`,
        [summaryImageIds],
      );
      const visibleById = new Map(visible.map((image) => [image.id, image]));
      const publishedById = new Map(rows.map((row) => [row.id, row.published]));
      for (const summary of summaries) {
        const imageId = storedImageId(summary.thumbUrl);
        if (!imageId) continue;
        const image = visibleById.get(imageId);
        if (!image) {
          summary.thumbUrl = null;
          continue;
        }
        if (image.seed !== 'commons-approved-profile') continue;
        const published = publishedById.get(summary.id);
        const pack = published ? projectPack(published) : null;
        const sourceUrl = pack && object(pack.source) ? pack.source.url : null;
        const name = image.artistName
          ? normalizeArtistName(image.artistName)
          : null;
        if (
          image.reviewFestivalId !== summary.id ||
          image.festivalSourceUrl !== sourceUrl ||
          !name ||
          requiredArray(pack?.artists).filter(
            (artist) =>
              typeof artist.name === 'string' &&
              normalizeArtistName(artist.name) === name,
          ).length !== 1
        )
          summary.thumbUrl = null;
      }
    }
    const discovered = (await this.discoveryCatalog()).filter((entry) => {
      if (canonicalFestivalId(entry.id) !== entry.id) return false;
      if (isHiddenFestival(entry.id)) return false;
      if (entry.lastDate < floor) return false;
      if (!cursor) return true;
      return (
        compareListSortKeys(listSortKey(entry, sortToday), {
          bucket: Number(cursor[3]) as 0 | 1 | 2,
          date: cursor[4],
          id: cursor[5],
        }) > 0
      );
    });
    await this.attachStoredImages(discovered);
    const ordered = [
      ...summaries.filter(
        (summary) =>
          !(summary.id in FESTIVAL_ALIASES) && !isHiddenFestival(summary.id),
      ),
      ...discovered,
    ].sort((a, b) =>
      compareListSortKeys(listSortKey(a, sortToday), listSortKey(b, sortToday)),
    );
    const page = ordered.slice(0, limit);
    const pageIds = page.map((summary) => summary.id);
    const publishedRows = rows
      .filter((row) => pageIds.includes(row.id) && row.published)
      .map((row) => ({ id: row.id, published: row.published as Document }));
    const publishedIds = new Set(publishedRows.map((row) => row.id));
    const artistsById = await projectSearchArtists(
      this.dataSource,
      pageIds,
      publishedRows,
      discovered.filter(
        (entry) => pageIds.includes(entry.id) && !publishedIds.has(entry.id),
      ),
    );
    const items = page.map((summary) => ({
      id: summary.id,
      name: summary.name,
      venue: summary.venue,
      firstDate: summary.firstDate,
      lastDate: summary.lastDate,
      packVersion: summary.packVersion,
      flagsEnabled: summary.flagsEnabled,
      thumbUrl: summary.thumbUrl,
      ticketLinks: summary.ticketLinks,
      artistNames: (artistsById.get(summary.id) ?? [])
        .map((artist) => artist.name)
        .slice(0, 50),
      status: summary.status,
      eventStatus: 'eventStatus' in summary ? summary.eventStatus : 'scheduled',
      artists: artistsById.get(summary.id) ?? [],
      ...('sourceUrl' in summary ? { sourceUrl: summary.sourceUrl } : {}),
      ...('officialInstagramUrl' in summary
        ? { officialInstagramUrl: summary.officialInstagramUrl }
        : {}),
    }));
    const lastKey = page.length
      ? listSortKey(page[page.length - 1], sortToday)
      : null;
    const nextCursor =
      (ordered.length > limit || rows.length > limit) && lastKey
        ? `${floor}~v2~${sortToday}~${lastKey.bucket}~${lastKey.date}~${lastKey.id}`
        : null;
    return { items, nextCursor };
  }

  /**
   * 앱이 가진 팩 버전과 현재 발행 팩의 차이를 요약한다.
   * 이전 버전 기록이 없으면 비교 값은 null이다.
   */
  async packChanges(
    id: string,
    fromVersion: number,
  ): Promise<{ changes: PackChanges; packEtag: string }> {
    const { document: current, etag: packEtag } =
      await this.publishedWithEtag(id);
    const toVersion = current.packVersion as number;
    const base = {
      fromVersion,
      toVersion,
      sizeBytes: Buffer.byteLength(JSON.stringify(current)),
    };
    const unchanged = {
      lastShuttleAt: null,
      lastTrainAt: null,
      lastDepartures: null,
    };
    if (fromVersion >= toVersion)
      return {
        packEtag,
        changes: { ...base, changedSets: 0, ...unchanged },
      };
    const rows = await this.dataSource.query<{ pack: Document }[]>(
      `SELECT "pack" FROM "admin_festival_versions"
       WHERE "festivalId" = $1 AND "packVersion" = $2`,
      [id, fromVersion],
    );
    if (!rows[0]?.pack)
      return {
        packEtag,
        changes: { ...base, changedSets: null, ...unchanged },
      };
    const previous = projectPack(rows[0].pack);
    return {
      packEtag,
      changes: {
        ...base,
        changedSets: changedSetCount(previous, current),
        lastShuttleAt: changedDirection(previous, current, 'lastShuttleAt'),
        lastTrainAt: changedDirection(previous, current, 'lastTrainAt'),
        lastDepartures: changedDepartures(previous, current),
      },
    };
  }

  async version(id: string) {
    const { document: pack, etag } = await this.publishedWithEtag(id);
    return {
      packVersion: pack.packVersion as number,
      packUpdatedAt: pack.packUpdatedAt as string,
      etag,
      mapVersion: zoneMapVersion(pack),
    };
  }

  /**
   * 축제 공식 인스타그램 최근 게시물. 5분 수집 작업이 저장한 게시물만 읽고 Meta를 직접 부르지 않는다.
   * 계정이 없거나 아직 한 번도 받지 못했으면 available=false다.
   */
  async officialNews(id: string): Promise<OfficialNewsView> {
    id = canonicalFestivalId(id);
    // 발행 축제가 아니면 published()가 404를 던진다.
    await this.published(id);
    // 공개 팩 투영(projectPack)은 officialInstagramUrl을 내보내지 않으므로 발행 문서에서 직접 읽는다.
    const source = (
      await this.dataSource.query<{ instagramUrl: string | null }[]>(
        `SELECT "published"->>'officialInstagramUrl' AS "instagramUrl"
         FROM "admin_festivals"
         WHERE "id" = $1 AND "published" IS NOT NULL AND "publishedVersion" > 0`,
        [id],
      )
    )[0];
    const username = instagramUsername(source?.instagramUrl);
    if (!username)
      return {
        festivalId: id,
        available: false,
        account: null,
        fetchedAt: null,
        posts: [],
      };
    const feed = (
      await this.dataSource.query<
        {
          username: string;
          seededAt: Date | null;
          lastFetchedAt: Date | null;
        }[]
      >(
        `SELECT "username", "seededAt", "lastFetchedAt"
         FROM "official_instagram_feeds" WHERE "festivalId" = $1`,
        [id],
      )
    )[0];
    const available = Boolean(
      feed?.seededAt && feed.username.toLowerCase() === username.toLowerCase(),
    );
    const rows = available
      ? await this.dataSource.query<
          {
            mediaId: string;
            caption: string | null;
            mediaType: string;
            imageUrl: string | null;
            permalink: string;
            postedAt: Date;
          }[]
        >(
          `SELECT "mediaId", "caption", "mediaType", "imageUrl", "permalink", "postedAt"
           FROM "official_instagram_posts" WHERE "festivalId" = $1
           ORDER BY "postedAt" DESC, "mediaId" DESC LIMIT ${OFFICIAL_NEWS_LIMIT}`,
          [id],
        )
      : [];
    return {
      festivalId: id,
      available,
      account: { username, url: `https://www.instagram.com/${username}/` },
      fetchedAt:
        available && feed?.lastFetchedAt
          ? new Date(feed.lastFetchedAt).toISOString()
          : null,
      posts: rows.map((row) => ({
        id: row.mediaId,
        caption: row.caption,
        mediaType: row.mediaType,
        imageUrl: row.imageUrl,
        permalink: row.permalink,
        postedAt: new Date(row.postedAt).toISOString(),
      })),
    };
  }

  async flags(id: string, tags: string[] | undefined) {
    id = canonicalFestivalId(id);
    const pack = await this.published(id);
    const valid = new Set(['slam', 'sing', 'train', 'calm', 'newbie']);
    if (tags?.some((tag) => !valid.has(tag)))
      throw new BadRequestException({
        code: 'VALIDATION',
        message: '지원하지 않는 tag입니다.',
      });
    if (pack.flagsEnabled === false)
      return { items: [], packVersion: pack.packVersion as number };
    const records = await this.flagRecords.find({ where: { festivalId: id } });
    const profiles = new Map(
      requiredArray(pack.flags).map((flag) => [flag.id, flag]),
    );
    for (const flag of records) {
      if (flag.visibility !== 'public' || flag.hidden || flag.ownerPaused) {
        profiles.delete(flag.id);
        continue;
      }
      profiles.set(flag.id, {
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
      });
    }
    const items = [...profiles.values()].filter(
      (flag) =>
        !tags?.length ||
        (Array.isArray(flag.tags) &&
          (flag.tags as unknown[]).some(
            (tag) => typeof tag === 'string' && tags.includes(tag),
          )),
    );
    return { items, packVersion: pack.packVersion as number };
  }

  etag(body: unknown): string {
    return `"${createHash('sha256').update(JSON.stringify(body)).digest('hex')}"`;
  }
}
