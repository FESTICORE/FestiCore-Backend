/** Correlated predicate for a flags row aliased as f and the viewer ID at $1. */
export const FLAG_BLOCKED_FOR_VIEWER = `
  NOT EXISTS (SELECT 1 FROM "flag_bearers" me
              WHERE me."flagId" = f."id" AND me."userId" = $1)
  AND NOT EXISTS (SELECT 1 FROM "flag_block_exceptions" e
                  WHERE e."userId" = $1 AND e."flagId" = f."id")
  AND EXISTS (SELECT 1 FROM "user_blocks" ub
              WHERE ub."userId" = $1
                AND (ub."blockedUserId" = f."ownerId"
                  OR EXISTS (SELECT 1 FROM "flag_bearers" fb
                             WHERE fb."flagId" = f."id"
                               AND fb."userId" = ub."blockedUserId")))
`;
