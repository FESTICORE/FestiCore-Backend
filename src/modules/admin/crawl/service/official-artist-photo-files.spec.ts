import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import sharp from 'sharp';
import {
  OFFICIAL_ARTIST_PHOTO_FILE_SEED,
  OfficialArtistPhotoFileImportService,
} from './official-artist-photo-file-import.service';
import { parseOfficialArtistPhotoFiles } from './official-artist-photo-files';

const MELON = 'https://ticket.melon.com/performance/index.htm?prodId=214033';
const HEAD =
  '# format=festicore-official-artist-photo-files-v1\nfestivalSourceUrl\tartistName\tfile\tofficialSourceUrl\tevidence\n';
const ROW = `${MELON}\t아월\tourr.jpg\thttps://www.instagram.com/p/DeEZSZsEzyI/\t공식 계정 게시물`;

describe('parseOfficialArtistPhotoFiles', () => {
  it('다른 형식은 null', () => {
    expect(parseOfficialArtistPhotoFiles('# format=other\n')).toBeNull();
  });

  it('행을 읽는다', () => {
    expect(parseOfficialArtistPhotoFiles(HEAD + ROW)).toEqual([
      {
        festivalSourceUrl: MELON,
        artistName: '아월',
        file: 'ourr.jpg',
        officialSourceUrl: 'https://www.instagram.com/p/DeEZSZsEzyI/',
        evidence: '공식 계정 게시물',
      },
    ]);
  });

  it.each([
    ['허용하지 않은 축제 출처', ROW.replace(MELON, 'https://example.com/a')],
    [
      'http 공식 출처',
      ROW.replace('https://www.instagram', 'http://www.instagram'),
    ],
    ['경로가 들어간 파일 이름', ROW.replace('ourr.jpg', '../ourr.jpg')],
    ['근거 없음', ROW.replace('\t공식 계정 게시물', '\t ')],
    ['중복 행', `${ROW}\n${ROW}`],
  ])('%s은 거부한다', (_name, body) => {
    expect(() => parseOfficialArtistPhotoFiles(HEAD + body)).toThrow();
  });

  it('저장소의 목록과 사진 파일이 맞다', () => {
    const dir = resolve('.spec/data');
    const rows = parseOfficialArtistPhotoFiles(
      readFileSync(join(dir, 'official-artist-photo-files.tsv'), 'utf8'),
    );
    expect(rows?.length).toBeGreaterThan(0);
    for (const row of rows ?? [])
      expect(
        readFileSync(join(dir, 'artist-photos', row.file)).length,
      ).toBeGreaterThan(0);
  });
});

describe('OfficialArtistPhotoFileImportService', () => {
  async function fixture(existingImage: boolean) {
    const dir = mkdtempSync(join(tmpdir(), 'artist-photo-'));
    mkdirSync(join(dir, 'artist-photos'));
    writeFileSync(
      join(dir, 'artist-photos', 'ourr.jpg'),
      await sharp({
        create: { width: 64, height: 64, channels: 3, background: '#336699' },
      })
        .jpeg()
        .toBuffer(),
    );
    writeFileSync(join(dir, 'official-artist-photo-files.tsv'), HEAD + ROW);
    const manager = {
      query: jest.fn<unknown, [string, unknown[]?]>((sql) =>
        sql.includes('crawl_runs') ? [{ id: 'run_1' }] : [],
      ),
    };
    const dataSource = {
      query: jest.fn<unknown, [string, unknown[]?]>((sql) => {
        if (sql.includes('FROM crawl_sources')) return [];
        if (sql.includes('INSERT INTO crawl_sources')) return [{ id: 'src_1' }];
        if (sql.includes('FROM crawl_images'))
          return existingImage ? [{ id: 'img_1' }] : [];
        return [];
      }),
      transaction: jest.fn((run: (m: typeof manager) => unknown) =>
        run(manager),
      ),
    };
    const storage = { saveCrawlImage: jest.fn() };
    const autoPublish = { requestAfterCrawl: jest.fn() };
    const service = new OfficialArtistPhotoFileImportService(
      dataSource as never,
      storage as never,
      autoPublish as never,
      { get: () => undefined } as never,
    );
    return { dir, service, dataSource, manager, storage, autoPublish };
  }

  it('새 사진을 WebP로 저장하고 공개 정책을 통과하는 소스로 등록한 뒤 자동 발행을 요청한다', async () => {
    const { dir, service, dataSource, manager, storage, autoPublish } =
      await fixture(false);
    await expect(service.importAll(dir)).resolves.toBe(1);
    const insertSource = dataSource.query.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO crawl_sources'),
    )!;
    expect(insertSource[0]).toContain("true, 'disabled'");
    expect(JSON.parse(String((insertSource[1] as unknown[])[1]))).toMatchObject(
      {
        seed: OFFICIAL_ARTIST_PHOTO_FILE_SEED,
        festivalSourceUrl: MELON,
        artistName: '아월',
      },
    );
    expect(storage.saveCrawlImage).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Buffer),
      'image/webp',
    );
    const insertImage = manager.query.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO crawl_images'),
    )!;
    expect((insertImage[1] as unknown[])[2]).toBe(
      'https://www.instagram.com/p/DeEZSZsEzyI/',
    );
    expect(autoPublish.requestAfterCrawl).toHaveBeenCalledTimes(1);
  });

  it('같은 사진은 다시 넣지 않는다', async () => {
    const { dir, service, storage, autoPublish } = await fixture(true);
    await expect(service.importAll(dir)).resolves.toBe(0);
    expect(storage.saveCrawlImage).not.toHaveBeenCalled();
    expect(autoPublish.requestAfterCrawl).not.toHaveBeenCalled();
  });

  it('사진 파일이 없으면 그 행만 건너뛴다', async () => {
    const { dir, service } = await fixture(false);
    writeFileSync(
      join(dir, 'official-artist-photo-files.tsv'),
      HEAD + ROW.replace('ourr.jpg', 'missing.jpg'),
    );
    await expect(service.importAll(dir)).resolves.toBe(0);
  });
});
