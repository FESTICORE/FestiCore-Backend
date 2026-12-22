import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 깃발 하나로 여러 페스티벌 참여: 같은 groupId의 flags 행이 한 깃발이다.
 * 컬럼 기본값은 다른 컬럼(id)을 참조할 수 없어 트리거로 채운다. 배포 중 예전 서버가
 * groupId 없이 INSERT 해도 실패하지 않고 NOT NULL을 지킬 수 있다.
 */
export class FlagGroupId1792500119000 implements MigrationInterface {
  name = 'FlagGroupId1792500119000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "flags" ADD COLUMN "groupId" character varying(32)`,
    );
    await queryRunner.query(`
      CREATE FUNCTION "flags_fill_group_id"() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW."groupId" := NEW."id";
        RETURN NEW;
      END $$`);
    await queryRunner.query(`
      CREATE TRIGGER "TRG_flags_fill_group_id" BEFORE INSERT ON "flags"
      FOR EACH ROW WHEN (NEW."groupId" IS NULL)
      EXECUTE FUNCTION "flags_fill_group_id"()`);
    await queryRunner.query(
      `UPDATE "flags" SET "groupId" = "id" WHERE "groupId" IS NULL`,
    );
    await queryRunner.query(
      `ALTER TABLE "flags" ALTER COLUMN "groupId" SET NOT NULL`,
    );
    await queryRunner.query(
      `CREATE UNIQUE INDEX "IDX_flags_group_festival" ON "flags" ("groupId", "festivalId")`,
    );
  }

  /** 묶음 정보만 사라진다. 페스티벌별 행은 각각의 깃발로 남는다. */
  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "IDX_flags_group_festival"`);
    await queryRunner.query(
      `DROP TRIGGER "TRG_flags_fill_group_id" ON "flags"`,
    );
    await queryRunner.query(`DROP FUNCTION "flags_fill_group_id"()`);
    await queryRunner.query(`ALTER TABLE "flags" DROP COLUMN "groupId"`);
  }
}
