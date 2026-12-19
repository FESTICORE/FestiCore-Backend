import { MigrationInterface, QueryRunner } from 'typeorm';

const HAS_PUBLIC_FLAG = `EXISTS (
  SELECT 1 FROM flags flag
  WHERE flag."festivalId" = admin_festivals.id
    AND flag.visibility = 'public' AND NOT flag.hidden AND NOT flag."ownerPaused"
)`;

/**
 * 수집으로 자동 발행된 축제는 flagsEnabled=false로 시작해, 그 축제에 만든 깃발이 팩에 들어가지 않았다.
 * 공개 깃발이 실제로 만들어진 축제만 깃발 기능을 켠다. 깃발은 부팅 때 FlagPackSyncService가 팩에 채운다.
 */
export class EnableFlagsForFestivalsWithFlags1792500116000 implements MigrationInterface {
  name = 'EnableFlagsForFestivalsWithFlags1792500116000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE admin_festivals
       SET draft = jsonb_set(draft, '{flagsEnabled}', 'true'::jsonb),
           published = CASE WHEN published IS NULL THEN NULL
             ELSE jsonb_set(published, '{flagsEnabled}', 'true'::jsonb) END
       WHERE (draft->>'flagsEnabled' = 'false' OR published->>'flagsEnabled' = 'false')
         AND ${HAS_PUBLIC_FLAG}`,
    );
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    // 팩에 깃발이 아직 없는 경우에만 되돌린다(flagsEnabled=false는 빈 flags를 요구한다).
    await queryRunner.query(
      `UPDATE admin_festivals
       SET draft = jsonb_set(draft, '{flagsEnabled}', 'false'::jsonb),
           published = CASE WHEN published IS NULL THEN NULL
             ELSE jsonb_set(published, '{flagsEnabled}', 'false'::jsonb) END
       WHERE ${HAS_PUBLIC_FLAG}
         AND jsonb_array_length(COALESCE(draft->'flags', '[]'::jsonb)) = 0
         AND jsonb_array_length(COALESCE(published->'flags', '[]'::jsonb)) = 0`,
    );
  }
}
