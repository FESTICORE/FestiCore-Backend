import { existsSync, readdirSync, readFileSync } from 'fs';
import { join, resolve } from 'path';
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource, EntityManager } from 'typeorm';
import { AdminAuditService } from '../../audit/admin-audit.service';
import { AutoPublishVerifiedService } from '../../festival/auto-publish-verified.service';
import {
  parseReviewedTimetable,
  ReviewedTimetableDay,
  ReviewedTimetableFile,
} from './reviewed-timetable-file';

export const REVIEWED_TIMETABLE_SEED = 'reviewed-timetable';
export const REVIEWED_TIMETABLE_ACTOR = 'system:reviewed-timetable-import';

/**
 * 저장소에 커밋된 공식 시간표 판독본을 기동할 때 검증 시간표로 넣는다.
 * 날짜마다 수집하지 않는(enabled=false) 시간표 소스와 실행 기록을 두고 verified revision을 만든다.
 * 같은 내용은 다시 넣지 않고, 새로 넣으면 자동 발행을 요청해 팩을 새 버전으로 낸다.
 */
@Injectable()
export class ReviewedTimetableImportService implements OnApplicationBootstrap {
  private readonly logger = new Logger(ReviewedTimetableImportService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly audit: AdminAuditService,
    private readonly autoPublish: AutoPublishVerifiedService,
    private readonly config: ConfigService,
  ) {}

  onApplicationBootstrap(): void {
    void this.importAll().catch(() =>
      this.logger.error('공식 시간표 판독본을 반영하지 못했습니다.'),
    );
  }

  /** 배포 이미지는 review-data, 로컬은 .spec/data를 읽는다. */
  dataDirectory(): string | null {
    const configured = this.config.get<string>('REVIEW_DATA_DIR')?.trim();
    const candidates = configured
      ? [resolve(configured)]
      : [resolve('review-data'), resolve('.spec/data')];
    return candidates.find((dir) => existsSync(dir)) ?? null;
  }

  async importAll(dir = this.dataDirectory()): Promise<number> {
    if (!dir) return 0;
    let imported = 0;
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith('.tsv')) continue;
      let file: ReviewedTimetableFile | null;
      try {
        file = parseReviewedTimetable(readFileSync(join(dir, name), 'utf8'));
      } catch (error) {
        this.logger.warn(
          `판독본 ${name}을 건너뜁니다: ${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      if (!file) continue;
      for (const day of file.days) {
        if (
          await this.dataSource.transaction((manager) =>
            this.importDay(manager, file, day),
          )
        )
          imported += 1;
      }
    }
    if (imported) {
      this.logger.log(
        `공식 시간표 판독본 ${imported}일치를 검증 시간표로 반영했습니다.`,
      );
      this.autoPublish.requestAfterCrawl();
    }
    return imported;
  }

  /** 새로 넣었으면 true. */
  async importDay(
    manager: EntityManager,
    file: ReviewedTimetableFile,
    day: ReviewedTimetableDay,
  ): Promise<boolean> {
    await manager.query(
      'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [`reviewed-timetable:${file.festivalSourceUrl}:${day.date}`],
    );
    const sources = await manager.query<{ id: string }[]>(
      `SELECT id FROM crawl_sources
       WHERE kind = 'timetable' AND url = $1
         AND "parserConfig"->>'seed' = $2
         AND "parserConfig"->>'festivalSourceUrl' = $3
         AND "parserConfig"->>'date' = $4
       ORDER BY "createdAt" LIMIT 1`,
      [day.imageUrl, REVIEWED_TIMETABLE_SEED, file.festivalSourceUrl, day.date],
    );
    let sourceId = sources[0]?.id;
    if (sourceId) {
      const existing = await manager.query<{ id: string }[]>(
        `SELECT id FROM crawl_timetable_revisions
         WHERE "sourceId" = $1 AND "parserHash" = $2 AND status = 'verified'
         LIMIT 1`,
        [sourceId, day.contentHash],
      );
      if (existing.length) return false;
    } else {
      const inserted = await manager.query<{ id: string }[]>(
        `INSERT INTO crawl_sources
          ("festivalId", kind, url, parser, "parserConfig", enabled, status)
         VALUES (NULL, 'timetable', $1, 'image-ocr', $2::jsonb, false, 'disabled')
         RETURNING id`,
        [
          day.imageUrl,
          JSON.stringify({
            seed: REVIEWED_TIMETABLE_SEED,
            festivalSourceUrl: file.festivalSourceUrl,
            sourcePageUrl: file.sourcePageUrl,
            date: day.date,
            expectedRows: String(day.sets.length),
          }),
        ],
      );
      sourceId = inserted[0].id;
    }
    const runs = await manager.query<{ id: string }[]>(
      `INSERT INTO crawl_runs ("sourceId", "finishedAt", result, "contentHash")
       VALUES ($1, now(), 'proposed', $2) RETURNING id`,
      [sourceId, day.imageSha256],
    );
    const revisions = await manager.query<{ id: string }[]>(
      `INSERT INTO crawl_timetable_revisions
        ("sourceId", "runId", "festivalSourceUrl", "sourceUrl", "imageId",
         "contentHash", "parserHash", sets, status, "verifiedAt", "verifiedBy")
       VALUES ($1, $2, $3, $4, NULL, $5, $6, $7::jsonb, 'verified', now(), NULL)
       RETURNING id`,
      [
        sourceId,
        runs[0].id,
        file.festivalSourceUrl,
        file.sourcePageUrl,
        day.imageSha256,
        day.contentHash,
        JSON.stringify(day.sets),
      ],
    );
    await this.audit.record(manager, {
      actor: REVIEWED_TIMETABLE_ACTOR,
      action: 'crawl.timetable.verified',
      target: `crawl-timetable-revision:${revisions[0].id}`,
      before: null,
      after: {
        status: 'verified',
        date: day.date,
        imageUrl: day.imageUrl,
        imageSha256: day.imageSha256,
        count: day.sets.length,
      },
    });
    return true;
  }
}
