import type { EntityManager } from 'typeorm';

export async function blockedCrewMemberIds(
  db: Pick<EntityManager, 'query'>,
  viewerId: string,
  ownerId: string,
): Promise<ReadonlySet<string>> {
  const rows = await db.query<{ blockedUserId: string }[]>(
    'SELECT "blockedUserId" FROM "crew_member_blocks" WHERE "userId" = $1 AND "blockedUserId" <> $2',
    [viewerId, ownerId],
  );
  return new Set(rows.map((row) => row.blockedUserId));
}
