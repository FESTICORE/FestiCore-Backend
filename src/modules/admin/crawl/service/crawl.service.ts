import {
  extractPrugioPortraits,
  PRUGIO_PORTRAIT_PAGE_URL,
  PRUGIO_PORTRAIT_SEED,
  prugioPortraitConfig,
  prugioPortraitPosterUrl,
} from './prugio-portraits';
import { createHash, randomUUID } from 'node:crypto';
import { AutoPublishVerifiedService } from '../../festival/auto-publish-verified.service';
import { isDeepStrictEqual } from 'node:util';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import { DataSource, In, LessThan, Repository } from 'typeorm';
import {
  AdminFestival,
  FestivalDocument,
} from '../../festival/festival.entity';
import { PublicFestivalService } from '../../../public/public-festival.service';
import { AdminAuditService } from '../../audit/admin-audit.service';
import { ImageStorageService } from '../../../storage/image-storage.service';
import {
  CreateCrawlSourceDto,
  UpdateCrawlSourceDto,
} from '../dto/crawl-source.dto';
import { CrawlRun } from '../entity/crawl-run.entity';
import { CrawlImage } from '../entity/crawl-image.entity';
import { CrawlArtistImageReview } from '../entity/crawl-artist-image-review.entity';
import { CrawlSnapshot } from '../entity/crawl-snapshot.entity';
import { CrawlSource } from '../entity/crawl-source.entity';
import { Proposal, ProposalItem } from '../entity/proposal.entity';
import {
  checkedUrl,
  robotsAllows,
  safeGet,
  safeGetBytes,
  safeGetImage,
} from './crawl-fetch';
import {
  artistProfileImageUrl,
  crawlImageQuality,
  discoverImageUrls,
  prepareCrawlImage,
  selectRunImages,
} from './crawl-image';
import {
  NOL_WORLD_SITEMAP,
  nolWorldSitemapProductIds,
  officialLineup,
  parseCrawl,
  plainText,
  ticketCandidates,
  xmfNoticeArtistAliases,
} from './crawl-parser';
import { CrawlAlertService } from './crawl-alert.service';
import { CrawlTimetableRevisionService } from './crawl-timetable-revision.service';
import { extractTimetableImageCandidates } from './timetable-image-ocr';
import { crawlArtistGallery } from './artist-gallery';
import { timetableSourceConfig } from './timetable-source-config';
import {
  collectNolWorldLineupEvidence,
  officialOcrLineupImageCandidates,
  MAX_NOL_LINEUP_IMAGE_BYTES,
} from './nol-world-lineup-evidence';
import { normalizeArtistName } from '../../../../common/artist-name';
import {
  venueLabelMatches,
  venuePoint,
} from '../../../../common/festival-location';
import {
  parsePrugioLineup,
  PRUGIO_LINEUP_SEED,
  PRUGIO_LINEUP_URL,
} from './prugio-lineup';
import {
  parseWonderlivetBundleLineup,
  wonderlivetBundleUrl,
  WONDERLIVET_FESTIVAL_URL,
  WONDERLIVET_LINEUP_URL,
} from './wonderlivet-lineup';
import {
  WONDERLIVET_DETAIL_SEED,
  WONDERLIVET_LINK_PAGE,
  WONDERLIVET_TICKET_SEED,
} from './wonderlivet-ticket-link';
import {
  GMF_FESTIVAL_URL,
  GMF_LINEUP_URL,
  GMF_NOTICE_URL,
  parseGmfLineup,
} from './gmf-lineup';
import {
  CDF_PROFILE_SEED,
  cdfProfileFor,
  cdfProfileImageUrl,
} from './cdf-profile';
import {
  DRDR_PROFILE_SEED,
  drdrProfileFor,
  drdrProfileImageUrl,
} from './drdr-profile';
import {
  WONDERLIVET_PROFILE_SEED,
  wonderlivetProfileFor,
  wonderlivetProfileImageUrl,
} from './wonderlivet-profile';
import {
  FESTIVAL_PROFILE_SEED,
  festivalProfileFor,
  festivalProfileImageUrl,
} from './festival-profile';
import {
  ADDITIONAL_FESTIVAL_PROFILE_SEED,
  additionalFestivalProfileFor,
  additionalFestivalProfileImageUrl,
} from './additional-festival-profile';
import {
  CDF_LOW_HIGH_LOW_PROFILE_SEED,
  cdfLowHighLowProfileFor,
  cdfLowHighLowProfileImageUrl,
} from './cdf-low-high-low-profile';
import {
  PRUGIO_PROFILE_SEED,
  prugioProfileFor,
  prugioProfileImageUrl,
} from './prugio-profile';
import {
  SOHYANG_COMMONS_ARTIST,
  SOHYANG_COMMONS_SEED,
  sohyangCommonsImageUrl,
  sohyangCommonsSourceFor,
} from './sohyang-commons-profile';
import {
  COMMONS_DISCOVERY_SEED,
  COMMONS_DISCOVERY_URL,
  COMMONS_PINNED_DISCOVERY_SEED,
  MAX_COMMONS_TARGETS,
  commonsFileUrl,
  commonsSearchUrl,
  dailyCommonsTargets,
  parseCommonsFile,
  parseCommonsSearch,
  type CommonsDiscoveryEvidence,
  type CommonsDiscoveryTarget,
} from './commons-image-discovery';
import { parseApprovedCommonsProfile } from './commons-approved-profile';
import { TOUR_API_SOURCE, tourApiPage } from './tour-api';

const kstDay = (date = new Date()) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
const kstHour = (date = new Date()) =>
  Number(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Seoul',
      hour: '2-digit',
      hourCycle: 'h23',
    }).format(date),
  );
/** 공식 홈페이지·예매처 일일 재수집 시각(KST). 수집 성공 뒤 자동 발행이 운영·개발에 반영한다. */
const DEFAULT_DAILY_CRAWL_HOUR_KST = 12;

