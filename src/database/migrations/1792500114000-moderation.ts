import { MigrationInterface, QueryRunner } from 'typeorm';

export class Moderation1792500114000 implements MigrationInterface {
  name = 'Moderation1792500114000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "flag_block_exceptions" (
        "userId" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
        "flagId" varchar(32) NOT NULL REFERENCES "flags"("id") ON DELETE CASCADE,
        PRIMARY KEY ("userId", "flagId")
      )`);
    await queryRunner.query(`
      CREATE TABLE "crew_member_blocks" (
        "userId" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
        "blockedUserId" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
        "nickname" varchar(12) NOT NULL,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY ("userId", "blockedUserId")
      )`);
    await queryRunner.query(`
      CREATE TABLE "crew_member_reports" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "crewId" varchar(32) NOT NULL REFERENCES "crews"("id") ON DELETE CASCADE,
        "userId" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
        "reportedUserId" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
        "nickname" varchar(12) NOT NULL,
        "reason" varchar(20) NOT NULL CHECK ("reason" IN ('nickname', 'harassment', 'other')),
        "note" varchar(200),
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        UNIQUE ("crewId", "userId", "reportedUserId")
      )`);
    await queryRunner.query(
      'CREATE INDEX "IDX_crew_member_reports_recent" ON "crew_member_reports" ("createdAt" DESC, "id" DESC)',
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('DROP TABLE "crew_member_reports"');
    await queryRunner.query('DROP TABLE "crew_member_blocks"');
    await queryRunner.query('DROP TABLE "flag_block_exceptions"');
  }
}
