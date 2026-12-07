import { readFileSync } from 'fs';
import { resolve } from 'path';
import { OfficialArtistPhotoImportService } from './official-artist-photo-import.service';
import { parseOfficialArtistPhotos } from './official-artist-photos';

const path = resolve('.spec/data/official-artist-photos.tsv');

describe('parseOfficialArtistPhotos', () => {
  it('reads the reviewed official photo sources', () => {
    const rows = parseOfficialArtistPhotos(readFileSync(path, 'utf8'))!;
    expect(rows.length).toBeGreaterThanOrEqual(4);
    expect(rows).toContainEqual(
      expect.objectContaining({
        festivalSourceUrl:
          'https://ticket.melon.com/performance/index.htm?prodId=214033',
        artistName: '드래곤포니',
        pageUrl: 'https://antenna.co.kr/252',
        imageHint: '0ad67fe00d6ad.jpg',
      }),
    );
  });

  it('ignores other formats and rejects unsafe rows', () => {
    expect(parseOfficialArtistPhotos('date\tx')).toBeNull();
    const head =
      '# format=festicore-official-artist-photos-v1\nfestivalSourceUrl\tartistName\tpageUrl\timageHint\tevidence\n';
    for (const row of [
      'https://example.com/f\t팀\thttps://a.test/p\tabcdefgh.jpg\t근거',
      'https://ticket.melon.com/performance/index.htm?prodId=1\t팀\thttp://a.test/p\tabcdefgh.jpg\t근거',
      'https://ticket.melon.com/performance/index.htm?prodId=1\t팀\thttps://a.test/p\tshort\t근거',
      'https://ticket.melon.com/performance/index.htm?prodId=1\t팀\thttps://a.test/p\tabcdefgh.jpg\t',
    ])
      expect(() => parseOfficialArtistPhotos(head + row)).toThrow(
        '공식 사진 출처 형식 오류',
      );
  });
});

describe('OfficialArtistPhotoImportService', () => {
  function setup(existing: unknown[]) {
    const query = jest.fn().mockImplementation((sql: string) => {
      if (sql.startsWith('SELECT')) return existing;
      if (sql.startsWith('INSERT')) return [{ id: 'new-source' }];
      return [];
    });
    const runNow = jest.fn().mockResolvedValue({ runId: 'run' });
    const service = new OfficialArtistPhotoImportService(
      { query } as never,
      { runNow } as never,
      { get: () => undefined } as never,
    );
    return { service, query, runNow };
  }

  it('registers new sources and runs them right away', async () => {
    const { service, runNow, query } = setup([]);
    const changed = await service.importAll(path);
    expect(changed.length).toBeGreaterThanOrEqual(4);
    expect(runNow).toHaveBeenCalledTimes(changed.length);
    const calls = query.mock.calls as [string, unknown[]][];
    const insert = calls.find(([sql]) => sql.startsWith('INSERT'))!;
    const config = JSON.parse(String(insert[1][1])) as Record<string, string>;
    expect(config.seed).toBe('reviewed-artist-photo');
    expect(config.imageHint.length).toBeGreaterThanOrEqual(8);
  });

  it('leaves unchanged sources alone', async () => {
    const rows = parseOfficialArtistPhotos(readFileSync(path, 'utf8'))!;
    const { service, runNow } = setup([]);
    const query = jest
      .fn()
      .mockImplementation((_sql: string, params: unknown[]) => {
        const row = rows.find(
          (r) =>
            r.festivalSourceUrl === params[1] && r.artistName === params[2],
        )!;
        return [{ id: 'x', url: row.pageUrl, imageHint: row.imageHint }];
      });
    (service as unknown as { dataSource: { query: jest.Mock } }).dataSource = {
      query,
    };
    await expect(service.importAll(path)).resolves.toEqual([]);
    expect(runNow).not.toHaveBeenCalled();
  });
});
