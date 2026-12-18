import type { CmIdentityTransaction } from '../services/identity/cm-transaction';
import { REMOTE_CLIENT_ID as id } from './remote-client-id';

export const liveConsents = async (tx: CmIdentityTransaction) => (await tx.hostTransaction.query<{
  user_id: string; consent_id: string;
}>(`SELECT user_id, consent_id FROM cm_identity.cm_oauth_consents
    WHERE client_id = $1 AND revoked_at IS NULL ORDER BY user_id, consent_id`, [id])).rows;

export async function revokeRemoteConsents(tx: CmIdentityTransaction) {
  const at = new Date().toISOString();
  for (const grant of await liveConsents(tx)) {
    await tx.lockSubject(grant.user_id);
    await tx.stores.oauth.revokeConsent(grant.consent_id, at);
    await tx.advanceSubjectRevision(grant.user_id, at, false);
  }
}
