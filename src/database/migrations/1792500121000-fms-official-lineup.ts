import { MigrationInterface, QueryRunner } from 'typeorm';
import { officialLineup } from '../../modules/admin/crawl/service/crawl-parser';

const FIRST_MUSIC_STATION = 'https://world.nol.com/en/ticket/products/26016908';

/** 다음 수집을 기다리지 않고 이미 만든 발견 후보에 공식 출연진을 채운다. 이후에는 수집기가 같은 목록을 넣는다. */
export class FmsOfficialLineup1792500121000 implements MigrationInterface {
  name = 'FmsOfficialLineup1792500121000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE crawl_proposals proposal
       SET "items" = jsonb_set(proposal."items", '{0,after,artists}', $2::jsonb, true)
       FROM crawl_sources source
       WHERE source.id = proposal."sourceId" AND source."url" = $1
         AND proposal."kind" = 'festival.new' AND proposal."status" = 'open'
         AND proposal."items"->0->'after'->>'url' = $1
         AND NOT (proposal."items"->0->'after' ? 'artists')`,
      [
        FIRST_MUSIC_STATION,
        JSON.stringify(
          officialLineup(FIRST_MUSIC_STATION).map((name) => ({ name })),
        ),
      ],
    );
  }

  // 수집기가 다음 실행에서 같은 출연진을 다시 넣으므로 되돌릴 데이터가 없다.
  async down(): Promise<void> {}
}
