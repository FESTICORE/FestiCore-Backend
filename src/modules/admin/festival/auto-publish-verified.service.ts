import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PublicFestivalService } from '../../public/public-festival.service';
import {
  AdminFestivalService,
  CrawledFestivalTimetable,
} from './admin-festival.service';

/* eslint-disable @typescript-eslint/no-require-imports -- 기존 시간표 검증을 수동 발행 스크립트와 공유한다. */
const { buildDraft } =
  require('../../../../scripts/publish-stage-festivals.cjs') as {
    buildDraft: (
      detail: unknown,
      fillMissingEnds: boolean,
    ) => string | CrawledFestivalTimetable;
  };
const POLL_MS = 5 * 60 * 1000;
const PROD_POLL_MS = 60 * 60 * 1000;
const DEBOUNCE_MS = 1_000;
const DEV_URL = 'https://festicore-dev.up.railway.app';
// 운영 Railway 서비스의 PUBLIC_URL은 기본 도메인이다. 공개 도메인도 같은 운영으로 본다.
const PROD_URLS = new Set([
  'https://festicore.up.railway.app',
  'https://festicore-backend-production.up.railway.app',
]);
const DEV_END_TIME_INFERENCE_FLAG = 'AUTO_PUBLISH_INFER_END_TIMES';
const DEV_END_TIME_INFERENCE_FESTIVAL_IDS = new Set([
  'fst_00e0f4f1d8065a93', // WONDERLIVET
  'fst_0ba3ca6d072d7f44', // Grand Mint
  'fst_8af99e67485b15d1', // XMF
]);

@Injectable()
export class AutoPublishVerifiedService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(AutoPublishVerifiedService.name);
  private timer?: NodeJS.Timeout;
  private startupTimer?: NodeJS.Timeout;
  private pendingTimer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private pending = false;
  private stopped = false;

  constructor(
    private readonly publicFestivals: PublicFestivalService,
    private readonly adminFestivals: AdminFestivalService,
    private readonly config: ConfigService,
  ) {}

  private enabled(): boolean {
    if (this.stopped) return false;
    const url = this.config.get<string>('PUBLIC_URL');
    if (url === DEV_URL)
      return (
        this.config.get<string>('AUTO_PUBLISH_VERIFIED_TIMETABLE') !== 'false'
      );
    return (
      PROD_URLS.has(url ?? '') &&
      this.config.get<string>('AUTO_PUBLISH_PACKS') === 'true'
    );
  }

  onModuleInit() {
    if (!this.enabled()) return;
    const production = PROD_URLS.has(
      this.config.get<string>('PUBLIC_URL') ?? '',
    );
    if (production) {
      this.startupTimer = setTimeout(() => {
        void this.tick();
        this.timer = setInterval(() => void this.tick(), PROD_POLL_MS);
        this.timer.unref();
      }, POLL_MS);
      this.startupTimer.unref();
    } else {
      this.timer = setInterval(() => void this.tick(), POLL_MS);
      this.timer.unref();
      void this.tick();
    }
  }

  onModuleDestroy() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.startupTimer) clearTimeout(this.startupTimer);
    if (this.pendingTimer) clearTimeout(this.pendingTimer);
  }

  /**
   * 공개 내용이 바뀌었을 수 있을 때 바로 점검을 요청한다(성공 크롤, 검토 승인, 관리자 지정).
   * 연속 요청은 한 번의 재조회로 합친다.
   */
  requestAfterCrawl(): void {
    if (!this.enabled()) return;
    if (this.running) {
      this.pending = true;
      return;
    }
    if (this.pendingTimer) return;
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = undefined;
      void this.tick();
    }, DEBOUNCE_MS);
    this.pendingTimer.unref();
  }

  async tick(): Promise<void> {
    if (!this.enabled()) return;
    if (this.running) {
      this.pending = true;
      return this.running;
    }
    this.running = this.reconcile().finally(() => {
      this.running = undefined;
      if (this.pending) {
        this.pending = false;
        this.requestAfterCrawl();
      }
    });
    return this.running;
  }

  private async reconcile(): Promise<void> {
    try {
      const festivals = await this.publicFestivals.crawlCandidates();
      let changed = 0;
      let skipped = 0;
      let failed = 0;
      for (const festival of festivals) {
        if (!this.enabled()) break;
        try {
          const detail = await this.publicFestivals.crawlDetail(festival.id);
          if (!detail) {
            skipped += 1;
            continue;
          }
          const inferMissingEnds =
            this.config.get<string>('PUBLIC_URL') === DEV_URL &&
            this.config.get<string>(DEV_END_TIME_INFERENCE_FLAG) === 'true' &&
            DEV_END_TIME_INFERENCE_FESTIVAL_IDS.has(festival.id);
          const timetable = buildDraft(detail, inferMissingEnds);
          if (typeof timetable === 'string') {
            this.logger.warn(`자동 발행 보류 ${festival.id}: ${timetable}`);
            // 시간표만 보류한다. 이미 발행된 축제의 출연진 사진·예매 링크 등은 발행된 시간표를 두고 갱신한다.
            const kept = await this.adminFestivals.publishCrawled(
              detail,
              null,
              {
                keepPublishedTimetable: true,
              },
            );
            if (kept.changed) {
              changed += 1;
              this.logger.log(
                `자동 발행 ${festival.id}: 팩 버전 ${kept.packVersion} (시간표 유지)`,
              );
            } else skipped += 1;
            continue;
          }
          const result = await this.adminFestivals.publishCrawled(
            detail,
            timetable.days.length === 0 ? null : timetable,
          );
          if (result.changed) {
            changed += 1;
            this.logger.log(
              `자동 발행 ${festival.id}: 팩 버전 ${result.packVersion}`,
            );
          } else {
            skipped += 1;
          }
        } catch (error) {
          failed += 1;
          this.logger.warn(
            `자동 발행 실패 ${festival.id}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      this.logger.log(
        `자동 발행 점검 완료: ${festivals.length}개 확인, ${changed}개 갱신, ${skipped}개 건너뜀, ${failed}개 실패`,
      );
    } catch (error) {
      this.logger.error(
        `자동 발행 점검 실패: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
