import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 사용자 차단(App Review 1.2). 차단한 사용자가 기수인 깃발은 차단한 사람에게 숨긴다.
 * 두 사용자 중 한쪽이 탈퇴하면 차단 행도 함께 지운다.
 */
export class UserBlocks1792500113000 implements MigrationInterface {
  name = 'UserBlocks1792500113000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE IF NOT EXISTS "user_blocks" (
      "id" uuid NOT NULL DEFAULT gen_random_uuid(),
      "userId" uuid NOT NULL,
      "blockedUserId" uuid NOT NULL,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "PK_user_blocks" PRIMARY KEY ("id"),
      CONSTRAINT "FK_user_blocks_user" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE,
      CONSTRAINT "FK_user_blocks_blocked_user" FOREIGN KEY ("blockedUserId") REFERENCES "users"("id") ON DELETE CASCADE
    )`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX IF NOT EXISTS "IDX_user_blocks_user_blocked" ON "user_blocks" ("userId", "blockedUserId")`,
    );
  }

  /** 차단 기록이 모두 사라져 숨겨 둔 깃발이 다시 보인다. */
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "user_blocks"`);
  }
}
