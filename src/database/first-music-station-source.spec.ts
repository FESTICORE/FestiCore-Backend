import { QueryRunner } from 'typeorm';
import { FirstMusicStationSource1792500120000 } from './migrations/1792500120000-first-music-station-source';

describe('FIRST MUSIC STATION source migration', () => {
  const url = 'https://world.nol.com/en/ticket/products/26016908';

  it('registers the public detail once and rolls back only an unused source', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const migration = new FirstMusicStationSource1792500120000();
    await migration.up({ query } as unknown as QueryRunner);
    await migration.down({ query } as unknown as QueryRunner);
    const [up, down] = query.mock.calls as [string, string[]][];
    expect(up[1]).toEqual([url]);
    expect(up[0]).toContain('NOT EXISTS');
    expect(down[1]).toEqual([url]);
    for (const table of [
      'crawl_runs',
      'crawl_proposals',
      'crawl_images',
      'crawl_alerts',
    ])
      expect(down[0]).toContain(table);
  });
});
