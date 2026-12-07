import { existsSync, readFileSync } from 'fs';
import { join, resolve } from 'path';
import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { CrawlService } from './crawl.service';
import {
  OfficialArtistPhoto,
  parseOfficialArtistPhotos,
} from './official-artist-photos';

export const OFFICIAL_ARTIST_PHOTO_SEED = 'reviewed-artist-photo';
const FILE = 'official-artist-photos.tsv';

/**
 * 저장소에 커밋된 출연진 공식 사진 출처를 기동할 때 `artist-image` 소스로 등록하고 바로 수집한다.
 * 같은 축제·출연진의 소스가 이미 있으면 페이지·사진 경로만 맞추고, 수집 성공 뒤 자동 발행이 팩을 갱신한다.
 */
@Injectable()
export class OfficialArtistPhotoImportService implements OnApplicationBootstrap {
  private readonly logger = new Logger(OfficialArtistPhotoImportService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly crawl: CrawlService,
    private readonly config: ConfigService,
  ) {}

  onApplicationBootstrap(): void {
    void this.importAll().catch(() =>
      this.logger.error('출연진 공식 사진 출처를 등록하지 못했습니다.'),
    );
  }

  filePath(): string | null {
    const configured = this.config.get<string>('REVIEW_DATA_DIR')?.trim();
    const dirs = configured
      ? [resolve(configured)]
      : [resolve('review-data'), resolve('.spec/data')];
    return (
      dirs.map((dir) => join(dir, FILE)).find((path) => existsSync(path)) ??
      null
    );
  }

  /** 새로 등록하거나 바뀐 소스 ID. */
  async importAll(path = this.filePath()): Promise<string[]> {
    if (!path) return [];
    let rows: OfficialArtistPhoto[] | null;
    try {
      rows = parseOfficialArtistPhotos(readFileSync(path, 'utf8'));
    } catch (error) {
      this.logger.warn(
        `공식 사진 출처를 건너뜁니다: ${error instanceof Error ? error.message : String(error)}`,
      );
      return [];
    }
    if (!rows) return [];
    const changed: string[] = [];
    for (const row of rows) {
      const config = JSON.stringify({
        seed: OFFICIAL_ARTIST_PHOTO_SEED,
        festivalSourceUrl: row.festivalSourceUrl,
        artistName: row.artistName,
        imageHint: row.imageHint,
      });
      const existing = await this.dataSource.query<
        { id: string; url: string; imageHint: string | null }[]
      >(
        `SELECT id, url, "parserConfig"->>'imageHint' AS "imageHint"
         FROM crawl_sources
         WHERE kind = 'artist-image'
           AND "parserConfig"->>'seed' = $1
           AND "parserConfig"->>'festivalSourceUrl' = $2
           AND "parserConfig"->>'artistName' = $3
         LIMIT 1`,
        [OFFICIAL_ARTIST_PHOTO_SEED, row.festivalSourceUrl, row.artistName],
      );
      if (existing[0]) {
        if (
          existing[0].url === row.pageUrl &&
          existing[0].imageHint === row.imageHint
        )
          continue;
        await this.dataSource.query(
          `UPDATE crawl_sources SET url = $2, "parserConfig" = $3::jsonb,
             enabled = true, status = 'ok', "updatedAt" = now()
           WHERE id = $1`,
          [existing[0].id, row.pageUrl, config],
        );
        changed.push(existing[0].id);
        continue;
      }
      const inserted = await this.dataSource.query<{ id: string }[]>(
        `INSERT INTO crawl_sources
           (kind, url, parser, "parserConfig", "intervalMinutes", enabled)
         VALUES ('artist-image', $1, 'html-text', $2::jsonb, 1440, true)
         RETURNING id`,
        [row.pageUrl, config],
      );
      changed.push(inserted[0].id);
    }
    for (const id of changed) {
      try {
        await this.crawl.runNow(id, null);
      } catch {
        this.logger.warn(
          `공식 사진 소스 ${id}의 즉시 수집을 요청하지 못했습니다.`,
        );
      }
    }
    if (changed.length)
      this.logger.log(
        `출연진 공식 사진 출처 ${changed.length}건을 등록·수집했습니다.`,
      );
    return changed;
  }
}
