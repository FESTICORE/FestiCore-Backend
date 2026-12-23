import { MigrationInterface, QueryRunner } from 'typeorm';

const FIRST_MUSIC_STATION = 'https://world.nol.com/en/ticket/products/26016908';

/** World 목록은 최신 상품만 보여 이미 밀려난 상품이라 상세 출처를 직접 등록한다. */
export class FirstMusicStationSource1792500120000 implements MigrationInterface {
  name = 'FirstMusicStationSource1792500120000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `INSERT INTO crawl_sources ("kind", "url", "parser", "parserConfig", "createdAt")
       SELECT 'discovery', $1::varchar, 'ticket-list', '{"seed":"ticket-detail"}', now() - interval '1 day'
       WHERE NOT EXISTS (SELECT 1 FROM crawl_sources WHERE "url" = $1)`,
      [FIRST_MUSIC_STATION],
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DELETE FROM crawl_sources source WHERE source."url" = $1
       AND source."kind" = 'discovery' AND source."parser" = 'ticket-list'
       AND source."parserConfig"->>'seed' = 'ticket-detail'
       AND NOT EXISTS (SELECT 1 FROM crawl_runs run WHERE run."sourceId" = source.id)
       AND NOT EXISTS (SELECT 1 FROM crawl_proposals proposal WHERE proposal."sourceId" = source.id)
       AND NOT EXISTS (SELECT 1 FROM crawl_images image WHERE image."sourceId" = source.id)
       AND NOT EXISTS (SELECT 1 FROM crawl_alerts alert WHERE alert."sourceId" = source.id)`,
      [FIRST_MUSIC_STATION],
    );
  }
}
