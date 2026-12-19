import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 존 목록에 맞는 곳이 없을 때 기수가 직접 쓴 깃발 위치(1..20자).
 * zoneId와 함께 값을 갖지 않는다. 기존 행은 null로 시작한다.
 */
export class FlagZoneLabel1792500118000 implements MigrationInterface {
  name = 'FlagZoneLabel1792500118000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "flags"
      ADD COLUMN IF NOT EXISTS "zoneLabel" varchar(40)`);
    await queryRunner.query(`ALTER TABLE "flag_status_events"
      ADD COLUMN IF NOT EXISTS "zoneLabel" varchar(40)`);
  }

  /** 직접 쓴 위치가 사라진다. 그 깃발은 존 없이 남는다. */
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "flag_status_events" DROP COLUMN IF EXISTS "zoneLabel"`,
    );
    await queryRunner.query(
      `ALTER TABLE "flags" DROP COLUMN IF EXISTS "zoneLabel"`,
    );
  }
}
