import { oauthTenantStoreV1 } from '@sentropic/cluster-mesh';
import type { CmIdentityTransaction } from '../services/identity/cm-transaction';
import { REMOTE_CLIENT_ID as id } from './remote-client-id';
import { auditRemote, noRevocations, type RemoteAuditContext } from './remote-audit';

// Replica grants can exist without a matching application protocol row.
// Use the same unfiltered subject set as CM replica export, including deleted accounts.
export async function liveConsents(tx: CmIdentityTransaction) {
  const oauth = oauthTenantStoreV1(tx);
  const grants = [];
  for (const { userId } of await tx.stores.accounts.listAccounts()) {
    for (const grant of await oauth.listConsentsForUser(userId)) {
      if (grant.clientId === id && grant.revokedAt === undefined) grants.push(grant);
    }
  }
  return grants;
}

export async function revokeRemoteConsents(tx: CmIdentityTransaction, context: RemoteAuditContext) {
  const at = new Date().toISOString();
  const grants = await liveConsents(tx);
  for (const grant of grants) {
    await tx.lockSubject(grant.userId);
    if (!await tx.stores.oauth.revokeConsent(grant.consentId, at)) throw new Error('Remote consent missing');
    await tx.advanceSubjectRevision(grant.userId, at, false);
    await auditRemote(tx, 'consent_revoked', context, { ...noRevocations, consents: 1 }, grant);
  }
  return grants.length;
}
