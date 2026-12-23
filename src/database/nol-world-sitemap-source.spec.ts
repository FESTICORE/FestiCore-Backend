import { QueryRunner } from 'typeorm';
import { NolWorldSitemapSource1792500120000 } from './migrations/1792500120000-nol-world-sitemap-source';

describe('NOL World sitemap source migration', () => {
  const sources = [
    [
      'https://world.nol.com/ticket/details/sitemap/en:0.xml',
      'nol-world-sitemap',
    ],
    ['https://world.nol.com/en/ticket/products/26016908', 'ticket-detail'],
  ];

  it('registers each source once and rolls back only unused sources', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const migration = new NolWorldSitemapSource1792500120000();
    await migration.up({ query } as unknown as QueryRunner);
    await migration.down({ query } as unknown as QueryRunner);
    const calls = query.mock.calls as [string, string[]][];
    expect(calls.map((call) => call[1])).toEqual([...sources, ...sources]);
    for (const call of calls.slice(0, 2))
      expect(call[0]).toContain('NOT EXISTS');
    for (const call of calls.slice(2))
      for (const table of [
        'crawl_runs',
        'crawl_proposals',
        'crawl_images',
        'crawl_alerts',
      ])
        expect(call[0]).toContain(table);
  });
});
