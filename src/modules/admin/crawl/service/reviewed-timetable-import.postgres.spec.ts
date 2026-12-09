import { randomUUID } from 'node:crypto';
import { copyFileSync, mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { DataSource } from 'typeorm';
import { ReviewedTimetableImportService } from './reviewed-timetable-import.service';

const url = process.env.LIVE_ACTIVITY_PG_URL;
const describePostgres = url ? describe : describe.skip;

describePostgres('공식 시간표 판독본 반영 (PostgreSQL)', () => {
  const schema = `reviewed_timetable_${randomUUID().replaceAll('-', '_')}`;
  let admin: DataSource;
  let db: DataSource;
  const record = jest.fn();
  const requestAfterCrawl = jest.fn();
  let service: ReviewedTimetableImportService;

  beforeAll(async () => {
    admin = await new DataSource({ type: 'postgres', url }).initialize();
    await admin.query(`CREATE SCHEMA "${schema}"`);
    db = await new DataSource({ type: 'postgres', url, schema }).initialize();
    await db.query(`SET search_path TO "${schema}"`);
    await db.query(`CREATE TABLE crawl_sources (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "festivalId" varchar(32), kind varchar NOT NULL, url varchar NOT NULL,
      parser varchar NOT NULL, "parserConfig" jsonb NOT NULL DEFAULT '{}',
      enabled boolean NOT NULL DEFAULT true, status varchar NOT NULL DEFAULT 'ok',
      "createdAt" timestamptz NOT NULL DEFAULT now())`);
    await db.query(`CREATE TABLE crawl_runs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "sourceId" uuid NOT NULL,
      "startedAt" timestamptz NOT NULL DEFAULT now(), "finishedAt" timestamptz,
      result varchar NOT NULL DEFAULT 'running', "contentHash" varchar)`);
    await db.query(`CREATE TABLE crawl_timetable_revisions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(), "sourceId" uuid NOT NULL,
      "runId" uuid NOT NULL, "festivalSourceUrl" varchar(2048) NOT NULL,
      "sourceUrl" varchar(2048) NOT NULL, "imageId" uuid,
      "contentHash" varchar(64) NOT NULL, "parserHash" varchar(64) NOT NULL,
      sets jsonb NOT NULL, status varchar(16) NOT NULL DEFAULT 'pending',
      "createdAt" timestamptz NOT NULL DEFAULT now(), "verifiedAt" timestamptz,
      "verifiedBy" uuid)`);
    service = new ReviewedTimetableImportService(
      db,
      { record } as never,
      { requestAfterCrawl } as never,
      { get: () => undefined } as never,
    );
  });

  afterAll(async () => {
    await db?.destroy();
    await admin?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin?.destroy();
  });

  it('imports each official day once and asks for automatic publication', async () => {
    // 다른 축제 판독본이 늘어도 이 검사가 흔들리지 않게 히어로 락 판독본만 따로 둔다.
    const dir = mkdtempSync(join(tmpdir(), 'reviewed-timetable-'));
    copyFileSync(
      resolve('.spec/data/hero-rock-incheon-2026-timetable.tsv'),
      join(dir, 'hero-rock-incheon-2026-timetable.tsv'),
    );
    await expect(service.importAll(dir)).resolves.toBe(3);
    await expect(service.importAll(dir)).resolves.toBe(0);
    expect(requestAfterCrawl).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(3);
    const rows = await db.query<
      { date: string; count: number; status: string; enabled: boolean }[]
    >(`SELECT s."parserConfig"->>'date' AS date,
         jsonb_array_length(r.sets)::int AS count, r.status, s.enabled
       FROM crawl_timetable_revisions r JOIN crawl_sources s ON s.id = r."sourceId"
       WHERE r."festivalSourceUrl" = 'https://ticket.melon.com/performance/index.htm?prodId=214033'
       ORDER BY 1`);
    expect(rows).toEqual([
      { date: '2026-12-18', count: 16, status: 'verified', enabled: false },
      { date: '2026-12-19', count: 16, status: 'verified', enabled: false },
      { date: '2026-12-20', count: 17, status: 'verified', enabled: false },
    ]);
  });
});
