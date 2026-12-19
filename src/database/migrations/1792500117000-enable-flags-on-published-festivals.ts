import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * 자동 발행 축제는 flagsEnabled=false로 시작해 운영 앱에서 깃발을 만들 수 없었다.
 * 깃발 기능이 꺼진 모든 축제를 켜고, 발행본은 새 팩 버전으로 올려 앱이 다시 받게 한다.
 */
export class EnableFlagsOnPublishedFestivals1792500117000 implements MigrationInterface {
  name = 'EnableFlagsOnPublishedFestivals1792500117000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE admin_festivals
       SET draft = jsonb_set(draft, '{flagsEnabled}', 'true'::jsonb)
       WHERE draft->>'flagsEnabled' = 'false'`,
    );
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const rows = (await queryRunner.query(
      `UPDATE admin_festivals
       SET "publishedVersion" = "publishedVersion" + 1,
           published = published
             || jsonb_build_object(
               'flagsEnabled', true,
               'packVersion', "publishedVersion" + 1,
               'packUpdatedAt', $1::text)
       WHERE published IS NOT NULL AND published->>'flagsEnabled' = 'false'
       RETURNING id, "publishedVersion", published`,
      [now],
    )) as [
      { id: string; publishedVersion: number; published: unknown }[],
      number,
    ];
    for (const row of rows[0] ?? []) {
      const pack = JSON.stringify(row.published);
      await queryRunner.query(
        `INSERT INTO admin_festival_versions
           ("festivalId", "packVersion", pack, "publishedBy", note, "sizeBytes")
         VALUES ($1, $2, $3::jsonb, NULL, 'Enable flags', $4)
         ON CONFLICT DO NOTHING`,
        [row.id, row.publishedVersion, pack, Buffer.byteLength(pack)],
      );
    }
  }

  async down(): Promise<void> {
    // 깃발 기능을 다시 끄면 그사이 만든 깃발이 팩에서 사라진다. 되돌리지 않는다.
  }
}
