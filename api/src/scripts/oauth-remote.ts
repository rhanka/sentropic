import { pathToFileURL } from 'node:url';
import { pool } from '../db/client';
import {
  describeCmTransactionFailure, runCmIdentityRead, runCmIdentityWrite, type CmIdentityTransaction,
} from '../services/identity/cm-transaction';
import { REMOTE_CLIENT_ID as id } from './remote-client-id';

const policies = async (tx: CmIdentityTransaction) => (await tx.hostTransaction.query<{
  client_id: string; sha256: string;
}>(`SELECT client_id, encode(sha256(convert_to((to_jsonb(c) -
      ARRAY['id','client_secret_hash','created_at','updated_at'])::text, 'UTF8')), 'hex') AS sha256
    FROM public.oauth_clients c ORDER BY client_id COLLATE "C"`)).rows;

const liveConsents = async (tx: CmIdentityTransaction) => (await tx.hostTransaction.query<{
  user_id: string; consent_id: string;
}>(`SELECT user_id, consent_id FROM cm_identity.cm_oauth_consents
    WHERE client_id = $1 AND revoked_at IS NULL ORDER BY user_id, consent_id`, [id])).rows;

async function verifyAbsent(tx: CmIdentityTransaction) {
  const result = await tx.hostTransaction.query(`SELECT 1 FROM public.oauth_clients WHERE client_id = $1
    UNION ALL SELECT 1 FROM public.authorization_codes WHERE client_id = $1
    UNION ALL SELECT 1 FROM public.oauth_refresh_tokens WHERE client_id = $1
    UNION ALL SELECT 1 FROM public.oauth_tokens WHERE client_id = $1
    UNION ALL SELECT 1 FROM public.oauth_consents WHERE client_id = $1
    LIMIT 1`, [id]);
  if (result.rowCount || (await liveConsents(tx)).length) throw new Error('Remote grant or client remains');
}

export async function remoteOAuth(action: string, namespace: string) {
  if (namespace !== 'sentropic-preprod' && namespace !== 'sentropic') throw new Error('Invalid IdP namespace');
  if (!['capture', 'disable', 'verify'].includes(action)) throw new Error('Invalid Remote operation');
  const prefix = namespace === 'sentropic-preprod' ? 'preprod.' : '';
  const redirect = `https://${prefix}remote.sent-tech.ca/auth/callback`;
  const perform = async (tx: CmIdentityTransaction) => {
    const client = tx.hostTransaction;
    const { rows: [row] } = await client.query<{ redirect_uris: string[]; tenant_id: string }>(
      'SELECT redirect_uris, tenant_id FROM public.oauth_clients WHERE client_id = $1', [id]);
    if (row && (row.tenant_id !== 'sentropic' || row.redirect_uris.length !== 1 || row.redirect_uris[0] !== redirect)) {
      throw new Error('Remote tenant or callback mismatch');
    }
    if ((await client.query('SELECT 1 FROM public.service_clients WHERE client_id = $1', [id])).rowCount) {
      throw new Error('Service client collision');
    }

    const before = await policies(tx);
    if (action === 'capture') {
      if (!row) throw new Error('No Remote registration');
      return { namespace, action, redirect, policies: before };
    }
    if (action === 'disable') {
      const at = new Date().toISOString();
      for (const grant of await liveConsents(tx)) {
        await tx.lockSubject(grant.user_id);
        await tx.stores.oauth.revokeConsent(grant.consent_id, at);
        await tx.advanceSubjectRevision(grant.user_id, at, false);
      }
      // FK cascades remove codes, token metadata, refresh families and protocol consents.
      await client.query('DELETE FROM public.oauth_clients WHERE client_id = $1', [id]);
    }
    await verifyAbsent(tx);
    const after = await policies(tx);
    if (JSON.stringify(before.filter(c => c.client_id !== id)) !== JSON.stringify(after)) {
      throw new Error('Unrelated policy changed');
    }
    return { namespace, action, remote: 'absent', grants: 0, policies: after };
  };
  // Drain in-flight IdP writers before the serializable deletion snapshot.
  return action === 'disable' ? runCmIdentityWrite(perform, { exclusive: true }) : runCmIdentityRead(perform);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(await remoteOAuth(process.argv[2] ?? '', process.env.POD_NAMESPACE ?? '')));
  } catch (error) {
    console.error('Remote OAuth operation refused', describeCmTransactionFailure(error));
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
