import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { join, resolve } from 'path';
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { ImageStorageService } from '../../../storage/image-storage.service';
import { AutoPublishVerifiedService } from '../../festival/auto-publish-verified.service';
import { prepareCrawlImage } from './crawl-image';
import {
  OfficialArtistPhotoFile,
  parseOfficialArtistPhotoFiles,
} from './official-artist-photo-files';

export const OFFICIAL_ARTIST_PHOTO_FILE_SEED = 'reviewed-artist-photo-file';
const LIST = 'official-artist-photo-files.tsv';
const TYPES: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
};

/**
 * 저장소의 공식 사진 파일을 기동할 때 검증·WebP 변환해 출연진 사진으로 저장한다.
 * 소스는 `enabled=true`(공개 정책 통과), `status='disabled'`(예약 수집 제외)로 두어
 * 수집기가 공식 SNS 페이지를 직접 읽지 않는다. 같은 내용은 다시 넣지 않는다.
 */
@Injectable()
export class OfficialArtistPhotoFileImportService implements OnApplicationBootstrap {
  private readonly logger = new Logger(
    OfficialArtistPhotoFileImportService.name,
  );

  constructor(
    private readonly dataSource: DataSource,
    private readonly storage: ImageStorageService,
    private readonly autoPublish: AutoPublishVerifiedService,
    private readonly config: ConfigService,
  ) {}

  onApplicationBootstrap(): void {
    void this.importAll().catch(() =>
      this.logger.error('출연진 공식 사진 파일을 반영하지 못했습니다.'),
    );
  }

  dataDirectory(): string | null {
    const configured = this.config.get<string>('REVIEW_DATA_DIR')?.trim();
    const dirs = configured
      ? [resolve(configured)]
      : [resolve('review-data'), resolve('.spec/data')];
    return dirs.find((dir) => existsSync(join(dir, LIST))) ?? null;
  }

  async importAll(dir = this.dataDirectory()): Promise<number> {
    if (!dir) return 0;
    let rows: OfficialArtistPhotoFile[] | null;
    try {
      rows = parseOfficialArtistPhotoFiles(
        readFileSync(join(dir, LIST), 'utf8'),
      );
    } catch (error) {
      this.logger.warn(
        `공식 사진 파일 목록을 건너뜁니다: ${error instanceof Error ? error.message : String(error)}`,
      );
      return 0;
    }
    if (!rows) return 0;
    let imported = 0;
    for (const row of rows) {
      try {
        if (await this.importRow(dir, row)) imported += 1;
      } catch (error) {
        this.logger.warn(
          `공식 사진 파일 ${row.file}을 건너뜁니다: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (imported) {
      this.logger.log(`출연진 공식 사진 파일 ${imported}건을 반영했습니다.`);
      this.autoPublish.requestAfterCrawl();
    }
    return imported;
  }

  /** 새로 저장했으면 true. */
  async importRow(dir: string, row: OfficialArtistPhotoFile): Promise<boolean> {
    const bytes = readFileSync(join(dir, 'artist-photos', row.file));
    const extension = row.file.split('.').pop()!.toLowerCase();
    const originalSha256 = createHash('sha256').update(bytes).digest('hex');
    const prepared = await prepareCrawlImage(bytes, TYPES[extension]);
    const urlHash = createHash('sha256')
      .update(row.officialSourceUrl)
      .digest('hex');
    const sourceId = await this.ensureSource(row);
    const existing = await this.dataSource.query<{ id: string }[]>(
      `SELECT id FROM crawl_images
       WHERE "sourceId" = $1 AND "urlHash" = $2 AND "contentHash" = $3
       LIMIT 1`,
      [sourceId, urlHash, prepared.hash],
    );
    if (existing.length) return false;
    await this.storage.saveCrawlImage(
      prepared.key,
      prepared.body,
      'image/webp',
    );
    await this.dataSource.transaction(async (manager) => {
      const runs = await manager.query<{ id: string }[]>(
        `INSERT INTO crawl_runs ("sourceId", "finishedAt", result, "contentHash")
         VALUES ($1, now(), 'proposed', $2) RETURNING id`,
        [sourceId, prepared.hash],
      );
      await manager.query(
        `INSERT INTO crawl_images
          ("sourceId", "runId", "originUrl", "urlHash", "contentHash",
           "originalSha256", "objectKey", "lastSeenAt")
         VALUES ($1, $2, $3, $4, $5, $6, $7, now())
         ON CONFLICT ("sourceId", "urlHash", "contentHash") DO NOTHING`,
        [
          sourceId,
          runs[0].id,
          row.officialSourceUrl,
          urlHash,
          prepared.hash,
          originalSha256,
          prepared.key,
        ],
      );
    });
    return true;
  }

  private async ensureSource(row: OfficialArtistPhotoFile): Promise<string> {
    const config = JSON.stringify({
      seed: OFFICIAL_ARTIST_PHOTO_FILE_SEED,
      festivalSourceUrl: row.festivalSourceUrl,
      artistName: row.artistName,
      evidence: row.evidence.slice(0, 300),
    });
    const sources = await this.dataSource.query<{ id: string }[]>(
      `SELECT id FROM crawl_sources
       WHERE kind = 'artist-image'
         AND "parserConfig"->>'seed' = $1
         AND "parserConfig"->>'festivalSourceUrl' = $2
         AND "parserConfig"->>'artistName' = $3
       LIMIT 1`,
      [OFFICIAL_ARTIST_PHOTO_FILE_SEED, row.festivalSourceUrl, row.artistName],
    );
    if (sources[0]) {
      await this.dataSource.query(
        `UPDATE crawl_sources SET url = $2, "parserConfig" = $3::jsonb,
           enabled = true, status = 'disabled', "updatedAt" = now()
         WHERE id = $1`,
        [sources[0].id, row.officialSourceUrl, config],
      );
      return sources[0].id;
    }
    const inserted = await this.dataSource.query<{ id: string }[]>(
      `INSERT INTO crawl_sources
         (kind, url, parser, "parserConfig", "intervalMinutes", enabled, status)
       VALUES ('artist-image', $1, 'html-text', $2::jsonb, 1440, true, 'disabled')
       RETURNING id`,
      [row.officialSourceUrl, config],
    );
    return inserted[0].id;
  }
}
