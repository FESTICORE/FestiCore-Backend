import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 공식 SNS 게시물에서 감지한 라인업·타임테이블·일정 변경 발표의 관리자 검토 대기 목록.
 * 게시물 저장 기록(official_instagram_posts)은 12개만 남기므로 발표는 따로 보존한다.
 */
export class OfficialAnnouncements1792500115000 implements MigrationInterface {
  name = 'OfficialAnnouncements1792500115000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "official_announcements" (
        "festivalId" varchar(32) NOT NULL REFERENCES "admin_festivals"("id") ON DELETE CASCADE,
        "mediaId" varchar(64) NOT NULL,
        "kind" varchar(32) NOT NULL,
        "caption" text,
        "imageUrl" text,
        "permalink" text NOT NULL,
        "postedAt" timestamptz NOT NULL,
        "detectedAt" timestamptz NOT NULL DEFAULT now(),
        "acknowledgedAt" timestamptz,
        "acknowledgedBy" varchar(64),
        CONSTRAINT "PK_official_announcements" PRIMARY KEY ("festivalId", "mediaId")
      )`);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_official_announcements_open"
      ON "official_announcements" ("acknowledgedAt", "postedAt")`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "official_announcements"`);
  }
}
