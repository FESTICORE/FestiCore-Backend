import { MigrationInterface, QueryRunner } from 'typeorm';

// 사이트맵은 새 상품을 찾는 출처다. FIRST MUSIC STATION(26016908)은 순서를 기다리지 않게 바로 등록한다.
const SOURCES = [
  [
    'https://world.nol.com/ticket/details/sitemap/en:0.xml',
    'nol-world-sitemap',
  ],
  ['https://world.nol.com/en/ticket/products/26016908', 'ticket-detail'],
];

export class NolWorldSitemapSource1792500120000 implements MigrationInterface {
  name = 'NolWorldSitemapSource1792500120000';

  async up(queryRunner: QueryRunner): Promise<void> {
    for (const [url, seed] of SOURCES)
      await queryRunner.query(
        `INSERT INTO crawl_sources ("kind", "url", "parser", "parserConfig", "createdAt")
       SELECT 'discovery', $1::varchar, 'ticket-list', jsonb_build_object('seed', $2::text), now() - interval '1 day'
       WHERE NOT EXISTS (SELECT 1 FROM crawl_sources WHERE "url" = $1)`,
        [url, seed],
      );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    for (const [url, seed] of SOURCES)
      await queryRunner.query(
        `DELETE FROM crawl_sources source WHERE source."url" = $1
       AND source."kind" = 'discovery' AND source."parser" = 'ticket-list'
       AND source."parserConfig"->>'seed' = $2
       AND NOT EXISTS (SELECT 1 FROM crawl_runs run WHERE run."sourceId" = source.id)
       AND NOT EXISTS (SELECT 1 FROM crawl_proposals proposal WHERE proposal."sourceId" = source.id)
       AND NOT EXISTS (SELECT 1 FROM crawl_images image WHERE image."sourceId" = source.id)
       AND NOT EXISTS (SELECT 1 FROM crawl_alerts alert WHERE alert."sourceId" = source.id)`,
        [url, seed],
      );
  }
}
