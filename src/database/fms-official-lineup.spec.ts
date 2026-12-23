import { QueryRunner } from 'typeorm';
import { FmsOfficialLineup1792500121000 } from './migrations/1792500121000-fms-official-lineup';

it('fills the open FIRST MUSIC STATION candidate only when it has no artists', async () => {
  const query = jest.fn().mockResolvedValue([]);
  await new FmsOfficialLineup1792500121000().up({
    query,
  } as unknown as QueryRunner);
  const [sql, [url, artists]] = query.mock.calls[0] as [string, string[]];
  expect(url).toBe('https://world.nol.com/en/ticket/products/26016908');
  expect(JSON.parse(artists)).toHaveLength(17);
  expect(sql).toContain(`"status" = 'open'`);
  expect(sql).toContain(`? 'artists'`);
});
