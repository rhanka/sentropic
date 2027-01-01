import { eq } from 'drizzle-orm';

import type { db } from '../../db/client';
import { authorizationCodes, oauthConsents, oauthTokens, revokedTokens } from '../../db/schema';

/** Revoke everything a withdrawn client could still spend: token rows, codes, consents. */
export const revokeOAuthClientGrants = async (
  tx: Pick<typeof db, 'delete' | 'insert' | 'select'>,
  clientId: string,
): Promise<void> => {
  const tokenRows = await tx.select({
    expiresAt: oauthTokens.expiresAt,
    jti: oauthTokens.jti,
    tenantId: oauthTokens.tenantId,
    userId: oauthTokens.userId,
  }).from(oauthTokens).where(eq(oauthTokens.clientId, clientId));
  if (tokenRows.length > 0) {
    const now = new Date();
    await tx.insert(revokedTokens).values(tokenRows.map((row) => ({
      clientId,
      expiresAt: row.expiresAt,
      jti: row.jti,
      revokedAt: now,
      tenantId: row.tenantId,
      userId: row.userId,
    }))).onConflictDoNothing();
  }
  await tx.delete(oauthTokens).where(eq(oauthTokens.clientId, clientId));
  await tx.delete(authorizationCodes).where(eq(authorizationCodes.clientId, clientId));
  await tx.delete(oauthConsents).where(eq(oauthConsents.clientId, clientId));
};