function textMentionsArtist(text: string, artistName: string): boolean {
  const name = normalizeArtistName(artistName);
  if (!name) return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`,
    'u',
  ).test(normalizeArtistName(text));
}

function officialPageMentionsArtist(html: string, artistName: string): boolean {
  return textMentionsArtist(plainText(html), artistName);
}

const YES24_PAGE_LIMIT = 4;

function artistImageConfig(url: string, config: Record<string, string>) {
  const { artistName, artistAlias, festivalSourceUrl, imageHint } = config;
  if (config.seed === PRUGIO_PORTRAIT_SEED) {
    if (!prugioPortraitConfig(url, config, true))
      throw new UnprocessableEntityException(
        '푸르지오 공식 사진 소스 설정이 올바르지 않습니다.',
      );
    return { ...config };
  }
  if (config.seed === SOHYANG_COMMONS_SEED) {
    if (
      !sohyangCommonsSourceFor(url, config) ||
      Object.keys(config).some(
        (key) => !['seed', 'festivalSourceUrl', 'artistName'].includes(key),
      )
    )
      throw new UnprocessableEntityException(
        '검증된 소향 Commons 사진 소스 설정이 필요합니다.',
      );
    return { ...config };
  }
  if (config.seed === CDF_LOW_HIGH_LOW_PROFILE_SEED) {
    if (
      !cdfLowHighLowProfileFor(url, config) ||
      Object.keys(config).some(
        (key) =>
          !['seed', 'festivalSourceUrl', 'artistName', 'artistAlias'].includes(
            key,
          ),
      )
    )
      throw new UnprocessableEntityException(
        '검증된 CDF 로우하이로우 공식 프로필 소스 설정이 필요합니다.',
      );
    return { ...config };
  }
  if (config.seed === PRUGIO_PROFILE_SEED) {
    if (
      !prugioProfileFor(url, config) ||
      Object.keys(config).some(
        (key) => !['seed', 'festivalSourceUrl', 'artistName'].includes(key),
      )
    )
      throw new UnprocessableEntityException(
        '검증된 푸르지오 공식 프로필 소스 설정이 필요합니다.',
      );
    return { ...config };
  }
  if (config.seed === ADDITIONAL_FESTIVAL_PROFILE_SEED) {
    if (
      !additionalFestivalProfileFor(url, config) ||
      Object.keys(config).some(
        (key) => !['seed', 'festivalSourceUrl', 'artistName'].includes(key),
      )
    )
      throw new UnprocessableEntityException(
        '검증된 추가 공식 프로필 소스 설정이 필요합니다.',
      );
    return { ...config };
  }
  if (config.seed === FESTIVAL_PROFILE_SEED) {
    if (
      !festivalProfileFor(url, config) ||
      Object.keys(config).some(
        (key) => !['seed', 'festivalSourceUrl', 'artistName'].includes(key),
      )
    )
      throw new UnprocessableEntityException(
        '검증된 축제 공식 프로필 소스 설정이 필요합니다.',
      );
    return { ...config };
  }
  if (config.seed === WONDERLIVET_PROFILE_SEED) {
    if (
      !wonderlivetProfileFor(url, config) ||
      Object.keys(config).some(
        (key) => !['seed', 'festivalSourceUrl', 'artistName'].includes(key),
      )
    )
      throw new UnprocessableEntityException(
        '검증된 원더리벳 공식 프로필 소스 설정이 필요합니다.',
      );
    return { ...config };
  }
  if (config.seed === DRDR_PROFILE_SEED) {
    if (
      !drdrProfileFor(url, config) ||
      Object.keys(config).some(
        (key) => !['seed', 'festivalSourceUrl', 'artistName'].includes(key),
      )
    )
      throw new UnprocessableEntityException(
        '검증된 DRDR 공식 프로필 소스 설정이 필요합니다.',
      );
    return { ...config };
  }
  if (config.seed === CDF_PROFILE_SEED) {
    if (
      !cdfProfileFor(url, config) ||
      Object.keys(config).some(
        (key) =>
          ![
            'seed',
            'festivalSourceUrl',
            'artistName',
            'officialHandle',
            'artistAlias',
          ].includes(key),
      ) ||
      (artistAlias !== undefined &&
        (typeof artistAlias !== 'string' ||
          !artistAlias.trim() ||
          artistAlias.length > 160))
    )
      throw new UnprocessableEntityException(
        '검증된 CDF 공식 프로필 소스 설정이 필요합니다.',
      );
    return {
      ...config,
      ...(artistAlias === undefined ? {} : { artistAlias: artistAlias.trim() }),
    };
  }
  let festival: URL;
  try {
    festival = checkedUrl(festivalSourceUrl ?? '');
  } catch {
    throw new UnprocessableEntityException(
      '유효한 festivalSourceUrl이 필요합니다.',
    );
  }
  const officialWonderlivet =
    config.seed === 'official-wonderlivet-lineup' &&
    festival.toString() === WONDERLIVET_FESTIVAL_URL &&
    /^\/lineup\/artists\/production\/live\/day[123]\/[a-z0-9-]{1,110}\.webp$/.test(
      imageHint ?? '',
    );
  const officialGmf =
    config.seed === 'official-gmf-lineup' &&
    festival.toString() === GMF_FESTIVAL_URL &&
    /^\/GMF_2026_[a-zA-Z0-9_]+\.jpe?g$/.test(imageHint ?? '');
  if (
    (config.seed === 'official-gmf-lineup' && !officialGmf) ||
    (!officialWonderlivet &&
      ![
        'ticket.melon.com',
        'ticket.yes24.com',
        'nol.yanolja.com',
        'world.nol.com',
        'mintpaper.co.kr',
      ].includes(festival.hostname)) ||
    !artistName?.trim() ||
    artistName.length > 160 ||
    !imageHint?.trim() ||
    imageHint.length < 8 ||
    imageHint.length > (officialWonderlivet || officialGmf ? 180 : 120) ||
    /[\s<>"']/.test(imageHint) ||
    (artistAlias !== undefined &&
      (typeof artistAlias !== 'string' ||
        !artistAlias.trim() ||
        artistAlias.length > 160))
  )
    throw new UnprocessableEntityException(
      'artistName, festivalSourceUrl, imageHint가 필요합니다.',
    );
  const reviewedConfig = { ...config };
  delete reviewedConfig.artistAliasSource;
  return {
    ...reviewedConfig,
    artistName: artistName.trim(),
    ...(artistAlias === undefined ? {} : { artistAlias: artistAlias.trim() }),
    festivalSourceUrl: festival.toString(),
    imageHint,
  };
}

function artistGalleryConfig(url: string, config: Record<string, string>) {
  let source: URL;
  let festival: URL;
  try {
    source = checkedUrl(url);
    festival = checkedUrl(config.festivalSourceUrl ?? '');
  } catch {
    throw new UnprocessableEntityException(
      '유효한 공식 갤러리 URL과 festivalSourceUrl이 필요합니다.',
    );
  }
  if (!(
    (source.hostname === 'xmfestival.com' &&
      source.pathname === '/lineup' &&
      festival.toString() ===
        'https://ticket.melon.com/performance/index.htm?prodId=213766') ||
    (source.toString() === WONDERLIVET_LINEUP_URL &&
      festival.toString() === WONDERLIVET_FESTIVAL_URL) ||
    (source.toString() === GMF_LINEUP_URL &&
      festival.toString() === GMF_FESTIVAL_URL) ||
    prugioPortraitConfig(source.toString(), config, false)
  ))
    throw new UnprocessableEntityException(
      '지원되는 공식 갤러리와 축제 연결 주소가 필요합니다.',
    );
  return { ...config, festivalSourceUrl: festival.toString() };
}

function validCommonsDiscoverySource(
  source: CrawlSource,
  seed: string = COMMONS_DISCOVERY_SEED,
): boolean {
  return (
    source.kind === 'artist-image-discovery' &&
    source.url === COMMONS_DISCOVERY_URL &&
    source.parser === 'commons-search' &&
    source.parserConfig.seed === seed &&
    Object.keys(source.parserConfig).length === 1 &&
    source.festivalId === null
  );
}

function yes24PageCount(sourceUrl: string, body: string): number {
  const url = new URL(sourceUrl);
  if (
    url.hostname !== 'ticket.yes24.com' ||
    url.pathname !== '/New/Genre/Ajax/GenreList_Data.aspx' ||
    url.searchParams.get('genre') !== '15464' ||
    url.searchParams.get('pCurPage') !== '1'
  )
    return 1;
  const pageSize = Number(url.searchParams.get('pPageSize'));
  const total = Number(
    /<input\b[^>]*\bid=["']ListTotalCnt["'][^>]*\bvalue=["'](\d+)["']/i.exec(
      body,
    )?.[1],
  );
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) return 1;
  if (!Number.isSafeInteger(total) || total <= pageSize) return 1;
  return Math.min(Math.ceil(total / pageSize), YES24_PAGE_LIMIT);
}

// 실행은 15분이 지나면 만료 처리되므로 그 전에 끝낸다. 남은 상품은 다음 실행이 이어서 본다.
const NOL_WORLD_SCAN_LIMIT = 100;
const NOL_WORLD_SCAN_MS = 8 * 60_000;

@Injectable()
export class CrawlService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CrawlService.name);
  private timer?: NodeJS.Timeout;
  private gmfImageQueue: Promise<void> = Promise.resolve();
  private readonly gmfQueuedSources = new Set<string>();
  // 관리자가 지정한 Commons 탐색 대상. 실행이 끝나면 지운다.
  private readonly pinnedCommonsTargets = new Map<
    string,
    { festivalId: string; festivalSourceUrl: string; artistName: string }[]
  >();

  constructor(
    @InjectRepository(CrawlSource)
    private readonly sourcesRepo: Repository<CrawlSource>,
    @InjectRepository(CrawlRun) private readonly runsRepo: Repository<CrawlRun>,
    @InjectRepository(CrawlSnapshot)
    private readonly snapshotsRepo: Repository<CrawlSnapshot>,
    @InjectRepository(CrawlImage)
    private readonly imageRepo: Repository<CrawlImage>,
    @InjectRepository(Proposal)
    private readonly proposalsRepo: Repository<Proposal>,
    private readonly dataSource: DataSource,
    private readonly imageStorage: ImageStorageService,
    private readonly alerts: CrawlAlertService,
    private readonly audit: AdminAuditService,
    private readonly timetableRevisions: CrawlTimetableRevisionService,
    private readonly publicFestivals: PublicFestivalService,
    private readonly autoPublish: AutoPublishVerifiedService,
    private readonly config: ConfigService = new ConfigService(),
  ) {}

  onModuleInit() {
    // 부팅 직후와 이후 매분 점검하므로 자정에 프로세스가 내려갔어도 당일 미실행분을 처리한다.
    this.timer = setInterval(
      () =>
        void this.scheduleDue().catch(() =>
          this.logger.error('예약 크롤 점검 실패'),
        ),
      60_000,
    );
    this.timer.unref();
    void this.scheduleDue().catch(() =>
      this.logger.error('예약 크롤 점검 실패'),
    );
    void this.reconcileRecentXmf403().catch(() =>
      this.logger.warn('XMF 공식 출연진 별칭 시작 시 복구 실패'),
    );
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async sources(festivalId?: string, status?: string) {
    const qb = this.sourcesRepo.createQueryBuilder('source');
    if (festivalId)
      qb.andWhere('source.festivalId = :festivalId', { festivalId });
    if (status) qb.andWhere('source.status = :status', { status });
    return { items: await qb.orderBy('source.createdAt', 'DESC').getMany() };
  }

  async createSource(dto: CreateCrawlSourceDto, actor: string | null) {
    if (
      dto.kind === 'artist-image-discovery' ||
      dto.parser === 'commons-search' ||
      dto.parserConfig?.seed === 'commons-approved-profile'
    )
      throw new UnprocessableEntityException(
        'Commons 사진 소스는 서버 검토 절차에서 관리합니다.',
      );
    if (
      dto.kind === 'artist-image' &&
      (dto.parserConfig.seed === 'official-artist-gallery' ||
        [
          'officialSiteKeys',
          'artistOfficialName',
          'artistOfficialNameSource',
        ].some((key) => Object.hasOwn(dto.parserConfig, key)))
    )
      throw new UnprocessableEntityException(
        '공식 갤러리 신원 정보는 수집 결과로만 등록할 수 있습니다.',
      );
    const parsers: Record<CrawlSource['kind'], CrawlSource['parser']> = {
      'artist-image-discovery': 'commons-search',
      discovery: 'ticket-list',
      'artist-gallery': 'html-text',
      'artist-image': 'html-text',
      timetable: 'html-table',
      notice: 'html-text',
      directions: 'html-text',
      days: 'regex-days',
    };
    const imageTimetable =
      dto.kind === 'timetable' && dto.parser === 'image-ocr';
    if (!imageTimetable && dto.parser !== parsers[dto.kind]) {
      throw new UnprocessableEntityException(
        '소스 종류와 파서가 맞지 않습니다.',
      );
    }
    if (
      !['discovery', 'artist-gallery', 'artist-image'].includes(dto.kind) &&
      !imageTimetable &&
      !dto.festivalId
    ) {
      throw new UnprocessableEntityException('festivalId가 필요합니다.');
    }
    if (
      (['discovery', 'artist-gallery', 'artist-image'].includes(dto.kind) ||
        imageTimetable) &&
      dto.festivalId
    ) {
      throw new UnprocessableEntityException(
        '발견·아티스트 사진·이미지 시간표 소스에는 festivalId를 지정할 수 없습니다.',
      );
    }
    const parserConfig =
      dto.kind === 'artist-image'
        ? artistImageConfig(dto.url, dto.parserConfig)
        : dto.kind === 'artist-gallery'
          ? artistGalleryConfig(dto.url, dto.parserConfig)
          : dto.parserConfig;
    if (imageTimetable) {
      try {
        timetableSourceConfig(parserConfig);
      } catch (error) {
        throw new UnprocessableEntityException(String(error));
      }
    }
    if (
      dto.festivalId &&
      !(await this.dataSource
        .getRepository(AdminFestival)
        .existsBy({ id: dto.festivalId }))
    ) {
      throw new UnprocessableEntityException('축제 초안을 찾을 수 없습니다.');
    }
    await this.checkRobots(dto.url);
    return this.dataSource.transaction(async (manager) => {
      const saved = await manager.getRepository(CrawlSource).save(
        manager.getRepository(CrawlSource).create({
          festivalId: dto.festivalId ?? null,
          kind: dto.kind,
          url: dto.url,
          parser: dto.parser,
          parserConfig,
          enabled: true,
          status: 'ok',
        }),
      );
      await this.audit.record(manager, {
        actor,
        action: 'crawl.source.created',
        target: `crawl-source:${saved.id}`,
        before: null,
        after: this.sourceAuditSnapshot(saved),
      });
      return saved;
    });
  }

  async updateSource(
    id: string,
    dto: UpdateCrawlSourceDto,
    actor: string | null,
  ) {
    const source = await this.getSource(id);
    if (source.parserConfig.seed === 'commons-approved-profile')
      throw new UnprocessableEntityException(
        '승인된 Commons 사진 소스는 검토 절차에서만 변경할 수 있습니다.',
      );
    if (
      source.kind === 'artist-image-discovery' &&
      (dto.url !== undefined || dto.parserConfig !== undefined)
    )
      throw new UnprocessableEntityException(
        'Commons 탐색 URL과 설정은 변경할 수 없습니다.',
      );
    const aliasOnly =
      source.kind === 'artist-image' &&
      dto.parserConfig !== undefined &&
      Object.keys(dto.parserConfig).length === 1 &&
      Object.hasOwn(dto.parserConfig, 'artistAlias');
    if (
      ((['artist-gallery', 'artist-image'].includes(source.kind) ||
        source.parser === 'image-ocr') &&
        dto.url !== undefined &&
        dto.url !== source.url) ||
      ((source.kind === 'artist-gallery' || source.parser === 'image-ocr') &&
        dto.parserConfig !== undefined) ||
      (source.kind === 'artist-image' &&
        dto.parserConfig !== undefined &&
        !aliasOnly)
    )
      throw new UnprocessableEntityException(
        '이미지 수집 소스의 원본 URL과 연결 정보는 변경할 수 없습니다. 새 소스를 등록하세요.',
      );
    if (dto.url && dto.url !== source.url) await this.checkRobots(dto.url);
    return this.dataSource.transaction(async (manager) => {
      const repo = manager.getRepository(CrawlSource);
      const locked = await repo.findOne({
        where: { id },
        lock: { mode: 'pessimistic_write' },
      });
      if (!locked) throw new NotFoundException('크롤 소스를 찾을 수 없습니다.');
      const before = this.sourceAuditSnapshot(locked);
      Object.assign(locked, dto);
      const parserConfig: Record<string, string> | undefined =
        dto.parserConfig && locked.kind === 'artist-image'
          ? artistImageConfig(locked.url, {
              ...before.parserConfig,
              ...dto.parserConfig,
            })
          : dto.parserConfig;
      if (parserConfig) locked.parserConfig = parserConfig;
      if (
        dto.enabled !== undefined &&
        ['official-wonderlivet-lineup', 'official-gmf-lineup'].includes(
          locked.parserConfig.seed,
        )
      ) {
        locked.parserConfig = { ...locked.parserConfig };
        delete locked.parserConfig.disabledBy;
      }
      if (dto.enabled !== undefined)
        locked.status = dto.enabled ? 'ok' : 'disabled';
      const saved = await repo.save(locked);
      await this.audit.record(manager, {
        actor,
        action: 'crawl.source.updated',
        target: `crawl-source:${id}`,
        before,
        after: this.sourceAuditSnapshot(saved),
      });
      return saved;
    });
  }

  async runNow(id: string, actor: string | null = null) {
    const source = await this.getSource(id);
    if (source.parserConfig.seed === COMMONS_PINNED_DISCOVERY_SEED)
      throw new UnprocessableEntityException(
        '지정 Commons 탐색 소스는 지정 탐색으로만 실행합니다.',
      );
    await this.dataSource.transaction((manager) =>
      this.audit.record(manager, {
        actor,
        action: 'crawl.run.requested',
        target: `crawl-source:${id}`,
        before: null,
        after: { sourceId: id },
      }),
    );
    await this.failStaleManualRun(source.id);
    const insert = await this.runsRepo
      .createQueryBuilder()
      .insert()
      .values({ sourceId: source.id })
      .orIgnore()
      .returning('*')
      .execute();
    if (!insert.identifiers.length) {
      const running = await this.runsRepo.findOneBy({
        sourceId: source.id,
        result: 'running',
      });
      if (running) return { runId: running.id };
      throw new Error('동시에 실행된 크롤을 확인하지 못했습니다.');
    }
    const run = await this.runsRepo.findOneByOrFail({
      id: insert.identifiers[0].id as string,
    });
    void this.execute(run, source).catch(() =>
      this.logger.error('수동 크롤 실패'),
    );
    return { runId: run.id };
  }

  /**
   * 지정한 출연진만 Commons 탐색에 넣어 바로 실행한다. 후보만 기록하며
   * 공개는 기존 검토 준비→승인 흐름의 권리·출연 근거 검사를 그대로 거친다.
   */
  async runPinnedCommonsDiscovery(input: unknown, actor: string | null = null) {
    const source = (
      await this.sourcesRepo.findBy({ kind: 'artist-image-discovery' })
    ).find((item) => item.parserConfig.seed === COMMONS_PINNED_DISCOVERY_SEED);
    if (
      !source ||
      !validCommonsDiscoverySource(source, COMMONS_PINNED_DISCOVERY_SEED) ||
      !source.enabled
    )
      throw new UnprocessableEntityException(
        '활성 지정 Commons 탐색 소스가 없습니다.',
      );
    const id = source.id;
    const body = input as Record<string, unknown> | null;
    if (
      !body ||
      typeof body !== 'object' ||
      Object.keys(body).some((key) => key !== 'targets')
    )
      throw new BadRequestException('탐색 요청 형식이 잘못되었습니다.');
    const raw = body.targets;
    if (
      !Array.isArray(raw) ||
      raw.length < 1 ||
      raw.length > MAX_COMMONS_TARGETS
    )
      throw new BadRequestException(
        `탐색 대상은 1~${MAX_COMMONS_TARGETS}개여야 합니다.`,
      );
    const targets: {
      festivalId: string;
      festivalSourceUrl: string;
      artistName: string;
    }[] = [];
    const seen = new Set<string>();
    for (const item of raw as Record<string, unknown>[]) {
      const festivalId = item?.festivalId;
      const festivalSourceUrl = item?.festivalSourceUrl;
      const artistName = item?.artistName;
      if (
        !item ||
        typeof item !== 'object' ||
        Object.keys(item).some(
          (key) =>
            !['festivalId', 'festivalSourceUrl', 'artistName'].includes(key),
        ) ||
        typeof festivalId !== 'string' ||
        !/^fst_[0-9a-z]+$/.test(festivalId) ||
        typeof festivalSourceUrl !== 'string' ||
        !festivalSourceUrl.startsWith('https://') ||
        festivalSourceUrl.length > 2048 ||
        typeof artistName !== 'string' ||
        !artistName.trim() ||
        artistName !== artistName.trim() ||
        artistName.length > 160 ||
        /\p{Cc}/u.test(artistName)
      )
        throw new BadRequestException('탐색 대상 형식이 잘못되었습니다.');
      const key = [festivalId, festivalSourceUrl, artistName].join('\u0000');
      if (seen.has(key)) continue;
      seen.add(key);
      // 승인 단계와 같은 현재 출연진 검사로 라인업 밖 이름을 막는다.
      if (
        !(await this.publicFestivals.hasCurrentArtist(
          festivalId,
          festivalSourceUrl,
          artistName,
        ))
      )
        throw new UnprocessableEntityException(
          `현재 출연진이 아닌 탐색 대상입니다: ${artistName}`,
        );
      targets.push({ festivalId, festivalSourceUrl, artistName });
    }
    await this.dataSource.transaction((manager) =>
      this.audit.record(manager, {
        actor,
        action: 'crawl.run.requested',
        target: `crawl-source:${id}`,
        before: null,
        after: { sourceId: id, pinnedTargets: targets },
      }),
    );
    await this.failStaleManualRun(source.id);
    const insert = await this.runsRepo
      .createQueryBuilder()
      .insert()
      .values({ sourceId: source.id })
      .orIgnore()
      .returning('*')
      .execute();
    if (!insert.identifiers.length)
      throw new ConflictException('Commons 탐색이 이미 실행 중입니다.');
    const run = await this.runsRepo.findOneByOrFail({
      id: insert.identifiers[0].id as string,
    });
    this.pinnedCommonsTargets.set(run.id, targets);
    void this.execute(run, source)
      .catch(() => this.logger.error('지정 Commons 탐색 실패'))
      .finally(() => this.pinnedCommonsTargets.delete(run.id));
    return { runId: run.id, targets: targets.length };
  }

  async prepareApprovedCommonsImage(reviewId: string) {
    return this.runApprovedCommonsReview(reviewId);
  }

  async verifyApprovedCommonsReview(reviewId: string) {
    return this.runApprovedCommonsReview(reviewId);
  }

  private async runApprovedCommonsReview(reviewId: string): Promise<{
    runId: string;
    imageId: string;
    originalSha256: string;
    author: string;
    license: string;
    licenseUrl: string;
  }> {
    const reviews = await this.dataSource.query<{ sourceId: string }[]>(
      `SELECT "sourceId" FROM crawl_artist_image_reviews WHERE id = $1::uuid`,
      [reviewId],
    );
    if (!reviews[0])
      throw new NotFoundException('사진 검토를 찾을 수 없습니다.');
    const source = await this.getSource(reviews[0].sourceId);
    await this.failStaleManualRun(source.id);
    const inserted = await this.runsRepo
      .createQueryBuilder()
      .insert()
      .values({ sourceId: source.id })
      .orIgnore()
      .returning('*')
      .execute();
    if (!inserted.identifiers.length)
      throw new ConflictException('Commons 사진 검증이 이미 실행 중입니다.');
    const run = await this.runsRepo.findOneByOrFail({
      id: inserted.identifiers[0].id as string,
    });
    try {
      await this.execute(run, source);
      const finished = await this.runsRepo
        .createQueryBuilder('run')
        .addSelect('run.artistImageRightsEvidence')
        .where('run.id = :id', { id: run.id })
        .getOneOrFail();
      const evidence = finished.artistImageRightsEvidence;
      if (
        !['unchanged', 'nochange-parsed'].includes(finished.result) ||
        evidence?.status !== 'ok'
      )
        throw new UnprocessableEntityException(
          'Commons 사진의 인물·권리·원본을 검증하지 못했습니다.',
        );
      const review = await this.dataSource.query<
        { author: string; license: string; licenseUrl: string }[]
      >(
        `SELECT author, license, "licenseUrl" FROM crawl_artist_image_reviews WHERE id = $1::uuid`,
        [reviewId],
      );
      return {
        runId: run.id,
        imageId: evidence.imageId,
        originalSha256: evidence.originalSha256,
        author: review[0].author,
        license: review[0].license,
        licenseUrl: review[0].licenseUrl,
      };
    } catch (error) {
      // 의도된 검증 실패(404/409/422)는 그대로 전달한다. 그 밖의 예외는
      // 500으로 번지므로 원인 추적을 위해 전체 스택과 맥락을 남기고 다시 던진다.
      if (!(error instanceof HttpException)) {
        this.logger.error(
          `Commons 승인 사진 검증 중 예기치 않은 오류: review=${reviewId}, run=${run.id}, source=${source.id}, seed=${String(source.parserConfig?.seed)}, result=${run.result}`,
          error instanceof Error ? error.stack : String(error),
        );
      }
      throw error;
    }
  }

  private sourceAuditSnapshot(source: CrawlSource) {
    return {
      id: source.id,
      festivalId: source.festivalId,
      kind: source.kind,
      url: source.url,
      parser: source.parser,
      parserConfig: source.parserConfig,
      enabled: source.enabled,
      status: source.status,
    };
  }

  async testSource(id: string) {
    const source = await this.getSource(id);
    if (source.kind === 'artist-image-discovery') {
      if (!validCommonsDiscoverySource(source))
        throw new UnprocessableEntityException(
          'Commons 탐색 소스 설정이 잘못되었습니다.',
        );
      const targets = await this.publicFestivals.missingArtistImages();
      const sample = targets[0];
      return {
        parsed: {
          totalMissing: targets.length,
          sample: sample ? await this.searchCommonsTarget(sample) : null,
        },
        excerpt: `${targets.length}개 누락 출연진`,
      };
    }
    await this.checkRobots(source.url);
    if (source.parser === 'image-ocr') {
      const config = timetableSourceConfig(source.parserConfig);
      const response = await this.limitedGetImage(checkedUrl(source.url));
      if (response.status !== 200)
        throw new UnprocessableEntityException(`HTTP ${response.status}`);
      const parsed = await extractTimetableImageCandidates(response.body, {
        date: config.date,
        columns: config.columns,
      });
      return {
        parsed,
        excerpt: `${config.date}: ${parsed.length}/${config.expectedRows}개 공연 후보`,
      };
    }
    const response = await this.getListing(source);
    if (response.status !== 200)
      throw new UnprocessableEntityException(`HTTP ${response.status}`);
    if (
      source.url === PRUGIO_PORTRAIT_PAGE_URL &&
      ['artist-gallery', 'artist-image'].includes(source.kind) &&
      source.parserConfig.seed === PRUGIO_PORTRAIT_SEED
    ) {
      const collected = await this.collectPrugioPortraits(response.body);
      const entries =
        source.kind === 'artist-image'
          ? collected.portraits.filter(
              (entry) => entry.artistName === source.parserConfig.artistName,
            )
          : collected.portraits;
      if (!entries.length)
        throw new UnprocessableEntityException(
          '푸르지오 공식 사진의 출연진을 찾지 못했습니다.',
        );
      return {
        parsed: entries.map((entry) => ({
          artistName: entry.artistName,
          imageUrl: collected.url.href,
        })),
        excerpt: `${entries.length}명 공식 프로필 사진`,
      };
    }
    if (
      source.kind === 'artist-image' &&
      source.parserConfig.seed === SOHYANG_COMMONS_SEED
    ) {
      const image = sohyangCommonsImageUrl(
        response.body,
        source.url,
        source.parserConfig,
      );
      if (!image)
        throw new UnprocessableEntityException(
          '소향 Commons 사진의 인물·저작권·원본을 확인하지 못했습니다.',
        );
      await this.checkRobots(image.href);
      return {
        parsed: { artistName: SOHYANG_COMMONS_ARTIST, imageUrl: image.href },
        excerpt: SOHYANG_COMMONS_ARTIST,
      };
    }
    if (
      source.kind === 'artist-image' &&
      source.parserConfig.seed === PRUGIO_PROFILE_SEED
    ) {
      const image = prugioProfileImageUrl(
        response.body,
        source.url,
        source.parserConfig,
      );
      if (!image)
        throw new UnprocessableEntityException(
          '푸르지오 공식 프로필 이미지를 확인하지 못했습니다.',
        );
      await this.checkRobots(image.toString());
      return {
        parsed: {
          artistName: source.parserConfig.artistName,
          imageUrl: image.toString(),
        },
        excerpt: source.parserConfig.artistName,
      };
    }
    if (
      source.kind === 'artist-image' &&
      source.parserConfig.seed === CDF_LOW_HIGH_LOW_PROFILE_SEED
    ) {
      const image = cdfLowHighLowProfileImageUrl(
        response.body,
        source.url,
        source.parserConfig,
      );
      if (!image)
        throw new UnprocessableEntityException(
          '멜론티켓 공식 로우하이로우 프로필 이미지를 확인하지 못했습니다.',
        );
      await this.checkRobots(image.toString());
      return {
        parsed: {
          artistName: source.parserConfig.artistName,
          imageUrl: image.toString(),
        },
        excerpt: source.parserConfig.artistName,
      };
    }
    if (
      source.kind === 'artist-image' &&
      source.parserConfig.seed === ADDITIONAL_FESTIVAL_PROFILE_SEED
    ) {
      const image = additionalFestivalProfileImageUrl(
        response.body,
        source.url,
        source.parserConfig,
      );
      if (!image)
        throw new UnprocessableEntityException(
          '추가 공식 프로필 이미지를 확인하지 못했습니다.',
        );
      await this.checkRobots(image.toString());
      return {
        parsed: {
          artistName: source.parserConfig.artistName,
          imageUrl: image.toString(),
        },
        excerpt: source.parserConfig.artistName,
      };
    }
    if (
      source.kind === 'artist-image' &&
      source.parserConfig.seed === FESTIVAL_PROFILE_SEED
    ) {
      const image = festivalProfileImageUrl(
        response.body,
        source.url,
        source.parserConfig,
      );
      if (!image)
        throw new UnprocessableEntityException(
          '축제 공식 프로필 이미지를 확인하지 못했습니다.',
        );
      await this.checkRobots(image.toString());
      return {
        parsed: {
          artistName: source.parserConfig.artistName,
          imageUrl: image.toString(),
        },
        excerpt: source.parserConfig.artistName,
      };
    }
    if (
      source.kind === 'artist-image' &&
      source.parserConfig.seed === WONDERLIVET_PROFILE_SEED
    ) {
      const image = wonderlivetProfileImageUrl(
        response.body,
        source.url,
        source.parserConfig,
      );
      if (!image)
        throw new UnprocessableEntityException(
          '원더리벳 공식 프로필 이미지를 확인하지 못했습니다.',
        );
      await this.checkRobots(image.toString());
      return {
        parsed: {
          artistName: source.parserConfig.artistName,
          imageUrl: image.toString(),
        },
        excerpt: source.parserConfig.artistName,
      };
    }
    if (
      source.kind === 'artist-image' &&
      source.parserConfig.seed === CDF_PROFILE_SEED
    ) {
      const image = cdfProfileImageUrl(
        response.body,
        source.url,
        source.parserConfig,
      );
      if (!image)
        throw new UnprocessableEntityException(
          'CDF 공식 프로필 이미지를 확인하지 못했습니다.',
        );
      await this.checkRobots(image.toString());
      return {
        parsed: {
          artistName: source.parserConfig.artistName,
          imageUrl: image.toString(),
        },
        excerpt: source.parserConfig.artistName,
      };
    }
    if (
      source.kind === 'artist-image' &&
      source.parserConfig.seed === DRDR_PROFILE_SEED
    ) {
      const image = drdrProfileImageUrl(
        response.body,
        source.url,
        source.parserConfig,
      );
      if (!image)
        throw new UnprocessableEntityException(
          'DRDR 공식 프로필 이미지를 확인하지 못했습니다.',
        );
      await this.checkRobots(image.toString());
      return {
        parsed: {
          artistName: source.parserConfig.artistName,
          imageUrl: image.toString(),
        },
        excerpt: source.parserConfig.artistName,
      };
    }
    return {
      parsed:
        source.kind === 'artist-gallery'
          ? source.url === WONDERLIVET_LINEUP_URL
            ? parseWonderlivetBundleLineup(response.body)
            : source.url === GMF_LINEUP_URL
              ? parseGmfLineup(response.body, await this.gmfNotice(source))
              : await crawlArtistGallery(response.body, source.url)
          : await parseCrawl(source, response.body),
      excerpt: plainText(response.body).slice(0, 500),
    };
  }

  async runs(sourceId?: string, result?: string, limit?: string) {
    const qb = this.runsRepo.createQueryBuilder('run');
    if (sourceId) qb.andWhere('run.sourceId = :sourceId', { sourceId });
    if (result) qb.andWhere('run.result = :result', { result });
    const count = Number(limit ?? 50);
    return {
      items: await qb
        .orderBy('run.startedAt', 'DESC')
        .take(Number.isInteger(count) ? Math.min(Math.max(count, 1), 100) : 50)
        .getMany(),
    };
  }

  async artistImageDiscovery(runId: string) {
    const run = await this.runsRepo
      .createQueryBuilder('run')
      .addSelect('run.artistImageEvidence')
      .where('run.id = :runId', { runId })
      .getOne();
    if (!run) throw new NotFoundException('크롤 실행을 찾을 수 없습니다.');
    const source = await this.sourcesRepo.findOneBy({ id: run.sourceId });
    if (source?.kind !== 'artist-image-discovery')
      throw new NotFoundException('Commons 탐색 실행을 찾을 수 없습니다.');
    return {
      runId: run.id,
      sourceId: source.id,
      result: run.result,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      evidence: run.artistImageEvidence ?? null,
    };
  }

  async snapshot(id: string) {
    const row = await this.snapshotsRepo.findOneBy({ id });
    if (!row || row.expiresAt <= new Date()) {
      throw new NotFoundException('스냅샷을 찾을 수 없습니다.');
    }
    return {
      id: row.id,
      runId: row.runId,
      body: (await this.imageStorage.readCrawlSnapshot(row.objectKey)).toString(
        'utf8',
      ),
      createdAt: row.createdAt,
    };
  }

  async images(runId?: string, sourceId?: string) {
    const qb = this.imageRepo.createQueryBuilder('image');
    if (runId) qb.andWhere('image.runId = :runId', { runId });
    if (sourceId) qb.andWhere('image.sourceId = :sourceId', { sourceId });
    const rows = await qb
      .orderBy('image.lastSeenAt', 'DESC')
      .take(100)
      .getMany();
    return { items: rows.map((row) => this.imageView(row)) };
  }

  async image(id: string): Promise<Buffer> {
    const row = await this.imageRepo
      .createQueryBuilder('image')
      .addSelect('image.objectKey')
      .where('image.id = :id', { id })
      .getOne();
    if (!row) throw new NotFoundException('크롤 이미지를 찾을 수 없습니다.');
    return this.imageStorage.readCrawlImage(row.objectKey);
  }

  private imageView(row: CrawlImage) {
    return {
      id: row.id,
      sourceId: row.sourceId,
      runId: row.runId,
      originUrl: row.originUrl,
      imageUrl: `/api/v1/admin/crawl/images/${row.id}`,
      createdAt: row.createdAt,
      lastSeenAt: row.lastSeenAt,
    };
  }

  private async scheduleDue() {
    const date = kstDay();
    const expired = await this.snapshotsRepo.find({
      where: { expiresAt: LessThan(new Date()) },
      take: 20,
    });
    for (const snapshot of expired) {
      try {
        await this.imageStorage.deleteCrawlSnapshot(snapshot.objectKey);
        await this.snapshotsRepo.delete(snapshot.id);
      } catch {
        this.logger.warn(`만료 스냅샷 정리 실패: ${snapshot.id}`);
      }
    }
    const hour = Number(
      this.config.get<string>('CRAWL_DAILY_HOUR_KST') ??
        DEFAULT_DAILY_CRAWL_HOUR_KST,
    );
    if (kstHour() < hour) return;
    const sources = await this.sourcesRepo.findBy({
      enabled: true,
      status: In(['ok', 'broken']),
    });
    // Official galleries refresh child image hints before the daily child runs.
    const order = (source: CrawlSource) =>
      source.kind === 'artist-image-discovery'
        ? 3
        : ![
              GMF_LINEUP_URL,
              WONDERLIVET_LINEUP_URL,
              PRUGIO_PORTRAIT_PAGE_URL,
            ].includes(source.url)
          ? 1
          : source.kind === 'artist-gallery'
            ? 0
            : source.kind === 'artist-image'
              ? 2
              : 1;
    sources.sort((left, right) => order(left) - order(right));
    const listedIds = new Set(sources.map((source) => source.id));
    let gmfGalleryFailed = false;
    let wonderlivetGalleryFailed = false;
    let wonderlivetBundle: { body: string; snapshotUrl: string } | null = null;
    for (const listedSource of sources) {
      if (
        listedSource.url === TOUR_API_SOURCE &&
        !this.config.get<string>('TOUR_API_SERVICE_KEY')
      )
        continue;
      if (
        listedSource.kind === 'artist-image' &&
        listedSource.url === PRUGIO_PORTRAIT_PAGE_URL &&
        listedSource.parserConfig.seed === PRUGIO_PORTRAIT_SEED
      )
        continue; // The gallery captures every verified crop in one OCR run.
      if (
        ((gmfGalleryFailed && listedSource.url === GMF_LINEUP_URL) ||
          (wonderlivetGalleryFailed &&
            listedSource.url === WONDERLIVET_LINEUP_URL)) &&
        listedSource.kind === 'artist-image' &&
        ['official-gmf-lineup', 'official-wonderlivet-lineup'].includes(
          listedSource.parserConfig.seed,
        )
      )
        continue;
      const source =
        listedSource.kind === 'artist-image' &&
        [GMF_LINEUP_URL, WONDERLIVET_LINEUP_URL].includes(listedSource.url)
          ? await this.sourcesRepo.findOneBy({ id: listedSource.id })
          : listedSource;
      if (!source?.enabled || !['ok', 'broken'].includes(source.status))
        continue;
      // 지정 탐색 소스는 관리자 요청으로만 실행한다.
      if (source.parserConfig.seed === COMMONS_PINNED_DISCOVERY_SEED) continue;
      const gmfImage =
        source.kind === 'artist-image' &&
        source.url === GMF_LINEUP_URL &&
        source.parserConfig.seed === 'official-gmf-lineup';
      // GMF 갤러리가 만든 사진 소스는 같은 날 이어서 수집한다.
      if (!gmfImage && kstDay(source.createdAt) >= date) continue;
      // 실패한 소스도 다음 날 재시도한다. 당일 수동 실행 직후에는 중복 시도하지 않는다.
      if (
        source.status === 'broken' &&
        source.lastRunAt &&
        kstDay(source.lastRunAt) >= date
      )
        continue;
      if (gmfImage) {
        if (this.gmfQueuedSources.has(source.id)) continue;
        this.gmfQueuedSources.add(source.id);
        this.gmfImageQueue = this.gmfImageQueue
          .then(() => this.executeDueGmfImage(source, date))
          .catch(() => this.logger.error('GMF 공식 사진 예약 크롤 실패'))
          .finally(() => {
            this.gmfQueuedSources.delete(source.id);
          });
        continue;
      }
      if (source.kind === 'artist-image-discovery') {
        // Other scheduled runs are fire-and-forget. Defer discovery until their
        // image writes finish; the next minute tick retries without blocking.
        // A completed GMF source can be re-queued on every tick. Block only
        // sources still due today, including a failed run awaiting its one
        // allowed unscheduled retry.
        if (this.gmfQueuedSources.size > 0) {
          const queued = await this.dataSource.query<{ pending: boolean }[]>(
            `SELECT EXISTS (
               SELECT 1 FROM unnest($1::uuid[]) queued(id)
               WHERE NOT EXISTS (
                 SELECT 1 FROM crawl_runs run
                 WHERE run."sourceId" = queued.id
                   AND run."scheduledDate" = $2::date
               ) OR EXISTS (
                 SELECT 1 FROM crawl_runs failed
                 JOIN crawl_sources queued_source ON queued_source.id = queued.id
                 WHERE failed."sourceId" = queued.id
                   AND failed."scheduledDate" = $2::date
                   AND failed.result = 'failed'
                   AND failed.error IN ('PROCESS', 'IMAGE_FETCH', 'IMAGE_STORE')
                   AND queued_source."consecutiveFailures" = 1
               )
             ) AS pending`,
            [[...this.gmfQueuedSources], date],
          );
          if (queued[0]?.pending) continue;
        }
        const active = await this.dataSource.query<{ active: boolean }[]>(
          `SELECT EXISTS (
             SELECT 1 FROM crawl_runs run
             JOIN crawl_sources crawl_source ON crawl_source.id = run."sourceId"
             WHERE run.result = 'running'
               AND run."startedAt" >= NOW() - INTERVAL '15 minutes'
               AND crawl_source.kind <> 'artist-image-discovery'
           ) AS active`,
        );
        if (active[0]?.active) continue;
      }
      await this.failStaleManualRun(source.id);
      // 일별 유니크 키가 복수 프로세스에서 같은 소스의 중복 예약을 막는다.
      const insert = await this.runsRepo
        .createQueryBuilder()
        .insert()
        .values({
          sourceId: source.id,
          scheduledDate: date,
        })
        .orIgnore()
        .returning('*')
        .execute();
      let runId = insert.identifiers[0]?.id as string | undefined;
      if (!runId) {
        // 프로세스가 실행 도중 종료되면 유니크 키가 당일 재예약을 막는다.
        // 정상 수집의 네트워크 제한보다 긴 15분이 지난 실행만 원자적으로 회수한다.
        const reclaimed = await this.runsRepo
          .createQueryBuilder()
          .update()
          .set({ startedAt: new Date(), error: null, finishedAt: null })
          .where('"sourceId" = :sourceId', { sourceId: source.id })
          .andWhere('"scheduledDate" = :date', { date })
          .andWhere('result = :running', { running: 'running' })
          .andWhere('"startedAt" < :staleBefore', {
            staleBefore: new Date(Date.now() - 15 * 60_000),
          })
          .returning('id')
          .execute();
        runId = (reclaimed.raw as { id: string }[])[0]?.id;
      }
      if (!runId) continue;
      const run = await this.runsRepo.findOneByOrFail({ id: runId });
      if (
        source.kind === 'artist-gallery' &&
        [
          GMF_LINEUP_URL,
          WONDERLIVET_LINEUP_URL,
          PRUGIO_PORTRAIT_PAGE_URL,
        ].includes(source.url)
      ) {
        try {
          const verified = await this.execute(run, source);
          if (source.url === WONDERLIVET_LINEUP_URL)
            wonderlivetBundle = verified ?? null;
        } catch {
          this.logger.error('공식 갤러리 예약 크롤 실패');
        }
        const failed = run.result === 'failed';
        if (source.url === GMF_LINEUP_URL) gmfGalleryFailed = failed;
        else if (source.url === WONDERLIVET_LINEUP_URL)
          wonderlivetGalleryFailed = failed;
        if (!failed) {
          const newChildren = await this.sourcesRepo.findBy({
            kind: 'artist-image',
            url: source.url,
            enabled: true,
            status: In(['ok', 'broken']),
          });
          for (const child of newChildren) {
            if (listedIds.has(child.id)) continue;
            sources.push(child);
            listedIds.add(child.id);
          }
        }
      } else {
        void this.execute(
          run,
          source,
          source.kind === 'artist-image' &&
            source.url === WONDERLIVET_LINEUP_URL &&
            source.parserConfig.seed === 'official-wonderlivet-lineup'
            ? wonderlivetBundle
            : null,
        ).catch(() => this.logger.error('예약 크롤 실패'));
      }
    }
  }

  private async executeDueGmfImage(source: CrawlSource, date: string) {
    // 큐에서 기다리는 동안에는 실행 행을 만들지 않아 15분 중단 회수에 걸리지 않는다.
    const current = await this.sourcesRepo.findOneBy({ id: source.id });
    if (
      !current?.enabled ||
      !['ok', 'broken'].includes(current.status) ||
      current.kind !== 'artist-image' ||
      current.url !== GMF_LINEUP_URL ||
      current.parserConfig.seed !== 'official-gmf-lineup' ||
      (current.status === 'broken' &&
        current.lastRunAt &&
        kstDay(current.lastRunAt) >= date)
    )
      return;
    source = current;
    await this.failStaleManualRun(source.id);
    const insert = await this.runsRepo
      .createQueryBuilder()
      .insert()
      .values({ sourceId: source.id, scheduledDate: date })
      .orIgnore()
      .returning('*')
      .execute();
    let runId = insert.identifiers[0]?.id as string | undefined;
    if (!runId) {
      const reclaimed = await this.runsRepo
        .createQueryBuilder()
        .update()
        .set({ startedAt: new Date(), error: null, finishedAt: null })
        .where('"sourceId" = :sourceId', { sourceId: source.id })
        .andWhere('"scheduledDate" = :date', { date })
        .andWhere('result = :running', { running: 'running' })
        .andWhere('"startedAt" < :staleBefore', {
          staleBefore: new Date(Date.now() - 15 * 60_000),
        })
        .returning('id')
        .execute();
      runId = (reclaimed.raw as { id: string }[])[0]?.id;
    }
    if (!runId && source.consecutiveFailures === 1) {
      // 첫 실패 기록을 보존하고 별도의 실행으로 한 번만 재시도한다.
      const failed = await this.runsRepo.findOneBy({
        sourceId: source.id,
        scheduledDate: date,
        result: 'failed',
        error: In(['PROCESS', 'IMAGE_FETCH', 'IMAGE_STORE']),
      });
      if (
        failed?.finishedAt &&
        failed.finishedAt.getTime() < Date.now() - 60_000
      ) {
        const retried = await this.runsRepo
          .createQueryBuilder()
          .insert()
          .values({ sourceId: source.id })
          .orIgnore()
          .returning('*')
          .execute();
        runId = retried.identifiers[0]?.id as string | undefined;
      }
    }
    if (!runId) return;
    const run = await this.runsRepo.findOneByOrFail({ id: runId });
    await this.execute(run, source);
  }

  private async failStaleManualRun(sourceId: string) {
    // 수동 실행 중 프로세스가 종료돼도 이후 예약 실행을 영구 차단하지 않는다.
    await this.runsRepo
      .createQueryBuilder()
      .update()
      .set({
        result: 'failed',
        finishedAt: new Date(),
        error: '실행 중 프로세스가 종료되거나 시간 제한을 초과했습니다.',
      })
      .where('"sourceId" = :sourceId', { sourceId })
      .andWhere('"scheduledDate" IS NULL')
      .andWhere('result = :running', { running: 'running' })
      .andWhere('"startedAt" < :staleBefore', {
        staleBefore: new Date(Date.now() - 15 * 60_000),
      })
      .execute();
  }

  private async execute(
    run: CrawlRun,
    source: CrawlSource,
    verifiedWonderlivetBundle?: { body: string; snapshotUrl: string } | null,
  ): Promise<{ body: string; snapshotUrl: string } | void> {
    let phase =
      source.kind === 'artist-image' && source.url === GMF_LINEUP_URL
        ? 'GMF_VERIFY'
        : 'ROBOTS';
    let locationParserCompleted = false;
    try {
      if (source.kind === 'artist-image-discovery') {
        phase = 'COMMONS_DISCOVERY';
        // The fixed Wikimedia Core REST gateway has no robots disallow rule; its
        // robots.txt redirects to API docs. Commons on-site /w/api.php is forbidden.
        await this.executeCommonsDiscovery(run, source);
        return;
      }
      if (
        source.kind === 'artist-image' &&
        source.parserConfig.seed === 'commons-approved-profile'
      ) {
        phase = 'COMMONS_RIGHTS';
        await this.executeApprovedCommonsImage(run, source);
        return;
      }
      const verifiedGmfImage =
        source.kind === 'artist-image' &&
        source.url === GMF_LINEUP_URL &&
        source.parserConfig.seed === 'official-gmf-lineup'
          ? await this.gmfVerifiedImage(source)
          : null;
      if (!verifiedGmfImage) await this.checkRobots(source.url);
      phase = 'FETCH';
      if (source.kind === 'discovery' && source.url === NOL_WORLD_SITEMAP) {
        await this.discoverNolWorldProducts(run, source);
        return;
      }
      if (source.parser === 'image-ocr') {
        const config = timetableSourceConfig(source.parserConfig);
        const imageUrl = checkedUrl(source.url);
        const response = await this.limitedGetImage(imageUrl);
        run.httpStatus = response.status;
        if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
        const parserHash = createHash('sha256')
          .update('timetable-image-ocr:v1')
          .update(JSON.stringify(config))
          .digest('hex');
        const imageHash = createHash('sha256')
          .update(response.body)
          .digest('hex');
        run.contentHash = createHash('sha256')
          .update(imageHash)
          .update(parserHash)
          .digest('hex');
        const previous = await this.runsRepo
          .createQueryBuilder('run')
          .where(
            'run.sourceId = :sourceId AND run.id != :id AND run.result != :failed',
            { sourceId: source.id, id: run.id, failed: 'failed' },
          )
          .orderBy('run.startedAt', 'DESC')
          .getOne();
        if (previous?.contentHash === run.contentHash) {
          run.result = 'unchanged';
          source.status = 'ok';
          return;
        }
        phase = 'IMAGE';
        const saved = await this.captureImages(
          source,
          run,
          [imageUrl],
          new Map([[imageUrl.toString(), response]]),
        );
        const imageId = /\/images\/([0-9a-f-]+)$/.exec(saved[0] ?? '')?.[1];
        if (!imageId)
          throw new Error('시간표 원본 이미지를 저장하지 못했습니다.');
        phase = 'OCR';
        const candidates = await extractTimetableImageCandidates(
          response.body,
          {
            date: config.date,
            columns: config.columns,
          },
        );
        if (!candidates.length || candidates.length > config.expectedRows)
          throw new Error(
            '공식 시간표의 OCR 후보 수가 허용 범위를 벗어났습니다.',
          );
        const stageNames = new Map(
          config.columns.map((column) => [column.stageId, column.stageName]),
        );
        const sets = candidates.map((candidate) => ({
          artist: candidate.artistText ?? '',
          date: config.date,
          stageName: stageNames.get(candidate.stageId) ?? '',
          startsAt: candidate.startsAt,
          endsAt: candidate.endsAt,
        }));
        const revision = await this.timetableRevisions.stageCandidate({
          sourceId: source.id,
          runId: run.id,
          festivalSourceUrl: config.festivalSourceUrl,
          sourceUrl: config.sourcePageUrl,
          imageId,
          contentHash: imageHash,
          parserHash,
          sets,
        });
        run.result = revision.runId === run.id ? 'proposed' : 'nochange-parsed';
        source.lastChangedAt = new Date();
        source.status = 'ok';
        return;
      }
      const reusedWonderlivetBundle =
        verifiedWonderlivetBundle &&
        source.kind === 'artist-image' &&
        source.url === WONDERLIVET_LINEUP_URL &&
        source.parserConfig.seed === 'official-wonderlivet-lineup'
          ? verifiedWonderlivetBundle
          : null;
      const response = reusedWonderlivetBundle
        ? { status: 200, body: reusedWonderlivetBundle.body }
        : verifiedGmfImage
          ? {
              status: 200,
              body: JSON.stringify({
                artistName: source.parserConfig.artistName,
                imageUrl: verifiedGmfImage.href,
              }),
            }
          : await this.getListing(source);
      run.httpStatus =
        verifiedGmfImage || reusedWonderlivetBundle ? null : response.status;
      if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
      phase = 'PROCESS';
      run.contentHash = createHash('sha256')
        .update(response.body)
        // Parser behavior is part of the snapshot identity. A parser release
        // must reprocess unchanged ticket pages instead of skipping them.
        .update(
          source.parser === 'ticket-list'
            ? source.url.startsWith(
                'https://ticket.yes24.com/New/Genre/Ajax/GenreList_Data.aspx',
              )
              ? 'ticket-list:v4'
              : source.url === WONDERLIVET_LINK_PAGE
                ? 'ticket-list:v4'
                : source.url ===
                    'https://ticket.yes24.com/English/Genre/Concert'
                  ? 'ticket-list:v4'
                  : /^https:\/\/(?:www\.)?mintpaper\.co\.kr\/(?:posts\/(?:4819|4870)|festivals\/178\/notice\/4870)(?:[?#]|$)/.test(
                        source.url,
                      )
                    ? 'ticket-list:v4'
                    : /^https:\/\/ticket\.yes24\.com\/(?:English\/)?Perf\/\d+$/.test(
                          source.url,
                        )
                      ? 'ticket-list:v4'
                      : source.url.startsWith(
                            'https://ticket.melon.com/search/index.htm?',
                          ) ||
                          // v4: artist photos use the high-resolution Melon original.
                          /^https:\/\/ticket\.melon\.com\/performance\/index\.htm\?prodId=\d+$/.test(
                            source.url,
                          )
                        ? 'ticket-list:v4'
                        : source.url.startsWith(
                              'https://nol.yanolja.com/ticket',
                            ) ||
                            source.url.startsWith('https://world.nol.com/en/')
                          ? 'ticket-list:v5'
                          : source.url === 'https://xmfestival.com/notice'
                            ? 'ticket-list:v4'
                            : 'ticket-list:v3'
            : '',
        )
        // 대조한 출연진을 고치면 페이지가 그대로여도 다시 처리한다.
        .update(officialLineup(source.url).join('\n'))
        .digest('hex');
      if (reusedWonderlivetBundle) {
        run.snapshotUrl = reusedWonderlivetBundle.snapshotUrl;
      } else {
        const objectKey = `crawl/snapshots/${randomUUID()}.txt`;
        await this.imageStorage.saveCrawlSnapshot(
          objectKey,
          Buffer.from(response.body, 'utf8'),
        );
        const snapshot = await this.snapshotsRepo.save(
          this.snapshotsRepo.create({
            runId: run.id,
            objectKey,
            expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
          }),
        );
        run.snapshotUrl = `/api/v1/admin/crawl/snapshots/${snapshot.id}`;
      }
      if (source.kind === 'artist-gallery') {
        phase = 'PARSE';
        const config = artistGalleryConfig(source.url, source.parserConfig);
        if (source.url === PRUGIO_PORTRAIT_PAGE_URL) {
          const collected = await this.collectPrugioPortraits(response.body);
          run.contentHash = createHash('sha256')
            .update(run.contentHash)
            .update(collected.url.href)
            .update(
              collected.portraits.map((entry) => entry.artistName).join('|'),
            )
            .digest('hex');
          phase = 'IMAGE';
          await this.savePrugioPortraits(source, run, collected);
          run.result = 'nochange-parsed';
          source.lastChangedAt = new Date();
          source.status = 'ok';
          return;
        }
        if (source.url === GMF_LINEUP_URL) {
          const entries = parseGmfLineup(
            response.body,
            await this.gmfNotice(source),
          );
          const rows = await this.dataSource.query<
            { id: string; artistName: string }[]
          >(
            `SELECT id, "parserConfig"->>'artistName' AS "artistName"
             FROM crawl_sources WHERE kind = 'artist-image' AND url = $1::text
               AND "parserConfig"->>'festivalSourceUrl' = $2::text
               AND "parserConfig"->>'seed' = 'official-gmf-lineup'`,
            [source.url, config.festivalSourceUrl],
          );
          const owners = new Map<string, { id: string; artistName: string }>();
          for (const row of rows) {
            const key = normalizeArtistName(row.artistName);
            if (owners.has(key))
              throw new Error('GMF 기존 출연진 이미지 소스가 중복됩니다.');
            owners.set(key, row);
          }
          const seenIds: string[] = [];
          for (const entry of entries) {
            const imageHint = entry.imageUrl.pathname;
            const existing = owners.get(normalizeArtistName(entry.artistName));
            if (existing) {
              seenIds.push(existing.id);
              await this.dataSource.query(
                `UPDATE crawl_sources SET
                   "parserConfig" = ("parserConfig" - 'disabledBy') ||
                     jsonb_build_object('artistName', $2::text, 'imageHint', $3::text,
                       'previousImageHint', COALESCE("parserConfig"->>'previousImageHint',
                         "parserConfig"->>'imageHint')),
                   enabled = CASE WHEN "parserConfig"->>'disabledBy' = 'official-lineup'
                     THEN true ELSE enabled END,
                   status = CASE WHEN "parserConfig"->>'disabledBy' = 'official-lineup'
                     THEN 'ok' ELSE status END,
                   "updatedAt" = now()
                 WHERE id = $1::uuid AND kind = 'artist-image'
                   AND url = $4::text
                   AND "parserConfig"->>'seed' = 'official-gmf-lineup'`,
                [existing.id, entry.artistName, imageHint, source.url],
              );
              continue;
            }
            await this.dataSource.query(
              `INSERT INTO crawl_sources (kind, url, parser, "parserConfig", "createdAt")
               SELECT 'artist-image', $1::text, 'html-text',
                 jsonb_build_object('seed', 'official-gmf-lineup',
                   'festivalSourceUrl', $2::text, 'artistName', $3::text,
                   'imageHint', $4::text), now() - interval '1 day'
               WHERE NOT EXISTS (
                 SELECT 1 FROM crawl_sources WHERE kind = 'artist-image' AND url = $1::text
                   AND "parserConfig"->>'festivalSourceUrl' = $2::text
                   AND "parserConfig"->>'artistName' = $3::text
               )`,
              [
                source.url,
                config.festivalSourceUrl,
                entry.artistName,
                imageHint,
              ],
            );
          }
          await this.dataSource.query(
            `UPDATE crawl_sources SET enabled = false, status = 'disabled',
               "parserConfig" = "parserConfig" || jsonb_build_object('disabledBy', 'official-lineup'),
               "updatedAt" = now()
             WHERE kind = 'artist-image' AND url = $1::text
               AND "parserConfig"->>'festivalSourceUrl' = $2::text
               AND "parserConfig"->>'seed' = 'official-gmf-lineup'
               AND enabled = true AND id = ANY($4::uuid[])
               AND NOT (id = ANY($3::uuid[]))`,
            [
              source.url,
              config.festivalSourceUrl,
              seenIds,
              rows.map((row) => row.id),
            ],
          );
          await this.dataSource.query(
            `UPDATE crawl_sources SET "parserConfig" = "parserConfig" ||
               jsonb_build_object('verifiedDate', $2::text,
                 'verifiedRunId', $3::text, 'verifiedEntries', $4::text),
               "updatedAt" = now()
             WHERE id = $1::uuid AND kind = 'artist-gallery'
               AND url = $5::text
               AND "parserConfig"->>'seed' = 'gmf-official-lineup'`,
            [
              source.id,
              kstDay(),
              run.id,
              JSON.stringify(
                entries.map((entry) => ({
                  artistName: entry.artistName,
                  imageUrl: entry.imageUrl.href,
                })),
              ),
              source.url,
            ],
          );
          run.result = 'nochange-parsed';
          source.lastChangedAt = new Date();
          source.status = 'ok';
          return;
        }
        if (source.url === WONDERLIVET_LINEUP_URL) {
          const entries = parseWonderlivetBundleLineup(response.body);
          const rows = await this.dataSource.query<
            { id: string; artistName: string }[]
          >(
            `SELECT id, "parserConfig"->>'artistName' AS "artistName"
             FROM crawl_sources WHERE kind = 'artist-image' AND url = $1::text
               AND "parserConfig"->>'festivalSourceUrl' = $2::text
               AND "parserConfig"->>'seed' = 'official-wonderlivet-lineup'`,
            [source.url, config.festivalSourceUrl],
          );
          const owners = new Map<string, { id: string; artistName: string }>();
          for (const row of rows) {
            const key = normalizeArtistName(row.artistName);
            if (owners.has(key))
              throw new Error('공식 라인업의 기존 출연진 소스가 중복됩니다.');
            owners.set(key, row);
          }
          const seenIds: string[] = [];
          for (const entry of entries) {
            const imageHint = entry.imageUrl.pathname;
            const existing = owners.get(normalizeArtistName(entry.artistName));
            if (existing) {
              seenIds.push(existing.id);
              await this.dataSource.query(
                `UPDATE crawl_sources SET
                   "parserConfig" = ("parserConfig" - 'disabledBy') ||
                     jsonb_build_object('artistName', $2::text, 'imageHint', $3::text,
                       'previousImageHint', COALESCE("parserConfig"->>'previousImageHint',
                         "parserConfig"->>'imageHint')),
                   enabled = CASE WHEN "parserConfig"->>'disabledBy' = 'official-lineup'
                     THEN true ELSE enabled END,
                   status = CASE WHEN "parserConfig"->>'disabledBy' = 'official-lineup'
                     THEN 'ok' ELSE status END,
                   "updatedAt" = now()
                 WHERE id = $1::uuid AND kind = 'artist-image'
                   AND url = $4::text
                   AND "parserConfig"->>'seed' = 'official-wonderlivet-lineup'`,
                [existing.id, entry.artistName, imageHint, source.url],
              );
              continue;
            }
            await this.dataSource.query(
              `INSERT INTO crawl_sources (kind, url, parser, "parserConfig", "createdAt")
               SELECT 'artist-image', $1::text, 'html-text',
                 jsonb_build_object('seed', 'official-wonderlivet-lineup',
                   'festivalSourceUrl', $2::text, 'artistName', $3::text,
                   'imageHint', $4::text), now() - interval '1 day'
               WHERE NOT EXISTS (
                 SELECT 1 FROM crawl_sources WHERE kind = 'artist-image' AND url = $1::text
                   AND "parserConfig"->>'festivalSourceUrl' = $2::text
                   AND "parserConfig"->>'artistName' = $3::text
               )`,
              [
                source.url,
                config.festivalSourceUrl,
                entry.artistName,
                imageHint,
              ],
            );
          }
          await this.dataSource.query(
            `UPDATE crawl_sources SET enabled = false, status = 'disabled',
               "parserConfig" = "parserConfig" || jsonb_build_object('disabledBy', 'official-lineup'),
               "updatedAt" = now()
             WHERE kind = 'artist-image' AND url = $1::text
               AND "parserConfig"->>'festivalSourceUrl' = $2::text
               AND "parserConfig"->>'seed' = 'official-wonderlivet-lineup'
               AND enabled = true AND id = ANY($4::uuid[])
               AND NOT (id = ANY($3::uuid[]))`,
            [
              source.url,
              config.festivalSourceUrl,
              seenIds,
              rows.map((row) => row.id),
            ],
          );
          run.result = 'nochange-parsed';
          source.lastChangedAt = new Date();
          source.status = 'ok';
          return { body: response.body, snapshotUrl: run.snapshotUrl };
        }
        const officialTicketLink = [
          ...response.body.matchAll(/<a\b[^>]*\bhref=["']([^"']+)["']/gi),
        ].some((link) => {
          try {
            return (
              checkedUrl(link[1].replace(/&amp;/gi, '&')).toString() ===
              config.festivalSourceUrl
            );
          } catch {
            return false;
          }
        });
        if (!officialTicketLink)
          throw new Error('공식 갤러리에서 연결된 공연을 확인하지 못했습니다.');
        await this.checkRobots('https://xmfestival.com/ajax/get_modal_menu.cm');
        const entries = await crawlArtistGallery(response.body, source.url);
        if (!entries.length)
          throw new Error('공식 출연진을 확인하지 못했습니다.');
        const names = new Set(entries.map((entry) => entry.artistName));
        if (names.size !== entries.length)
          throw new Error('공식 갤러리에 중복 출연진 이름이 있습니다.');
        run.contentHash = createHash('sha256')
          .update(JSON.stringify(entries))
          .digest('hex');
        for (const entry of entries) {
          const imageHint = entry.imageUrl.pathname.replace(
            /^\/thumbnail\//,
            '',
          );
          if (imageHint === entry.imageUrl.pathname)
            throw new Error('공식 이미지 경로가 올바르지 않습니다.');
          const updated = await this.dataSource.query<
            [{ id: string }[], number]
          >(
            `UPDATE crawl_sources SET
               "parserConfig" = "parserConfig" || jsonb_build_object(
                 'imageHint', $4::text, 'officialSiteKeys', $5::jsonb),
               enabled = true, status = 'ok', "updatedAt" = now()
             WHERE kind = 'artist-image' AND url = $1::text
               AND "parserConfig"->>'festivalSourceUrl' = $2::text
               AND "parserConfig"->>'artistName' = $3::text
               AND "parserConfig"->>'seed' = 'official-artist-gallery'
             RETURNING id`,
            [
              source.url,
              config.festivalSourceUrl,
              entry.artistName,
              imageHint,
              JSON.stringify(entry.officialSiteKeys),
            ],
          );
          if (updated[1] > 0) continue;
          await this.dataSource.query(
            `INSERT INTO crawl_sources (kind, url, parser, "parserConfig", "createdAt")
             SELECT 'artist-image', $1::text, 'html-text',
               jsonb_build_object('seed', 'official-artist-gallery',
                 'festivalSourceUrl', $2::text, 'artistName', $3::text,
                 'imageHint', $4::text, 'officialSiteKeys', $5::jsonb),
               now() - interval '1 day'
             WHERE NOT EXISTS (
               SELECT 1 FROM crawl_sources WHERE kind = 'artist-image' AND url = $1::text
                 AND "parserConfig"->>'festivalSourceUrl' = $2::text
                 AND "parserConfig"->>'artistName' = $3::text
             )`,
            [
              source.url,
              config.festivalSourceUrl,
              entry.artistName,
              imageHint,
              JSON.stringify(entry.officialSiteKeys),
            ],
          );
        }
        await this.dataSource.query(
          `UPDATE crawl_sources SET enabled = false, status = 'disabled',
             "updatedAt" = now()
           WHERE kind = 'artist-image' AND url = $1::text
             AND "parserConfig"->>'festivalSourceUrl' = $2::text
             AND "parserConfig"->>'seed' = 'official-artist-gallery'
             AND NOT ("parserConfig"->>'artistName' = ANY($3::text[]))`,
          [source.url, config.festivalSourceUrl, [...names]],
        );
        try {
          await this.syncXmfGalleryAliases(config.festivalSourceUrl);
        } catch (error) {
          this.logger.warn(
            `XMF 갤러리 사진을 저장했지만 공식 공지 별칭을 확인하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        run.result = 'nochange-parsed';
        source.lastChangedAt = new Date();
        source.status = 'ok';
        return;
      }
      if (
        source.kind === 'artist-image' &&
        source.url === PRUGIO_PORTRAIT_PAGE_URL &&
        source.parserConfig.seed === PRUGIO_PORTRAIT_SEED
      ) {
        phase = 'PARSE';
        if (!prugioPortraitConfig(source.url, source.parserConfig, true))
          throw new Error('푸르지오 공식 사진 소스 설정이 바뀌었습니다.');
        const collected = await this.collectPrugioPortraits(response.body);
        const portrait = collected.portraits.find(
          (entry) => entry.artistName === source.parserConfig.artistName,
        );
        if (!portrait)
          throw new Error('푸르지오 공식 출연진 사진을 확인하지 못했습니다.');
        phase = 'IMAGE';
        const stored = await this.captureImages(
          source,
          run,
          [collected.url],
          new Map([
            [
              collected.url.href,
              {
                status: 200,
                body: portrait.body,
                contentType: 'image/jpeg',
              },
            ],
          ]),
        );
        if (stored.length !== 1)
          throw new Error('푸르지오 공식 사진을 저장하지 못했습니다.');
        run.result = 'nochange-parsed';
        source.lastChangedAt = new Date();
        source.status = 'ok';
        return;
      }
      const profileImage =
        source.kind === 'artist-image'
          ? source.parserConfig.seed === 'official-gmf-lineup' &&
            source.url === GMF_LINEUP_URL
            ? verifiedGmfImage
            : source.parserConfig.seed === SOHYANG_COMMONS_SEED
              ? sohyangCommonsImageUrl(
                  response.body,
                  source.url,
                  source.parserConfig,
                )
              : source.parserConfig.seed === PRUGIO_PROFILE_SEED
                ? prugioProfileImageUrl(
                    response.body,
                    source.url,
                    source.parserConfig,
                  )
                : source.parserConfig.seed === CDF_LOW_HIGH_LOW_PROFILE_SEED
                  ? cdfLowHighLowProfileImageUrl(
                      response.body,
                      source.url,
                      source.parserConfig,
                    )
                  : source.parserConfig.seed === FESTIVAL_PROFILE_SEED
                    ? festivalProfileImageUrl(
                        response.body,
                        source.url,
                        source.parserConfig,
                      )
                    : source.parserConfig.seed ===
                        ADDITIONAL_FESTIVAL_PROFILE_SEED
                      ? additionalFestivalProfileImageUrl(
                          response.body,
                          source.url,
                          source.parserConfig,
                        )
                      : source.parserConfig.seed === WONDERLIVET_PROFILE_SEED
                        ? wonderlivetProfileImageUrl(
                            response.body,
                            source.url,
                            source.parserConfig,
                          )
                        : source.parserConfig.seed === CDF_PROFILE_SEED
                          ? cdfProfileImageUrl(
                              response.body,
                              source.url,
                              source.parserConfig,
                            )
                          : source.parserConfig.seed === DRDR_PROFILE_SEED
                            ? drdrProfileImageUrl(
                                response.body,
                                source.url,
                                source.parserConfig,
                              )
                            : source.parserConfig.seed ===
                                  'official-wonderlivet-lineup' &&
                                source.url === WONDERLIVET_LINEUP_URL
                              ? (parseWonderlivetBundleLineup(
                                  response.body,
                                ).find(
                                  (entry) =>
                                    entry.artistName ===
                                      source.parserConfig.artistName &&
                                    entry.imageUrl.pathname ===
                                      source.parserConfig.imageHint,
                                )?.imageUrl ?? null)
                              : artistProfileImageUrl(
                                  response.body,
                                  source.url,
                                  source.parserConfig.imageHint,
                                )
          : null;
      if (source.kind === 'artist-image' && !profileImage) {
        if (source.parserConfig.seed === SOHYANG_COMMONS_SEED)
          run.error = 'COMMONS_RIGHTS';
        throw new Error('프로필 이미지가 공식 페이지에서 확인되지 않았습니다.');
      }
      if (source.kind === 'artist-image' && source.url === GMF_LINEUP_URL)
        phase = 'IMAGE';
      const imageUrls = await this.captureImages(
        source,
        run,
        source.kind === 'discovery' &&
          source.url === PRUGIO_LINEUP_URL &&
          source.parserConfig.seed === PRUGIO_LINEUP_SEED
          ? []
          : profileImage
            ? [profileImage]
            : discoverImageUrls(response.body, source.url),
      );
      if (source.kind === 'artist-image' && !imageUrls.length)
        throw new Error('프로필 이미지를 저장하지 못했습니다.');
      if (
        source.kind === 'artist-image' &&
        profileImage &&
        ['official-wonderlivet-lineup', 'official-gmf-lineup'].includes(
          source.parserConfig.seed,
        )
      )
        await this.dataSource.query(
          `UPDATE crawl_sources SET "parserConfig" = "parserConfig" - 'previousImageHint',
             "updatedAt" = now()
           WHERE id = $1::uuid AND kind = 'artist-image'
             AND "parserConfig"->>'seed' = $2::text
             AND "parserConfig"->>'imageHint' = $3::text`,
          [source.id, source.parserConfig.seed, profileImage.pathname],
        );
      const previous = await this.runsRepo
        .createQueryBuilder('run')
        .where(
          'run.sourceId = :sourceId AND run.id != :id AND run.result != :failed',
          { sourceId: source.id, id: run.id, failed: 'failed' },
        )
        .orderBy('run.startedAt', 'DESC')
        .getOne();
      if (
        source.kind === 'discovery' &&
        source.parser === 'ticket-list' &&
        /^https:\/\/world\.nol\.com\/en\/ticket\/products\/\d+$/.test(
          source.url,
        )
      ) {
        run.lineupEvidence = await collectNolWorldLineupEvidence(
          response.body,
          source.url,
          previous?.lineupEvidence ?? null,
          {
            checkRobots: (url) => this.checkRobots(url),
            getImage: (url) =>
              this.withHostLock(url, () =>
                safeGetBytes(
                  url,
                  'image/jpeg,image/png,image/webp',
                  MAX_NOL_LINEUP_IMAGE_BYTES,
                ),
              ),
          },
        );
      }
      await this.syncXmfArtistAliases(source, response.body);
      const officialTicketLinks =
        source.url === 'https://www.mintpaper.co.kr/posts/4821' ||
        source.url === WONDERLIVET_LINK_PAGE;
      let officialParsed: unknown = null;
      if (officialTicketLinks) {
        phase = 'PARSE';
        officialParsed = await parseCrawl(source, response.body);
        if (source.url === WONDERLIVET_LINK_PAGE)
          await this.reconcileWonderlivetTicketLink(
            source,
            officialParsed,
            run.id,
          );
        else await this.reconcileOfficialTicketLinks(source, officialParsed);
      }
      const melonLocationSource =
        source.kind === 'discovery' &&
        source.parser === 'ticket-list' &&
        /^https:\/\/ticket\.melon\.com\/performance\/index\.htm\?prodId=\d+$/.test(
          source.url,
        );
      const needsLocationReparse =
        melonLocationSource &&
        source.parserConfig.locationParserVersion !== '1';
      if (source.kind === 'artist-image') {
        run.result =
          previous?.contentHash === run.contentHash
            ? 'unchanged'
            : 'nochange-parsed';
        if (run.result !== 'unchanged') source.lastChangedAt = new Date();
      } else if (
        run.lineupEvidence &&
        previous?.contentHash === run.contentHash &&
        !isDeepStrictEqual(previous?.lineupEvidence ?? null, run.lineupEvidence)
      ) {
        // Changed private OCR evidence must not reopen a public festival proposal.
        run.result = 'nochange-parsed';
      } else if (
        previous?.contentHash === run.contentHash &&
        isDeepStrictEqual(
          previous?.lineupEvidence ?? null,
          run.lineupEvidence ?? null,
        ) &&
        !(
          source.kind === 'discovery' &&
          source.parser === 'ticket-list' &&
          source.parserConfig.seed === WONDERLIVET_DETAIL_SEED &&
          source.parserConfig.festivalSourceUrl === WONDERLIVET_FESTIVAL_URL
        ) &&
        !needsLocationReparse
      ) {
        run.result = 'unchanged';
      } else {
        phase = 'PARSE';
        const parsed =
          officialParsed ?? (await parseCrawl(source, response.body));
        if (
          source.url === 'https://mintpaper.co.kr/festivals' &&
          Array.isArray(parsed)
        ) {
          for (const item of parsed as unknown[]) {
            if (
              !item ||
              typeof item !== 'object' ||
              !('url' in item) ||
              typeof item.url !== 'string' ||
              !/^https:\/\/mintpaper\.co\.kr\/festivals\/\d+$/.test(item.url)
            )
              continue;
            await this.dataSource.query(
              `INSERT INTO crawl_sources ("kind", "url", "parser", "parserConfig", "createdAt")
               SELECT 'discovery', $1::varchar, 'ticket-list', '{"seed":"mintpaper-detail"}', now() - interval '1 day'
               WHERE NOT EXISTS (SELECT 1 FROM crawl_sources WHERE "url" = $1)`,
              [item.url],
            );
          }
        }
        if (
          !officialTicketLinks &&
          source.kind === 'discovery' &&
          Array.isArray(parsed)
        ) {
          for (const item of parsed.slice(0, 100) as unknown[]) {
            if (!item || typeof item !== 'object' || !('url' in item)) continue;
            const url = item.url;
            if (
              typeof url !== 'string' ||
              url === source.url ||
              (!/^https:\/\/ticket\.melon\.com\/performance\/index\.htm\?prodId=\d+$/.test(
                url,
              ) &&
                !/^https:\/\/ticket\.yes24\.com\/(?:English\/)?Perf\/\d+$/.test(
                  url,
                ) &&
                !/^https:\/\/(?:nol\.yanolja\.com\/ticket|world\.nol\.com\/en\/ticket)\/products\/\d+$/.test(
                  url,
                ))
            )
              continue;
            await this.dataSource.query(
              `INSERT INTO crawl_sources ("kind", "url", "parser", "parserConfig", "createdAt")
               SELECT 'discovery', $1::varchar, 'ticket-list', '{"seed":"ticket-detail"}', now() - interval '1 day'
               WHERE NOT EXISTS (SELECT 1 FROM crawl_sources WHERE "url" = $1)`,
              [url],
            );
          }
        }
        const candidate = officialTicketLinks
          ? { kind: 'festival.new' as const, items: [] }
          : await this.proposalItems(source, parsed);
        if (candidate.items.length) {
          const proposal = await this.proposalsRepo.save(
            this.proposalsRepo.create({
              festivalId: candidate.festivalId ?? source.festivalId,
              sourceId: source.id,
              runId: run.id,
              kind: candidate.kind,
              status: 'open',
              confidence: 1,
              items: candidate.items,
              evidence: {
                snapshotUrl: run.snapshotUrl,
                excerpt: plainText(response.body).slice(0, 500),
                imageUrls,
              },
            }),
          );
          run.proposalId = proposal.id;
          run.result = 'proposed';
        } else {
          run.result = 'nochange-parsed';
          if (
            source.parserConfig.seed === WONDERLIVET_DETAIL_SEED &&
            'matchedProposalId' in candidate
          )
            run.proposalId = candidate.matchedProposalId ?? null;
        }
        if (previous?.contentHash !== run.contentHash)
          source.lastChangedAt = new Date();
        locationParserCompleted = melonLocationSource;
      }
      source.consecutiveFailures = 0;
      source.status = 'ok';
    } catch (error) {
      run.result = 'failed';
      if (
        source.parserConfig.seed === 'commons-approved-profile' &&
        error instanceof Error &&
        [
          'COMMONS_RIGHTS_MISMATCH',
          'COMMONS_ORIGINAL_CHANGED',
          'COMMONS_IMAGE_CHANGED',
          'APPROVED_ORIGINAL_CHANGED',
          'COMMONS_OFFICIAL_SOURCE_UNLINKED',
          'COMMONS_FILE_REMOVED',
        ].includes(error.message)
      ) {
        run.error = error.message;
        await this.revokeChangedApprovedCommonsImage(source.id, error.message);
      }
      run.error ??=
        run.httpStatus && run.httpStatus !== 200
          ? `HTTP_${run.httpStatus}`
          : error instanceof Error &&
              error.message === '요청 시간이 초과되었습니다.'
            ? 'TIMEOUT'
            : phase;
      // 승인 Commons 사진은 단계 코드만으로 원인을 알 수 없어 세부 코드를 함께 남긴다.
      const detail =
        source.parserConfig.seed === 'commons-approved-profile' &&
        error instanceof Error &&
        /^(?:COMMONS_[A-Z_]+|APPROVED_ORIGINAL_CHANGED|HTTP \d{3})$/.test(
          error.message,
        )
          ? error.message.replace(' ', '_')
          : null;
      this.logger.warn(
        `크롤 처리 실패: source=${source.id}, run=${run.id}, code=${run.error}${
          detail && detail !== run.error ? `, detail=${detail}` : ''
        }`,
      );
      if (run.error === 'HTTP_403') {
        try {
          await this.syncXmfAliasesFromRecentSnapshot(source);
        } catch {
          this.logger.warn(
            `XMF 공식 공지 스냅샷 별칭 복구 실패: source=${source.id}`,
          );
        }
      }
      source.consecutiveFailures += 1;
      if (source.consecutiveFailures >= 3) source.status = 'broken';
    } finally {
      if (
        run.result !== 'failed' &&
        run.lineupEvidence?.some((entry) => entry.status === 'failed')
      )
        run.error = 'LINEUP_EVIDENCE_PARTIAL';
      run.finishedAt = new Date();
      source.lastRunAt = run.finishedAt;
      await this.runsRepo.save(run);
      // 실행 중 관리자가 URL/설정을 바꿨더라도 오래된 source 객체로 덮지 않는다.
      const updated = await this.dataSource.query<
        [{ consecutiveFailures: number }[], number]
      >(
        `UPDATE crawl_sources SET
        "lastRunAt" = $1, "lastChangedAt" = COALESCE($2, "lastChangedAt"),
        "status" = CASE WHEN "enabled" = false THEN 'disabled'
          WHEN $3::boolean AND "consecutiveFailures" >= 2 THEN 'broken' ELSE 'ok' END,
        "consecutiveFailures" = CASE WHEN $3::boolean THEN "consecutiveFailures" + 1 ELSE 0 END,
        "parserConfig" = CASE WHEN $5::boolean AND "url" = $6::text
          AND "kind" = 'discovery' AND "parser" = 'ticket-list'
          THEN jsonb_set("parserConfig", '{locationParserVersion}', to_jsonb('1'::text), true)
          ELSE "parserConfig" END,
        "updatedAt" = now() WHERE "id" = $4 RETURNING "consecutiveFailures"`,
        [
          source.lastRunAt,
          source.lastChangedAt,
          run.result === 'failed',
          source.id,
          locationParserCompleted && run.result !== 'failed',
          source.url,
        ],
      );
      if (locationParserCompleted && run.result !== 'failed')
        source.parserConfig.locationParserVersion = '1';
      if (['unchanged', 'proposed', 'nochange-parsed'].includes(run.result))
        this.autoPublish.requestAfterCrawl();
      if (
        run.result === 'failed' &&
        Number(updated[0]?.[0]?.consecutiveFailures) === 3
      ) {
        await this.alerts.recordThresholdFailure(
          source.id,
          run.id,
          run.error ?? '수집 실패',
        );
      }
    }
  }

  private async executeCommonsDiscovery(run: CrawlRun, source: CrawlSource) {
    const pinned = this.pinnedCommonsTargets.get(run.id);
    // 정기 소스는 하루 회전만, 지정 소스는 지정 대상만 검색한다.
    if (
      pinned
        ? !validCommonsDiscoverySource(source, COMMONS_PINNED_DISCOVERY_SEED)
        : !validCommonsDiscoverySource(source)
    )
      throw new Error('INVALID_COMMONS_SOURCE');
    const missing = await this.publicFestivals.missingArtistImages();
    const { selected, deferredCount: deferredByCount } = pinned
      ? { selected: pinned, deferredCount: 0 }
      : dailyCommonsTargets(missing, run.scheduledDate ?? kstDay());
    const targets: CommonsDiscoveryTarget[] = [];
    const deadline = Date.now() + 10 * 60_000;
    for (const target of selected) {
      if (Date.now() >= deadline) break;
      targets.push(await this.searchCommonsTarget(target));
    }
    const evidence: CommonsDiscoveryEvidence = {
      totalMissing: missing.length,
      deferredCount: deferredByCount + selected.length - targets.length,
      targets,
    };
    run.artistImageEvidence = evidence;
    run.contentHash = createHash('sha256')
      .update(JSON.stringify(evidence))
      .digest('hex');
    if (
      targets.length &&
      targets.every((target) => target.status === 'failed')
    ) {
      run.result = 'failed';
      run.error = 'COMMONS_ALL_FAILED';
    } else {
      run.result = 'nochange-parsed';
      if (targets.some((target) => target.status === 'failed'))
        run.error = 'COMMONS_PARTIAL';
      source.lastChangedAt = new Date();
    }
  }

  /**
   * Additional, image-only evidence path for official pages whose lineup lives
   * inside an image (e.g. NOL World). Accepts the stored OCR text only when the
   * image is still referenced by the official page, the re-fetched bytes match
   * the stored SHA-256, and the OCR text mentions the artist. This never
   * weakens or replaces the HTML {@link officialPageMentionsArtist} check.
   */
  private async officialImageOcrMentionsArtist(
    officialHtml: string,
    officialPageUrl: string,
    artistName: string,
  ): Promise<boolean> {
    const evidenceRun = await this.runsRepo
      .createQueryBuilder('run')
      .innerJoin(CrawlSource, 'source', 'source.id = run.sourceId')
      .where('source.url = :url', { url: officialPageUrl })
      .andWhere('run.lineupEvidence IS NOT NULL')
      .andWhere("run.result != 'failed'")
      .orderBy('run.startedAt', 'DESC')
      .addOrderBy('run.id', 'DESC')
      .getOne();
    const candidates = officialOcrLineupImageCandidates(
      officialHtml,
      officialPageUrl,
      evidenceRun?.lineupEvidence ?? null,
      (rawLines) => textMentionsArtist(rawLines.join('\n'), artistName),
    );
    for (const candidate of candidates) {
      await this.checkRobots(candidate.imageUrl.href);
      const image = await this.limitedGetImage(candidate.imageUrl);
      if (image.status !== 200) continue;
      const hash = createHash('sha256').update(image.body).digest('hex');
      if (hash === candidate.imageHash) return true;
    }
    return false;
  }

  private async executeApprovedCommonsImage(
    run: CrawlRun,
    source: CrawlSource,
  ): Promise<void> {
    const reviewId = source.parserConfig.reviewId;
    if (!reviewId || !/^[0-9a-f-]{36}$/i.test(reviewId))
      throw new Error('COMMONS_REVIEW_CONFIG');
    const rows = await this.dataSource.query<
      {
        id: string;
        status: string;
        festivalId: string;
        festivalSourceUrl: string;
        artistName: string;
        filePageUrl: string;
        officialEvidenceUrl: string;
        author: string;
        license: string;
        licenseUrl: string;
        imageId: string | null;
        originalSha256: string | null;
      }[]
    >(
      `SELECT id, status, "festivalId", "festivalSourceUrl", "artistName",
         "filePageUrl", "officialEvidenceUrl", author, license, "licenseUrl",
         "imageId", "originalSha256"
       FROM crawl_artist_image_reviews
       WHERE id = $1::uuid AND "sourceId" = $2::uuid`,
      [reviewId, source.id],
    );
    const review = rows[0];
    if (!review || !['pending', 'approved'].includes(review.status))
      throw new Error('COMMONS_REVIEW_INACTIVE');
    if (
      review.festivalSourceUrl !== source.parserConfig.festivalSourceUrl ||
      review.artistName !== source.parserConfig.artistName ||
      review.filePageUrl !== source.url
    )
      throw new Error('COMMONS_REVIEW_IDENTITY');
    if (
      !(await this.publicFestivals.hasCurrentArtist(
        review.festivalId,
        review.festivalSourceUrl,
        review.artistName,
      ))
    )
      throw new Error('COMMONS_LINEUP_MISMATCH');
    if (review.officialEvidenceUrl !== review.festivalSourceUrl) {
      const evidenceHost = checkedUrl(review.officialEvidenceUrl).hostname;
      if (
        evidenceHost !== checkedUrl(review.festivalSourceUrl).hostname ||
        /(?:^|\.)(?:wikimedia|wikipedia)\.org$/i.test(evidenceHost)
      )
        throw new Error('COMMONS_OFFICIAL_SOURCE_UNLINKED');
      const linked = await this.sourcesRepo
        .createQueryBuilder('source')
        .where('source.enabled = true')
        .andWhere('source.kind IN (:...kinds)', {
          kinds: ['discovery', 'timetable', 'notice', 'artist-gallery'],
        })
        .andWhere('source.url = :url', { url: review.officialEvidenceUrl })
        .andWhere(
          'source."parserConfig"->>\'festivalSourceUrl\' = :festivalSourceUrl',
          { festivalSourceUrl: review.festivalSourceUrl },
        )
        .getOne();
      if (!linked) throw new Error('COMMONS_OFFICIAL_SOURCE_UNLINKED');
    }
    await this.checkRobots(review.officialEvidenceUrl);
    const official = await this.limitedGet(
      checkedUrl(review.officialEvidenceUrl),
    );
    if (official.status !== 200)
      throw new Error('COMMONS_OFFICIAL_EVIDENCE_MISMATCH');
    if (
      !officialPageMentionsArtist(official.body, review.artistName) &&
      !(await this.officialImageOcrMentionsArtist(
        official.body,
        review.officialEvidenceUrl,
        review.artistName,
      ))
    )
      throw new Error('COMMONS_OFFICIAL_EVIDENCE_MISMATCH');
    await this.checkRobots(source.url);
    const response = await this.getListing(source);
    run.httpStatus = response.status;
    if ([404, 410].includes(response.status))
      throw new Error('COMMONS_FILE_REMOVED');
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
    const parsed = parseApprovedCommonsProfile(response.body, source.url, {
      fileKey: decodeURIComponent(
        new URL(review.filePageUrl).pathname.slice(6),
      ).replaceAll(' ', '_'),
      author: review.author,
      license: review.license,
      licenseUrl: review.licenseUrl,
    });
    if (!parsed) {
      const heading =
        /<h1\b(?=[^>]*\bid=["']firstHeading["'])[^>]*>([\s\S]*?)<\/h1>/i.exec(
          response.body,
        );
      const fileName = decodeURIComponent(
        new URL(review.filePageUrl).pathname.slice(6),
      ).replaceAll(' ', '_');
      const displayedName = heading?.[1]
        .replace(/<[^>]*>/g, '')
        .replace(/\s*:\s*/, ':')
        .replaceAll(' ', '_');
      throw new Error(
        displayedName === fileName
          ? 'COMMONS_RIGHTS_MISMATCH'
          : 'COMMONS_PAGE_UNVERIFIED',
      );
    }
    await this.checkRobots(parsed.imageUrl.href);
    const imageResponse = await this.limitedGetImage(parsed.imageUrl);
    if ([404, 410].includes(imageResponse.status))
      throw new Error('COMMONS_FILE_REMOVED');
    if (imageResponse.status !== 200)
      throw new Error(`HTTP ${imageResponse.status}`);
    const originalSha256 = createHash('sha256')
      .update(imageResponse.body)
      .digest('hex');
    if (review.originalSha256 && review.originalSha256 !== originalSha256)
      throw new Error('COMMONS_ORIGINAL_CHANGED');
    const saved = await this.captureImages(
      source,
      run,
      [parsed.imageUrl],
      new Map([[parsed.imageUrl.href, imageResponse]]),
    );
    const imageId = /^\/api\/v1\/admin\/crawl\/images\/([0-9a-f-]{36})$/i.exec(
      saved[0] ?? '',
    )?.[1];
    if (!imageId) throw new Error('COMMONS_IMAGE_UNVERIFIED');
    if (review.imageId && review.imageId !== imageId)
      throw new Error('COMMONS_IMAGE_CHANGED');
    run.artistImageRightsEvidence = {
      imageId,
      originalSha256,
      status: 'ok',
    };
    run.result = 'nochange-parsed';
    source.status = 'ok';
  }

  private async revokeChangedApprovedCommonsImage(
    sourceId: string,
    reason: string,
  ): Promise<void> {
    await this.dataSource.transaction(async (manager) => {
      const reviews = manager.getRepository(CrawlArtistImageReview);
      const review = await reviews.findOne({
        where: { sourceId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!review || review.status !== 'approved') return;
      const sources = manager.getRepository(CrawlSource);
      const source = await sources.findOne({
        where: { id: sourceId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!source) throw new Error('COMMONS_REVIEW_SOURCE_MISSING');
      const wasEnabled = source.enabled;
      review.status = 'revoked';
      review.revokedAt = new Date();
      review.revokedBy = null;
      source.enabled = false;
      source.status = 'disabled';
      await sources.save(source);
      await reviews.save(review);
      await this.audit.record(manager, {
        actor: null,
        action: 'crawl.artist-image.revoked',
        target: `crawl-artist-image-review:${review.id}`,
        before: { status: 'approved', sourceEnabled: wasEnabled },
        after: { status: 'revoked', sourceEnabled: false, reason },
      });
    });
  }

  private async searchCommonsTarget(target: {
    festivalId: string;
    festivalSourceUrl: string;
    artistName: string;
  }): Promise<CommonsDiscoveryTarget> {
    const base = {
      ...target,
      candidates: [] as CommonsDiscoveryTarget['candidates'],
    };
    try {
      const searchUrl = commonsSearchUrl(target.artistName);
      const search = await this.limitedGetCommonsJson(searchUrl);
      if (search.status !== 200)
        return {
          ...base,
          status: 'failed',
          error: 'SEARCH_HTTP',
          httpStatus: search.status,
        };
      let pages: ReturnType<typeof parseCommonsSearch>;
      try {
        pages = parseCommonsSearch(search.body);
      } catch {
        return { ...base, status: 'failed', error: 'SEARCH_RESPONSE' };
      }
      if (!pages.length) return { ...base, status: 'no-results' };
      const candidates: CommonsDiscoveryTarget['candidates'] = [];
      let fileFailure: 'FILE_HTTP' | 'FILE_RESPONSE' | 'NETWORK' | null = null;
      let fileHttpStatus: number | undefined;
      for (const page of pages) {
        let file: { status: number; body: string };
        try {
          file = await this.limitedGetCommonsJson(commonsFileUrl(page.key));
        } catch {
          fileFailure = 'NETWORK';
          break;
        }
        if (file.status !== 200) {
          fileFailure = 'FILE_HTTP';
          fileHttpStatus = file.status;
          continue;
        }
        try {
          candidates.push(parseCommonsFile(file.body, page));
        } catch {
          fileFailure = 'FILE_RESPONSE';
        }
      }
      if (!candidates.length && fileFailure)
        return {
          ...base,
          status: 'failed',
          error: fileFailure,
          ...(fileHttpStatus !== undefined
            ? { httpStatus: fileHttpStatus }
            : {}),
        };
      return {
        ...base,
        status: candidates.length ? 'candidates' : 'no-results',
        candidates,
        ...(fileFailure ? { error: fileFailure } : {}),
        ...(fileHttpStatus !== undefined ? { httpStatus: fileHttpStatus } : {}),
      };
    } catch {
      return { ...base, status: 'failed', error: 'NETWORK' };
    }
  }

  private async limitedGetCommonsJson(url: URL) {
    if (
      url.hostname !== 'api.wikimedia.org' ||
      !url.pathname.startsWith('/core/v1/commons/')
    )
      throw new Error('INVALID_COMMONS_URL');
    const response = await this.withHostLock(url, () =>
      safeGetBytes(
        url,
        'application/json',
        512_000,
        'FestiCoreImageDiscovery/1.0 (+https://github.com/FESTICORE/FestiCore-Backend)',
      ),
    );
    if (response.status === 200 && response.contentType !== 'application/json')
      throw new Error('COMMONS_CONTENT_TYPE');
    return { status: response.status, body: response.body.toString('utf8') };
  }

  private async reconcileOfficialTicketLinks(
    source: CrawlSource,
    parsed: unknown,
  ): Promise<void> {
    if (source.kind !== 'discovery' || source.parser !== 'ticket-list')
      throw new Error('공식 예매 링크 소스 종류가 올바르지 않습니다.');
    if (source.parserConfig.seed !== 'official-ticket-links')
      throw new Error('공식 예매 링크 소스 설정이 올바르지 않습니다.');
    const festivalSourceUrl = source.parserConfig.festivalSourceUrl;
    if (festivalSourceUrl !== 'https://mintpaper.co.kr/festivals/178')
      throw new Error('공식 예매 링크의 축제 연결이 올바르지 않습니다.');
    if (!Array.isArray(parsed) || !parsed.length)
      throw new Error('공식 예매 링크를 찾지 못했습니다.');
    const urls = parsed.map((item: unknown) =>
      item && typeof item === 'object' && 'url' in item ? item.url : null,
    );
    if (
      urls.length > 5 ||
      urls.some(
        (url) =>
          typeof url !== 'string' ||
          !/^https:\/\/(?:nol\.yanolja\.com\/ticket\/products|ticket\.yes24\.com\/Perf)\/\d+$/.test(
            url,
          ),
      )
    )
      throw new Error('공식 예매 상품 링크가 올바르지 않습니다.');
    const detailConfig = JSON.stringify({
      seed: 'official-ticket-link-detail',
      festivalSourceUrl,
      festivalSourceUrls: [festivalSourceUrl],
    });
    await this.dataSource.transaction(async (manager) => {
      for (const url of urls as string[]) {
        await manager.query(
          `UPDATE crawl_sources SET "parserConfig" = "parserConfig" || $2::jsonb,
           "updatedAt" = now()
         WHERE "url" = $1 AND "kind" = 'discovery' AND "parser" = 'ticket-list'
           AND "parserConfig"->>'seed' = 'ticket-detail'
           AND (NOT ("parserConfig" ? 'festivalSourceUrl')
             OR "parserConfig"->>'festivalSourceUrl' = $3)
           AND NOT ("parserConfig" ? 'festivalSourceUrls')`,
          [url, detailConfig, festivalSourceUrl],
        );
        await manager.query(
          `INSERT INTO crawl_sources ("kind", "url", "parser", "parserConfig", "createdAt")
         SELECT 'discovery', $1::varchar, 'ticket-list', $2::jsonb, now() - interval '1 day'
         WHERE NOT EXISTS (SELECT 1 FROM crawl_sources WHERE "url" = $1)`,
          [url, detailConfig],
        );
        const rows = await manager.query<
          { parserConfig: Record<string, unknown> }[]
        >(`SELECT "parserConfig" FROM crawl_sources WHERE "url" = $1 LIMIT 1`, [
          url,
        ]);
        if (
          rows[0]?.parserConfig.seed !== 'official-ticket-link-detail' ||
          rows[0]?.parserConfig.festivalSourceUrl !== festivalSourceUrl
        )
          throw new Error(`기존 예매처 크롤 소스 설정이 다릅니다: ${url}`);
      }
      const updated = await manager.query<[{ id: string }[], number]>(
        `UPDATE crawl_sources SET "parserConfig" = "parserConfig" ||
         jsonb_build_object('verifiedTicketUrls', $2::text), "updatedAt" = now()
       WHERE id = $1 AND "parserConfig"->>'seed' = 'official-ticket-links'
         AND "parserConfig"->>'festivalSourceUrl' = $3
       RETURNING id`,
        [source.id, JSON.stringify(urls), festivalSourceUrl],
      );
      if (
        updated[1] !== 1 ||
        updated[0]?.length !== 1 ||
        updated[0][0]?.id !== source.id
      )
        throw new Error('공식 예매 링크 부모 소스 설정이 변경되었습니다.');
    });
  }

  private async reconcileWonderlivetTicketLink(
    source: CrawlSource,
    parsed: unknown,
    runId: string,
  ): Promise<void> {
    if (
      source.kind !== 'discovery' ||
      source.parser !== 'ticket-list' ||
      source.url !== WONDERLIVET_LINK_PAGE ||
      source.parserConfig.seed !== WONDERLIVET_TICKET_SEED ||
      source.parserConfig.festivalSourceUrl !== WONDERLIVET_FESTIVAL_URL ||
      !Array.isArray(parsed) ||
      parsed.length !== 1
    )
      throw new Error('원더리벳 공식 링크 소스 설정이 올바르지 않습니다.');
    const candidate = parsed[0] as { name?: unknown; url?: unknown };
    if (
      candidate.name !== 'WONDERLIVET 2026' ||
      typeof candidate.url !== 'string' ||
      !/^https:\/\/ticket\.melon\.com\/performance\/index\.htm\?prodId=[1-9]\d*$/.test(
        candidate.url,
      )
    )
      throw new Error('원더리벳 공식 멜론 상품이 올바르지 않습니다.');
    const detailConfig = JSON.stringify({
      seed: WONDERLIVET_DETAIL_SEED,
      festivalSourceUrl: WONDERLIVET_FESTIVAL_URL,
      festivalSourceUrls: [candidate.url, WONDERLIVET_FESTIVAL_URL],
    });
    await this.dataSource.transaction(async (manager) => {
      await manager.query(
        `UPDATE crawl_sources SET "parserConfig" = "parserConfig" || $2::jsonb,
         "updatedAt" = now()
       WHERE url = $1::text AND kind = 'discovery' AND parser = 'ticket-list'
         AND "parserConfig"->>'seed' IN ('ticket-detail', $3::text)
         AND (NOT ("parserConfig" ? 'festivalSourceUrl')
           OR "parserConfig"->>'festivalSourceUrl' = $4::text)
         AND (NOT ("parserConfig" ? 'festivalSourceUrls')
           OR "parserConfig"->'festivalSourceUrls' IN (
             jsonb_build_array($4::text), jsonb_build_array($1::text, $4::text)))`,
        [
          candidate.url,
          detailConfig,
          WONDERLIVET_DETAIL_SEED,
          WONDERLIVET_FESTIVAL_URL,
        ],
      );
      await manager.query(
        `INSERT INTO crawl_sources (kind, url, parser, "parserConfig", "createdAt")
       SELECT 'discovery', $1::text, 'ticket-list', $2::jsonb, now() - interval '1 day'
       WHERE NOT EXISTS (SELECT 1 FROM crawl_sources WHERE url = $1::text)`,
        [candidate.url, detailConfig],
      );
      const children = await manager.query<
        { parserConfig: Record<string, unknown>; enabled: boolean }[]
      >(
        `SELECT "parserConfig", enabled FROM crawl_sources
       WHERE url = $1::text AND kind = 'discovery' AND parser = 'ticket-list'`,
        [candidate.url],
      );
      if (
        children.length !== 1 ||
        !children[0].enabled ||
        children[0].parserConfig.seed !== WONDERLIVET_DETAIL_SEED ||
        children[0].parserConfig.festivalSourceUrl !==
          WONDERLIVET_FESTIVAL_URL ||
        JSON.stringify(children[0].parserConfig.festivalSourceUrls) !==
          JSON.stringify([candidate.url, WONDERLIVET_FESTIVAL_URL])
      )
        throw new Error('멜론 상품 소스가 다른 축제에 연결되어 있습니다.');
      const updated = await manager.query<[{ id: string }[], number]>(
        `UPDATE crawl_sources SET "parserConfig" = "parserConfig" ||
         jsonb_build_object('verifiedTicketUrl', $2::text,
           'verifiedRunId', $6::text), "updatedAt" = now()
       WHERE id = $1::uuid AND url = $3::text AND enabled = true
         AND "parserConfig"->>'seed' = $4::text
         AND "parserConfig"->>'festivalSourceUrl' = $5::text
       RETURNING id`,
        [
          source.id,
          candidate.url,
          WONDERLIVET_LINK_PAGE,
          WONDERLIVET_TICKET_SEED,
          WONDERLIVET_FESTIVAL_URL,
          runId,
        ],
      );
      if (
        updated[1] !== 1 ||
        updated[0]?.length !== 1 ||
        updated[0][0]?.id !== source.id
      )
        throw new Error('공식 링크 부모 소스 설정이 변경되었습니다.');
    });
  }

  private async syncXmfArtistAliases(
    source: CrawlSource,
    body: string,
  ): Promise<void> {
    if (
      source.kind !== 'discovery' ||
      source.url !== 'https://xmfestival.com/notice' ||
      source.parserConfig.seed !== 'official-lineup' ||
      !/^20\d{2}$/.test(source.parserConfig.expectedYear ?? '')
    )
      return;
    const aliases = xmfNoticeArtistAliases(
      body,
      source.url,
      Number(source.parserConfig.expectedYear),
    );
    if (!aliases) return;
    const festivalSourceUrl = source.parserConfig.festivalSourceUrl;
    if (!festivalSourceUrl) return;
    const rows = await this.dataSource.query<
      {
        id: string;
        enabled: boolean;
        artistName: string;
        artistAlias: string | null;
        aliasSource: string | null;
        officialSiteKeys: string[] | null;
        artistOfficialName: string | null;
        officialNameSource: string | null;
        seed: string | null;
      }[]
    >(
      `SELECT id, enabled, "parserConfig"->>'artistName' AS "artistName",
         "parserConfig"->>'artistAlias' AS "artistAlias",
         "parserConfig"->>'artistAliasSource' AS "aliasSource",
         "parserConfig"->'officialSiteKeys' AS "officialSiteKeys",
         "parserConfig"->>'artistOfficialName' AS "artistOfficialName",
         "parserConfig"->>'artistOfficialNameSource' AS "officialNameSource",
         "parserConfig"->>'seed' AS seed
       FROM crawl_sources
       WHERE kind = 'artist-image'
         AND "parserConfig"->>'festivalSourceUrl' = $1::text`,
      [festivalSourceUrl],
    );
    const owners = new Map<string, Set<string>>();
    for (const row of rows) {
      for (const name of [
        row.artistName,
        row.aliasSource === 'official-notice' ? null : row.artistAlias,
      ]) {
        if (!name) continue;
        const key = normalizeArtistName(name);
        const ids = owners.get(key) ?? new Set<string>();
        ids.add(row.id);
        owners.set(key, ids);
      }
    }
    const targets = new Map<string, string>();
    const officialNames = new Map<string, string>();
    const proposedAliases = new Map<string, Set<string>>();
    const proposedNamesByRow = new Map<string, Set<string>>();
    for (const pair of aliases) {
      const english = owners.get(normalizeArtistName(pair.alias));
      const aliasKey = normalizeArtistName(pair.alias).replace(
        /[^a-z0-9]/g,
        '',
      );
      const siteMatches = rows.filter((entry) => {
        const nameKey = normalizeArtistName(entry.artistName).replace(
          /[^a-z0-9]/g,
          '',
        );
        return (
          nameKey.length >= 4 &&
          aliasKey.startsWith(nameKey) &&
          aliasKey !== nameKey &&
          Array.isArray(entry.officialSiteKeys) &&
          entry.officialSiteKeys.includes(aliasKey)
        );
      });
      const row =
        english?.size === 1
          ? rows.find((entry) => entry.id === [...english][0])
          : !english?.size && siteMatches.length === 1
            ? siteMatches[0]
            : null;
      if (
        !row?.enabled ||
        row.seed !== 'official-artist-gallery' ||
        (normalizeArtistName(row.artistName) !==
          normalizeArtistName(pair.alias) &&
          siteMatches[0]?.id !== row.id)
      )
        continue;
      const korean = owners.get(normalizeArtistName(pair.name));
      if (korean?.size && (korean.size !== 1 || !korean.has(row.id))) continue;
      const candidates =
        proposedAliases.get(normalizeArtistName(pair.name)) ??
        new Set<string>();
      candidates.add(row.id);
      proposedAliases.set(normalizeArtistName(pair.name), candidates);
      const names = proposedNamesByRow.get(row.id) ?? new Set<string>();
      names.add(normalizeArtistName(pair.name));
      proposedNamesByRow.set(row.id, names);
      targets.set(row.id, pair.name);
      if (siteMatches[0]?.id === row.id && !english?.size)
        officialNames.set(row.id, pair.alias);
    }
    for (const row of rows) {
      const proposed = targets.get(row.id) ?? null;
      const desired =
        proposed &&
        proposedAliases.get(normalizeArtistName(proposed))?.size === 1 &&
        proposedNamesByRow.get(row.id)?.size === 1
          ? proposed
          : null;
      const officialName = desired ? (officialNames.get(row.id) ?? null) : null;
      const updateOfficial =
        row.officialNameSource === 'official-notice-and-modal-site' ||
        (!row.artistOfficialName && !!officialName);
      const updateAlias =
        row.aliasSource === 'official-notice' ||
        (!row.artistAlias && !!desired);
      if (
        (!updateOfficial ||
          (row.artistOfficialName === officialName &&
            row.officialNameSource ===
              (officialName ? 'official-notice-and-modal-site' : null))) &&
        (!updateAlias ||
          (row.artistAlias === desired &&
            row.aliasSource === (desired ? 'official-notice' : null)))
      )
        continue;
      await this.dataSource.query(
        `UPDATE crawl_sources SET "parserConfig" =
           ("parserConfig"
             - CASE WHEN $5::boolean THEN ARRAY['artistOfficialName', 'artistOfficialNameSource'] ELSE ARRAY[]::text[] END
             - CASE WHEN $6::boolean THEN ARRAY['artistAlias', 'artistAliasSource'] ELSE ARRAY[]::text[] END)
           || CASE WHEN $5::boolean AND $2::text IS NOT NULL
             THEN jsonb_build_object('artistOfficialName', $2::text,
               'artistOfficialNameSource', 'official-notice-and-modal-site')
             ELSE '{}'::jsonb END
           || CASE WHEN $6::boolean AND $3::text IS NOT NULL
             THEN jsonb_build_object('artistAlias', $3::text,
               'artistAliasSource', 'official-notice')
             ELSE '{}'::jsonb END,
           "updatedAt" = now()
         WHERE id = $1::uuid AND kind = 'artist-image'
           AND "parserConfig"->>'festivalSourceUrl' = $4::text
           AND (NOT $5::boolean OR "parserConfig"->>'artistOfficialNameSource' =
             'official-notice-and-modal-site' OR NOT ("parserConfig" ? 'artistOfficialName'))
           AND (NOT $6::boolean OR "parserConfig"->>'artistAliasSource' =
             'official-notice' OR NOT ("parserConfig" ? 'artistAlias'))`,
        [
          row.id,
          officialName,
          desired,
          festivalSourceUrl,
          updateOfficial,
          updateAlias,
        ],
      );
    }
  }

  private async syncXmfGalleryAliases(festivalSourceUrl: string) {
    const notice = await this.sourcesRepo.findOneBy({
      kind: 'discovery',
      url: 'https://xmfestival.com/notice',
      enabled: true,
    });
    if (
      notice?.parserConfig.seed !== 'official-lineup' ||
      notice.parserConfig.festivalSourceUrl !== festivalSourceUrl ||
      !/^20\d{2}$/.test(notice.parserConfig.expectedYear ?? '')
    )
      return;
    await this.checkRobots(notice.url);
    const response = await this.getListing(notice);
    if (response.status !== 200)
      throw new Error(`XMF 공식 라인업 공지 HTTP ${response.status}`);
    await this.syncXmfArtistAliases(notice, response.body);
  }

  private async syncXmfAliasesFromRecentSnapshot(
    source: CrawlSource,
  ): Promise<void> {
    const notice =
      source.kind === 'discovery' &&
      source.url === 'https://xmfestival.com/notice'
        ? source
        : source.kind === 'artist-gallery' &&
            source.url === 'https://xmfestival.com/lineup'
          ? await this.sourcesRepo.findOneBy({
              kind: 'discovery',
              url: 'https://xmfestival.com/notice',
              enabled: true,
            })
          : null;
    if (
      !notice?.enabled ||
      notice.parserConfig.seed !== 'official-lineup' ||
      !/^20\d{2}$/.test(notice.parserConfig.expectedYear ?? '') ||
      notice.parserConfig.expectedYear !== kstDay().slice(0, 4) ||
      !notice.parserConfig.festivalSourceUrl ||
      (source.kind === 'artist-gallery' &&
        notice.parserConfig.festivalSourceUrl !==
          source.parserConfig.festivalSourceUrl)
    )
      return;
    if (
      source.kind === 'artist-gallery' &&
      source.parserConfig.seed === 'xmf-official-gallery'
    ) {
      try {
        await this.restoreXmfGalleryIdentityFromRecentSnapshot(source);
      } catch (error) {
        this.logger.warn(
          `XMF 공식 갤러리 신원 복구 실패: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const snapshots = await this.dataSource.query<{ objectKey: string }[]>(
      `SELECT snapshot."objectKey" AS "objectKey"
       FROM crawl_snapshots snapshot
       JOIN crawl_runs previous ON previous.id = snapshot."runId"
       JOIN crawl_sources origin ON origin.id = previous."sourceId"
       WHERE previous."sourceId" = $1::uuid
         AND origin.kind = 'discovery' AND origin.url = $2::text
         AND origin.enabled = true
         AND origin."parserConfig"->>'seed' = 'official-lineup'
         AND origin."parserConfig"->>'expectedYear' = $3::text
         AND origin."parserConfig"->>'festivalSourceUrl' = $4::text
         AND previous."httpStatus" = 200
         AND previous.result IN ('nochange-parsed', 'proposed', 'unchanged')
         AND previous."finishedAt" >= now() - interval '7 days'
         AND snapshot."expiresAt" > now()
       ORDER BY previous."finishedAt" DESC LIMIT 1`,
      [
        notice.id,
        notice.url,
        notice.parserConfig.expectedYear,
        notice.parserConfig.festivalSourceUrl,
      ],
    );
    if (!snapshots[0]) return;
    const body = await this.imageStorage.readCrawlSnapshot(
      snapshots[0].objectKey,
    );
    if (!body || body.length > 2_000_000) return;
    await this.syncXmfArtistAliases(notice, body.toString('utf8'));
  }

  private async restoreXmfGalleryIdentityFromRecentSnapshot(
    gallery: CrawlSource,
  ): Promise<void> {
    const festivalSourceUrl = gallery.parserConfig.festivalSourceUrl;
    const snapshots = await this.dataSource.query<{ objectKey: string }[]>(
      `SELECT snapshot."objectKey" AS "objectKey"
       FROM crawl_snapshots snapshot
       JOIN crawl_runs previous ON previous.id = snapshot."runId"
       WHERE previous."sourceId" = $1::uuid
         AND previous."httpStatus" = 200
         AND previous.result IN ('nochange-parsed', 'proposed', 'unchanged')
         AND previous."finishedAt" >= now() - interval '7 days'
         AND snapshot."expiresAt" > now()
       ORDER BY previous."finishedAt" DESC LIMIT 1`,
      [gallery.id],
    );
    if (!snapshots[0]) return;
    const body = await this.imageStorage.readCrawlSnapshot(
      snapshots[0].objectKey,
    );
    if (!body || body.length > 2_000_000) return;
    const html = body.toString('utf8');
    const officialTicketLink = [
      ...html.matchAll(/<a\b[^>]*\bhref=["']([^"']+)["']/gi),
    ].some((link) => {
      try {
        return (
          checkedUrl(link[1].replace(/&amp;/gi, '&')).toString() ===
          festivalSourceUrl
        );
      } catch {
        return false;
      }
    });
    if (!officialTicketLink) return;
    await this.checkRobots('https://xmfestival.com/ajax/get_modal_menu.cm');
    const entries = await crawlArtistGallery(html, gallery.url);
    if (
      !entries.length ||
      new Set(entries.map((entry) => entry.artistName)).size !== entries.length
    )
      return;
    for (const entry of entries) {
      if (!entry.officialSiteKeys.length) continue;
      const imageHint = entry.imageUrl.pathname.replace(/^\/thumbnail\//, '');
      if (imageHint === entry.imageUrl.pathname) continue;
      const rows = await this.dataSource.query<{ id: string }[]>(
        `SELECT source.id FROM crawl_sources source
         WHERE source.kind = 'artist-image' AND source.enabled = true
           AND source.url = $1::text
           AND source."parserConfig"->>'seed' = 'official-artist-gallery'
           AND source."parserConfig"->>'festivalSourceUrl' = $2::text
           AND source."parserConfig"->>'artistName' = $3::text
           AND source."parserConfig"->>'imageHint' = $4::text
           AND NOT (source."parserConfig" ? 'officialSiteKeys')
           AND EXISTS (
             SELECT 1 FROM crawl_images image
             WHERE image."sourceId" = source.id
               AND split_part(image."originUrl", '?', 1) = $5::text)`,
        [
          gallery.url,
          festivalSourceUrl,
          entry.artistName,
          imageHint,
          entry.imageUrl.origin + entry.imageUrl.pathname,
        ],
      );
      if (rows.length !== 1) continue;
      await this.dataSource.query(
        `UPDATE crawl_sources SET
           "parserConfig" = "parserConfig" ||
             jsonb_build_object('officialSiteKeys', $2::jsonb),
           "updatedAt" = now()
         WHERE id = $1::uuid AND kind = 'artist-image' AND enabled = true
           AND url = $3::text
           AND "parserConfig"->>'seed' = 'official-artist-gallery'
           AND "parserConfig"->>'festivalSourceUrl' = $4::text
           AND "parserConfig"->>'artistName' = $5::text
           AND "parserConfig"->>'imageHint' = $6::text
           AND NOT ("parserConfig" ? 'officialSiteKeys')
           AND EXISTS (
             SELECT 1 FROM crawl_images image
             WHERE image."sourceId" = crawl_sources.id
               AND split_part(image."originUrl", '?', 1) = $7::text)`,
        [
          rows[0].id,
          JSON.stringify(entry.officialSiteKeys),
          gallery.url,
          festivalSourceUrl,
          entry.artistName,
          imageHint,
          entry.imageUrl.origin + entry.imageUrl.pathname,
        ],
      );
    }
  }

  private async reconcileRecentXmf403(): Promise<void> {
    const sources = await this.dataSource.query<{ id: string }[]>(
      `SELECT DISTINCT source.id
       FROM crawl_sources source
       JOIN crawl_runs failed ON failed."sourceId" = source.id
       WHERE source.enabled = true
         AND ((source.kind = 'discovery' AND source.url = 'https://xmfestival.com/notice'
           AND source."parserConfig"->>'seed' = 'official-lineup')
           OR (source.kind = 'artist-gallery' AND source.url = 'https://xmfestival.com/lineup'))
         AND failed.result = 'failed' AND failed."httpStatus" = 403
         AND failed."finishedAt" >= now() - interval '7 days'
       UNION
       SELECT gallery.id
       FROM crawl_sources gallery
       WHERE gallery.enabled = true AND gallery.kind = 'artist-gallery'
         AND gallery.url = 'https://xmfestival.com/lineup'
         AND gallery."parserConfig"->>'seed' = 'xmf-official-gallery'
         AND EXISTS (
           SELECT 1 FROM crawl_sources image
           WHERE image.kind = 'artist-image' AND image.enabled = true
             AND image.url = gallery.url
             AND image."parserConfig"->>'seed' = 'official-artist-gallery'
             AND image."parserConfig"->>'festivalSourceUrl' =
               gallery."parserConfig"->>'festivalSourceUrl'
             AND NOT (image."parserConfig" ? 'officialSiteKeys'))
         AND EXISTS (
           SELECT 1 FROM crawl_runs previous
           JOIN crawl_snapshots snapshot ON snapshot."runId" = previous.id
           WHERE previous."sourceId" = gallery.id
             AND previous."httpStatus" = 200
             AND previous.result IN ('nochange-parsed', 'proposed', 'unchanged')
             AND previous."finishedAt" >= now() - interval '7 days'
             AND snapshot."expiresAt" > now())`,
    );
    for (const { id } of sources) {
      try {
        const source = await this.sourcesRepo.findOneBy({ id, enabled: true });
        if (source) await this.syncXmfAliasesFromRecentSnapshot(source);
      } catch {
        this.logger.warn(`XMF 공식 출연진 별칭 복구 실패: source=${id}`);
      }
    }
  }

  private async proposalItems(
    source: CrawlSource,
    parsed: unknown,
  ): Promise<{
    kind: Proposal['kind'];
    items: ProposalItem[];
    festivalId?: string;
    matchedProposalId?: string;
  }> {
    const item = (
      id: string,
      op: ProposalItem['op'],
      path: string,
      before: unknown,
      after: unknown,
    ): ProposalItem => ({
      id,
      op,
      path,
      before,
      after,
      decision: 'pending',
      decidedBy: null,
      decidedAt: null,
    });
    if (source.kind === 'discovery' && Array.isArray(parsed)) {
      const known = await this.dataSource.query<
        {
          url: string | null;
          value: unknown;
          proposalId: string | null;
          festivalId?: string | null;
          draft?: FestivalDocument | null;
        }[]
      >(
        `SELECT * FROM (
         SELECT DISTINCT ON (item->'after'->>'url')
           item->'after'->>'url' AS url, item->'after' AS value,
           p.id AS "proposalId", NULL::varchar AS "festivalId",
           NULL::jsonb AS draft
         FROM crawl_proposals p, jsonb_array_elements(p.items) item
         WHERE "sourceId" = $1 AND kind = 'festival.new'
           AND status IN ('open', 'partial')
           AND item->>'decision' = 'pending'
         ORDER BY item->'after'->>'url', p."createdAt" DESC, p.id DESC
         ) latest_pending
         UNION ALL
         SELECT draft->'source'->>'url' AS url, NULL::jsonb AS value,
           NULL::uuid AS "proposalId", id AS "festivalId", draft
         FROM admin_festivals
         WHERE draft->'source'->>'url' IS NOT NULL`,
        [source.id],
      );
      const isDuplicate = (entry: unknown) =>
        !!entry &&
        typeof entry === 'object' &&
        known.some(
          (row) =>
            row.value !== null &&
            row.url === (entry as Record<string, unknown>).url &&
            isDeepStrictEqual(row.value, entry),
        );
      // A location-only proposal must not consume changed catalog metadata.
      const hasNewDiscovery = parsed.some(
        (entry: Record<string, unknown>) =>
          entry &&
          entry.name &&
          entry.venue &&
          entry.date &&
          !isDuplicate(entry),
      );
      if (
        /^https:\/\/ticket\.melon\.com\/performance\/index\.htm\?prodId=\d+$/.test(
          source.url,
        ) &&
        parsed.length === 1 &&
        !hasNewDiscovery
      ) {
        const entry = parsed[0] as Record<string, unknown> | null;
        const point = venuePoint(entry?.location);
        const drafts = known.filter(
          (row) => row.festivalId && row.draft && row.url === source.url,
        );
        const existing = drafts.length === 1 ? drafts[0] : null;
        if (
          entry?.url === source.url &&
          point &&
          existing?.draft &&
          existing.festivalId &&
          venueLabelMatches(point.label, existing.draft.venue) &&
          !(existing.draft.directions as { location?: unknown } | null)
            ?.location
        ) {
          const pending = await this.dataSource.query<{ id: string }[]>(
            `SELECT id FROM crawl_proposals
             WHERE "festivalId" = $1 AND kind = 'directions.diff'
               AND status IN ('open', 'partial')
               AND EXISTS (SELECT 1 FROM jsonb_array_elements(items) item
                 WHERE item->>'path' = '/directions/location'
                   AND item->>'decision' = 'pending') LIMIT 1`,
            [existing.festivalId],
          );
          if (!pending.length) {
            const verified = {
              name:
                source.parserConfig.sourceName || new URL(source.url).hostname,
              url: source.url,
              verifiedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
            };
            return {
              kind: 'directions.diff',
              festivalId: existing.festivalId,
              items: [
                item('location', 'update', '/directions/location', null, {
                  ...point,
                  source: verified,
                }),
              ],
            };
          }
        }
      }
      const items = parsed.flatMap((entry, index) => {
        const url =
          entry && typeof entry === 'object'
            ? (entry as Record<string, unknown>).url
            : null;
        const duplicate = isDuplicate(entry);
        return typeof url === 'string' && !duplicate
          ? [item(String(index), 'add', '/', null, entry)]
          : [];
      });
      const entry: unknown = parsed.length === 1 ? parsed[0] : null;
      const matchedProposal =
        items.length === 0 && entry && typeof entry === 'object'
          ? known.find(
              (row) =>
                typeof row.proposalId === 'string' &&
                row.value !== null &&
                row.url === (entry as Record<string, unknown>).url &&
                isDeepStrictEqual(row.value, entry),
            )
          : null;
      return {
        kind: 'festival.new',
        items,
        matchedProposalId: matchedProposal?.proposalId ?? undefined,
      };
    }
    if (source.kind === 'notice' && typeof parsed === 'string') {
      return {
        kind: 'notice.new',
        items: [item('notice', 'add', '/', null, parsed)],
      };
    }
    const festival = source.festivalId
      ? await this.dataSource
          .getRepository(AdminFestival)
          .findOneBy({ id: source.festivalId })
      : null;
    if (!festival) throw new Error('페스티벌 초안을 찾을 수 없습니다.');
    if (source.kind === 'directions' && typeof parsed === 'string') {
      const directions = festival.draft.directions as Record<string, unknown>;
      const before = directions?.memo ?? null;
      return {
        kind: 'directions.diff',
        items:
          before === parsed
            ? []
            : [item('memo', 'update', '/directions/memo', before, parsed)],
      };
    }
    if (source.kind === 'days' && parsed && typeof parsed === 'object') {
      const value = parsed as {
        date: string;
        startsAt: string;
        endsAt: string;
      };
      const days = festival.draft.days as Record<string, unknown>[];
      const index = days.findIndex((day) => day.date === value.date);
      if (index < 0) throw new Error('초안에서 해당 날짜를 찾을 수 없습니다.');
      const after = {
        ...days[index],
        startsAt: value.startsAt,
        endsAt: value.endsAt,
      };
      return {
        kind: 'days.diff',
        items:
          JSON.stringify(days[index]) === JSON.stringify(after)
            ? []
            : [
                item(
                  value.date,
                  'update',
                  `/days/${index}`,
                  days[index],
                  after,
                ),
              ],
      };
    }
    if (source.kind === 'timetable' && Array.isArray(parsed)) {
      const sets = festival.draft.sets as Record<string, unknown>[];
      const parsedIds = new Set(
        parsed.map((entry: Record<string, unknown>) => entry.id),
      );
      const items = parsed.flatMap((entry: Record<string, unknown>) => {
        const index = sets.findIndex((set) => set.id === entry.id);
        const before = index < 0 ? null : sets[index];
        if (
          before &&
          before.crawlSourceId !== undefined &&
          before.crawlSourceId !== source.id
        )
          throw new Error('다른 크롤 소스의 공연 ID와 충돌합니다.');
        const next = { ...entry, crawlSourceId: source.id };
        if (JSON.stringify(before) === JSON.stringify(next)) return [];
        return [
          item(
            String(entry.id),
            index < 0 ? 'add' : 'update',
            index < 0 ? '/sets/-' : `/sets/${index}`,
            before,
            next,
          ),
        ];
      });
      for (const [index, set] of sets.entries()) {
        if (set.crawlSourceId !== source.id || parsedIds.has(set.id)) continue;
        items.push(item(String(set.id), 'remove', `/sets/${index}`, set, null));
      }
      return { kind: 'sets.diff', items };
    }
    throw new Error('소스 종류와 파서 결과가 맞지 않습니다.');
  }

  private async checkRobots(raw: string) {
    // Official authenticated API access follows its published API contract.
    if (raw === TOUR_API_SOURCE) return;
    let url: URL;
    try {
      url = checkedUrl(raw);
    } catch (error) {
      throw new UnprocessableEntityException(String(error));
    }
    const robotsUrl = new URL('/robots.txt', url);
    const robots = await this.limitedGet(robotsUrl);
    // RFC 9309 treats 4xx robots.txt responses as unavailable: crawling may
    // continue. Network errors and 5xx remain fail-closed.
    if (robots.status >= 400 && robots.status < 500) return;
    if (robots.status !== 200) {
      throw new UnprocessableEntityException('robots.txt 확인에 실패했습니다.');
    }
    if (!robotsAllows(robots.body, `${url.pathname}${url.search}`)) {
      throw new UnprocessableEntityException({
        code: 'ROBOTS_DISALLOW',
        message: 'robots.txt가 수집을 금지합니다.',
      });
    }
  }

  /**
   * World 목록은 최신 상품 일부만 보여 준다. 공식 사이트맵의 최근 상품 중 아직 보지 않은 것만
   * 확인해 축제 상세를 출처로 등록한다. 실패한 상품은 본 것으로 남기지 않아 다음 실행에서 다시 본다.
   */
  private async discoverNolWorldProducts(run: CrawlRun, source: CrawlSource) {
    const sitemap = checkedUrl(source.url);
    const response = await this.withHostLock(sitemap, () =>
      safeGetBytes(sitemap, 'application/xml,text/xml;q=0.9', 10_000_000),
    );
    run.httpStatus = response.status;
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
    run.contentHash = createHash('sha256').update(response.body).digest('hex');
    const ids = nolWorldSitemapProductIds(response.body.toString('utf8'));
    if (!ids.length) throw new Error('사이트맵에서 상품을 찾지 못했습니다.');
    const productUrl = (id: string) =>
      `https://world.nol.com/en/ticket/products/${id}`;
    await this.checkRobots(productUrl(ids[0]));

    const seen = new Set(
      (source.parserConfig.scannedProductIds ?? '').split(','),
    );
    const scanned = new Set(ids.filter((id) => seen.has(id)));
    const deadline = Date.now() + NOL_WORLD_SCAN_MS;
    let failures = 0;
    let successes = 0;
    try {
      for (const id of ids
        .filter((id) => !seen.has(id))
        .slice(0, NOL_WORLD_SCAN_LIMIT)) {
        if (Date.now() > deadline) break;
        const url = productUrl(id);
        const page = await this.limitedGet(new URL(url)).catch(() => null);
        if (page?.status === 403 || page?.status === 429) {
          run.httpStatus = page.status;
          throw new Error(`HTTP ${page.status}`);
        }
        // 행사 정보가 빠진 응답은 축제인지 알 수 없으므로 본 것으로 남기지 않는다.
        if (page?.status === 200 && /"@type":\s*"Event"/.test(page.body)) {
          if (ticketCandidates(page.body, url).length)
            await this.dataSource.query(
              `INSERT INTO crawl_sources ("kind", "url", "parser", "parserConfig", "createdAt")
               SELECT 'discovery', $1::varchar, 'ticket-list', '{"seed":"ticket-detail"}', now() - interval '1 day'
               WHERE NOT EXISTS (SELECT 1 FROM crawl_sources WHERE "url" = $1)`,
              [url],
            );
        } else if (page?.status !== 404 && page?.status !== 410) {
          failures += 1;
          continue;
        }
        successes += 1;
        scanned.add(id);
      }
    } finally {
      if (successes)
        await this.dataSource.query(
          `UPDATE crawl_sources SET "parserConfig" =
             jsonb_set("parserConfig", '{scannedProductIds}', to_jsonb($1::text), true)
           WHERE "id" = $2 AND "url" = $3`,
          [[...scanned].join(','), source.id, source.url],
        );
    }
    if (failures && !successes)
      throw new Error('NOL World 상품 상세를 읽지 못했습니다.');
    if (successes) source.lastChangedAt = new Date();
    run.result = 'nochange-parsed';
  }

  private async limitedGet(url: URL) {
    return this.withHostLock(url, () => safeGet(url));
  }

  private async gmfNotice(source: CrawlSource): Promise<string> {
    await this.checkRobots(GMF_NOTICE_URL);
    const response = await this.getListing({ ...source, url: GMF_NOTICE_URL });
    if (response.status !== 200)
      throw new Error(`GMF 공식 라인업 공지 HTTP ${response.status}`);
    return response.body;
  }

  private async gmfVerifiedImage(source: CrawlSource): Promise<URL> {
    if (source.parserConfig.festivalSourceUrl !== GMF_FESTIVAL_URL)
      throw new Error('GMF 이미지 소스의 축제 연결이 잘못되었습니다.');
    const rows = await this.dataSource.query<{ verifiedEntries: string }[]>(
      `SELECT gallery."parserConfig"->>'verifiedEntries' AS "verifiedEntries"
       FROM crawl_sources gallery
       JOIN crawl_runs verified
         ON verified.id::text = gallery."parserConfig"->>'verifiedRunId'
       WHERE gallery.kind = 'artist-gallery' AND gallery.enabled = true
         AND gallery.url = $1::text
         AND gallery."parserConfig"->>'seed' = 'gmf-official-lineup'
         AND gallery."parserConfig"->>'festivalSourceUrl' = $2::text
         AND gallery."parserConfig"->>'verifiedDate' = $3::text
         AND verified."sourceId" = gallery.id
         AND verified.result = 'nochange-parsed'
         AND verified."finishedAt" IS NOT NULL`,
      [GMF_LINEUP_URL, GMF_FESTIVAL_URL, kstDay()],
    );
    const raw = rows[0]?.verifiedEntries;
    if (!raw || raw.length > 30_000)
      throw new Error('오늘 검증된 GMF 갤러리 결과가 없습니다.');
    let entries: unknown;
    try {
      entries = JSON.parse(raw);
    } catch {
      throw new Error('GMF 검증 갤러리 결과가 잘못되었습니다.');
    }
    if (!Array.isArray(entries) || entries.length < 48 || entries.length > 100)
      throw new Error('GMF 검증 갤러리의 출연진 수가 올바르지 않습니다.');
    const names = new Set<string>();
    const images = new Set<string>();
    let selected: URL | null = null;
    for (const value of entries as unknown[]) {
      const item = value as Record<string, unknown> | null;
      if (
        !item ||
        typeof item !== 'object' ||
        typeof item.artistName !== 'string' ||
        typeof item.imageUrl !== 'string'
      )
        throw new Error('GMF 검증 갤러리 항목이 잘못되었습니다.');
      const name = normalizeArtistName(item.artistName);
      let url: URL;
      try {
        url = checkedUrl(item.imageUrl);
      } catch {
        throw new Error('GMF 검증 이미지 URL이 잘못되었습니다.');
      }
      if (
        !name ||
        names.has(name) ||
        images.has(url.href) ||
        url.origin !== 'https://mintpaper.s3.ap-northeast-2.amazonaws.com' ||
        !/^\/GMF_2026_[a-zA-Z0-9_]+\.jpe?g$/.test(url.pathname) ||
        url.search ||
        url.hash
      )
        throw new Error(
          'GMF 검증 이미지 출처 또는 중복 항목이 잘못되었습니다.',
        );
      names.add(name);
      images.add(url.href);
      if (
        item.artistName === source.parserConfig.artistName &&
        url.pathname === source.parserConfig.imageHint
      )
        selected = url;
    }
    if (!selected)
      throw new Error(
        'GMF 출연진 이미지가 오늘의 공식 갤러리에서 확인되지 않았습니다.',
      );
    return selected;
  }

  private async getListing(source: CrawlSource) {
    if (source.url === TOUR_API_SOURCE) {
      const key = this.config.get<string>('TOUR_API_SERVICE_KEY');
      if (!key) throw new Error('TOUR_API_SERVICE_KEY가 설정되지 않았습니다.');
      const today = kstDay();
      const year = Number(today.slice(0, 4));
      const first = `${year - 1}${today.slice(5).replace('-', '')}`;
      const last = `${year + 1}${today.slice(5).replace('-', '')}`;
      const rows: Record<string, unknown>[] = [];
      const contentIds = new Set<string>();
      let totalCount: number | undefined;
      for (let page = 1; page <= 10; page++) {
        const url = checkedUrl(source.url);
        url.searchParams.set('serviceKey', key);
        url.searchParams.set('MobileOS', 'ETC');
        url.searchParams.set('MobileApp', 'FestiCore');
        url.searchParams.set('_type', 'json');
        url.searchParams.set('eventStartDate', first);
        url.searchParams.set('eventEndDate', last);
        url.searchParams.set('arrange', 'C');
        url.searchParams.set('numOfRows', '100');
        url.searchParams.set('pageNo', String(page));
        const response = await this.limitedGet(url);
        if (response.status !== 200) return response;
        const result = tourApiPage(response.body);
        totalCount ??= result.totalCount;
        if (result.totalCount !== totalCount)
          throw new Error('TourAPI 수집 중 총건수가 변경되었습니다.');
        for (const item of result.items) {
          const value = item.contentid;
          const id =
            typeof value === 'string' || typeof value === 'number'
              ? String(value)
              : '';
          if (!/^\d+$/.test(id) || contentIds.has(id))
            throw new Error('TourAPI 목록 식별자가 없거나 중복되었습니다.');
          contentIds.add(id);
        }
        rows.push(...result.items);
        if (rows.length > totalCount)
          throw new Error('TourAPI 목록이 총건수를 초과했습니다.');
        if (rows.length === totalCount)
          return { status: 200, body: JSON.stringify(rows) };
        if (!result.items.length)
          throw new Error('TourAPI 목록이 총건수 전에 종료되었습니다.');
      }
      throw new Error(
        'TourAPI 페이지 상한으로 전체 목록을 수집하지 못했습니다.',
      );
    }
    const response = await this.limitedGet(checkedUrl(source.url));
    if (response.status !== 200) return response;
    if (
      source.url === WONDERLIVET_LINEUP_URL &&
      (source.kind === 'artist-gallery' ||
        (source.kind === 'artist-image' &&
          source.parserConfig.seed === 'official-wonderlivet-lineup'))
    ) {
      const bundleUrl = wonderlivetBundleUrl(response.body);
      await this.checkRobots(bundleUrl.href);
      return this.limitedGet(bundleUrl);
    }
    const count = yes24PageCount(source.url, response.body);
    if (count === 1) return response;
    const pages = [response.body];
    for (let page = 2; page <= count; page++) {
      const url = checkedUrl(source.url);
      url.searchParams.set('pCurPage', String(page));
      await this.checkRobots(url.toString());
      const next = await this.limitedGet(url);
      if (next.status !== 200)
        throw new Error(`YES24 목록 ${page}페이지 HTTP ${next.status}`);
      pages.push(next.body);
    }
    return { status: response.status, body: pages.join('\n') };
  }

  private async limitedGetImage(url: URL) {
    return this.withHostLock(url, () => safeGetImage(url));
  }

  private async collectPrugioPortraits(page: string) {
    const posterUrl = prugioPortraitPosterUrl(page);
    if (!posterUrl)
      throw new Error(
        '푸르지오 공식 멜론 상세에서 프로필 포스터를 확인하지 못했습니다.',
      );
    await this.checkRobots(PRUGIO_LINEUP_URL);
    const official = await this.limitedGet(checkedUrl(PRUGIO_LINEUP_URL));
    if (official.status !== 200)
      throw new Error(`푸르지오 공식 출연진 HTTP ${official.status}`);
    const names = parsePrugioLineup(official.body).artists.map(
      (artist) => artist.name,
    );
    await this.checkRobots(posterUrl.href);
    const image = await this.limitedGetImage(posterUrl);
    if (image.status !== 200 || image.contentType !== 'image/jpeg')
      throw new Error(`푸르지오 공식 프로필 이미지 HTTP ${image.status}`);
    return {
      url: posterUrl,
      portraits: await extractPrugioPortraits(image.body, names),
    };
  }

  private async savePrugioPortraits(
    gallery: CrawlSource,
    galleryRun: CrawlRun,
    collected: Awaited<ReturnType<CrawlService['collectPrugioPortraits']>>,
  ) {
    for (const portrait of collected.portraits) {
      const existing = await this.dataSource.query<
        { id: string; seed: string }[]
      >(
        `SELECT id, "parserConfig"->>'seed' AS seed FROM crawl_sources
         WHERE kind = 'artist-image' AND url = $1::text
           AND "parserConfig"->>'festivalSourceUrl' = $2::text
           AND "parserConfig"->>'artistName' = $3::text`,
        [gallery.url, PRUGIO_LINEUP_URL, portrait.artistName],
      );
      if (
        existing.some((row) => row.seed !== PRUGIO_PORTRAIT_SEED) ||
        existing.length > 1
      )
        throw new Error(
          '푸르지오 공식 사진과 충돌하는 출연진 소스가 있습니다.',
        );
      if (!existing.length)
        await this.dataSource.query(
          `INSERT INTO crawl_sources
             (kind, url, parser, "parserConfig", "createdAt")
           SELECT 'artist-image', $1::text, 'html-text',
             jsonb_build_object('seed', $4::text,
               'festivalSourceUrl', $2::text, 'artistName', $3::text),
             now() - interval '1 day'
           WHERE NOT EXISTS (
             SELECT 1 FROM crawl_sources WHERE kind = 'artist-image'
               AND url = $1::text AND "parserConfig"->>'festivalSourceUrl' = $2::text
               AND "parserConfig"->>'artistName' = $3::text
           )`,
          [
            gallery.url,
            PRUGIO_LINEUP_URL,
            portrait.artistName,
            PRUGIO_PORTRAIT_SEED,
          ],
        );
      const child = await this.sourcesRepo
        .createQueryBuilder('source')
        .where('source.kind = :kind AND source.url = :url', {
          kind: 'artist-image',
          url: gallery.url,
        })
        .andWhere(`source."parserConfig"->>'festivalSourceUrl' = :festival`, {
          festival: PRUGIO_LINEUP_URL,
        })
        .andWhere(`source."parserConfig"->>'artistName' = :artist`, {
          artist: portrait.artistName,
        })
        .getOneOrFail();
      if (!child.enabled || child.parserConfig.seed !== PRUGIO_PORTRAIT_SEED)
        continue; // A manual disable remains authoritative.
      const childRun = await this.runsRepo.save(
        this.runsRepo.create({
          sourceId: child.id,
          snapshotUrl: galleryRun.snapshotUrl,
        }),
      );
      try {
        const imageUrls = await this.captureImages(
          child,
          childRun,
          [collected.url],
          new Map([
            [
              collected.url.href,
              {
                status: 200,
                body: portrait.body,
                contentType: 'image/jpeg',
              },
            ],
          ]),
        );
        if (imageUrls.length !== 1)
          throw new Error(
            `${portrait.artistName} 프로필 사진을 저장하지 못했습니다.`,
          );
        childRun.result = 'nochange-parsed';
        child.status = 'ok';
        child.consecutiveFailures = 0;
        child.lastChangedAt = new Date();
      } catch (error) {
        childRun.result = 'failed';
        childRun.error = 'IMAGE';
        child.consecutiveFailures += 1;
        if (child.consecutiveFailures >= 3) child.status = 'broken';
        throw error;
      } finally {
        childRun.finishedAt = new Date();
        child.lastRunAt = childRun.finishedAt;
        await this.runsRepo.save(childRun);
        // Preserve administrator changes made while image capture was awaiting.
        await this.dataSource.query(
          `UPDATE crawl_sources SET
            "lastRunAt" = $1, "lastChangedAt" = COALESCE($2, "lastChangedAt"),
            "status" = CASE WHEN "enabled" = false THEN 'disabled'
              WHEN $3::boolean AND "consecutiveFailures" >= 2 THEN 'broken' ELSE 'ok' END,
            "consecutiveFailures" = CASE WHEN $3::boolean THEN "consecutiveFailures" + 1 ELSE 0 END,
            "updatedAt" = now() WHERE "id" = $4`,
          [
            child.lastRunAt,
            child.lastChangedAt,
            childRun.result === 'failed',
            child.id,
          ],
        );
      }
    }
  }

  private async withHostLock<T>(
    url: URL,
    request: () => Promise<T>,
  ): Promise<T> {
    const runner = this.dataSource.createQueryRunner();
    await runner.connect();
    try {
      await runner.query('SELECT pg_advisory_lock(1792500003, hashtext($1))', [
        url.hostname,
      ]);
      try {
        return await request();
      } finally {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        await runner.query(
          'SELECT pg_advisory_unlock(1792500003, hashtext($1))',
          [url.hostname],
        );
      }
    } finally {
      await runner.release();
    }
  }

  private async captureImages(
    source: CrawlSource,
    run: CrawlRun,
    urls: URL[],
    preloaded?: Map<
      string,
      { status: number; body: Buffer; contentType: string }
    >,
  ): Promise<string[]> {
    const stored: string[] = [];
    for (const url of selectRunImages(
      urls,
      source.url,
      run.scheduledDate ?? new Date().toISOString().slice(0, 10),
    )) {
      if (url.toString().length > 2048) continue;
      let validated = false;
      let imagePhase = 'ROBOTS';
      try {
        await this.checkRobots(url.toString());
        imagePhase = 'FETCH';
        const response =
          preloaded?.get(url.toString()) ?? (await this.limitedGetImage(url));
        if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
        const originalSha256 = createHash('sha256')
          .update(response.body)
          .digest('hex');
        imagePhase = 'PREPARE';
        const prepared = await prepareCrawlImage(
          response.body,
          response.contentType,
          undefined,
          crawlImageQuality(url),
        );
        if (source.kind === 'artist-image')
          run.contentHash = createHash('sha256')
            .update(run.contentHash ?? '')
            .update(prepared.hash)
            .digest('hex');
        validated = true;
        imagePhase = 'STORE';
        const urlHash = createHash('sha256')
          .update(url.toString())
          .digest('hex');
        const isApprovedCommons =
          source.parserConfig.seed === 'commons-approved-profile';
        let image = isApprovedCommons
          ? await this.imageRepo.findOneBy({
              sourceId: source.id,
              urlHash,
              originalSha256,
            })
          : null;
        image ??= await this.imageRepo.findOneBy({
          sourceId: source.id,
          urlHash,
          contentHash: prepared.hash,
        });
        if (!image) {
          await this.imageStorage.saveCrawlImage(
            prepared.key,
            prepared.body,
            'image/webp',
          );
          await this.imageRepo
            .createQueryBuilder()
            .insert()
            .values({
              sourceId: source.id,
              runId: run.id,
              originUrl: url.toString(),
              urlHash,
              contentHash: prepared.hash,
              originalSha256,
              objectKey: prepared.key,
            })
            .orIgnore()
            .execute();
          image = await this.imageRepo.findOneByOrFail({
            sourceId: source.id,
            urlHash,
            contentHash: prepared.hash,
          });
        } else {
          if (
            source.parserConfig.seed === 'commons-approved-profile' &&
            image.originalSha256 !== originalSha256
          )
            throw new Error('APPROVED_ORIGINAL_CHANGED');
          image.runId = run.id;
          image.lastSeenAt = new Date();
          await this.imageRepo.save(image);
        }
        stored.push(`/api/v1/admin/crawl/images/${image.id}`);
      } catch (error) {
        if (source.kind === 'artist-image' && source.url === GMF_LINEUP_URL)
          run.error =
            imagePhase === 'ROBOTS'
              ? 'IMAGE_POLICY'
              : imagePhase === 'FETCH'
                ? error instanceof Error && /^HTTP \d{3}$/.test(error.message)
                  ? 'IMAGE_HTTP'
                  : 'IMAGE_FETCH'
                : imagePhase === 'PREPARE'
                  ? 'IMAGE_INVALID'
                  : 'IMAGE_STORE';
        if (validated) throw error;
        this.logger.warn('크롤 이미지를 건너뛰었습니다.');
      }
    }
    return stored;
  }

  private async getSource(id: string) {
    const source = await this.sourcesRepo.findOneBy({ id });
    if (!source) throw new NotFoundException('크롤 소스를 찾을 수 없습니다.');
    return source;
  }
}
