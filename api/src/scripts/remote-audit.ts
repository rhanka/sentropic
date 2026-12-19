import type { CmIdentityTransaction } from '../services/identity/cm-transaction';
import { REMOTE_CLIENT_ID as id } from './remote-client-id';

export const policies = async (tx: CmIdentityTransaction) => (await tx.hostTransaction.query<{
  client_id: string; sha256: string;
}>(`SELECT client_id, encode(sha256(convert_to((to_jsonb(c) -
      ARRAY['id','client_secret_hash','created_at','updated_at'])::text, 'UTF8')), 'hex') AS sha256
    FROM public.oauth_clients c ORDER BY client_id COLLATE "C"`)).rows;

export const remoteHash = (rows: Awaited<ReturnType<typeof policies>>) =>
  rows.find(row => row.client_id === id)?.sha256 ?? null;

export const noRevocations = { codes: 0, tokens: 0, refreshFamilies: 0, protocolConsents: 0, consents: 0 };
export interface RemoteAuditContext {
  actorId: string;
  policyBefore: string | null;
  policyAfter: string | null;
}

export function auditRemote(tx: CmIdentityTransaction, kind: 'disabled' | 'grants_revoked' | 'consent_revoked' | 'enabled',
  { actorId, policyBefore, policyAfter }: RemoteAuditContext, counts: typeof noRevocations,
  grant?: { userId: string; consentId: string }) {
  return tx.stores.audit.append({
    at: new Date().toISOString(), kind: `oauth.remote.${kind}`, actorId, subjectId: grant?.userId,
    detail: JSON.stringify({ clientId: id, policyBefore, policyAfter, counts, consentId: grant?.consentId }),
  });
}
