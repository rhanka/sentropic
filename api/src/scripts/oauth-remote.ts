import { pathToFileURL } from 'node:url';
import { liveConsents, revokeRemoteConsents } from './remote-consents';
import { pool } from '../db/client';
import {
  currentCmIdentityTransaction, describeCmTransactionFailure, runCmIdentityRead, runCmIdentityWrite,
  type CmIdentityTransaction,
} from '../services/identity/cm-transaction';
import { REMOTE_CLIENT_ID as id } from './remote-client-id';
import { auditRemote, policies, remoteHash, type RemoteAuditContext } from './remote-audit';

async function revokeGrants(tx: CmIdentityTransaction, context: RemoteAuditContext) {
  const { rows: [counts] } = await tx.hostTransaction.query<{
    codes: number; tokens: number; refreshFamilies: number; protocolConsents: number;
  }>(`SELECT
    (SELECT count(*)::int FROM public.authorization_codes WHERE client_id = $1) AS codes,
    (SELECT count(*)::int FROM public.oauth_tokens WHERE client_id = $1) AS tokens,
    (SELECT count(DISTINCT family_id)::int FROM public.oauth_refresh_tokens WHERE client_id = $1) AS "refreshFamilies",
    (SELECT count(*)::int FROM public.oauth_consents WHERE client_id = $1) AS "protocolConsents"`, [id]);
  return { ...counts, consents: await revokeRemoteConsents(tx, context) };
}

async function verifyAbsent(tx: CmIdentityTransaction, keepClient: boolean) {
  const result = await tx.hostTransaction.query(`SELECT 1 FROM public.oauth_clients WHERE client_id = $1 AND NOT $2
    UNION ALL SELECT 1 FROM public.authorization_codes WHERE client_id = $1
    UNION ALL SELECT 1 FROM public.oauth_refresh_tokens WHERE client_id = $1
    UNION ALL SELECT 1 FROM public.oauth_tokens WHERE client_id = $1
    UNION ALL SELECT 1 FROM public.oauth_consents WHERE client_id = $1
    LIMIT 1`, [id, keepClient]);
  if (result.rowCount || (await liveConsents(tx)).length) throw new Error('Remote grant or client remains');
}

export async function remoteOAuth(action: string, namespace: string, { dryRun = false } = {}) {
  if (namespace !== 'sentropic-preprod' && namespace !== 'sentropic') throw new Error('Invalid IdP namespace');
  if (!['capture', 'disable', 'revoke', 'verify'].includes(action)) throw new Error('Invalid Remote operation');
  const write = action === 'disable' || action === 'revoke';
  if (dryRun && (!write || currentCmIdentityTransaction())) throw new Error('Dry run requires its own write transaction');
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
    const keepClient = action === 'revoke';
    const policyBefore = remoteHash(before);
    const context = { actorId: `oauth-remote:${namespace}`, policyBefore, policyAfter: keepClient ? policyBefore : null };
    const counts = write ? await revokeGrants(tx, context) : undefined;
    if (action === 'disable') {
      // FK cascades remove codes, token metadata, refresh families and protocol consents.
      await client.query('DELETE FROM public.oauth_clients WHERE client_id = $1', [id]);
    } else if (keepClient) {
      await client.query('DELETE FROM public.authorization_codes WHERE client_id = $1', [id]);
      await client.query('DELETE FROM public.oauth_tokens WHERE client_id = $1', [id]);
      await client.query('DELETE FROM public.oauth_refresh_tokens WHERE client_id = $1', [id]);
      await client.query('DELETE FROM public.oauth_consents WHERE client_id = $1', [id]);
    }
    await verifyAbsent(tx, keepClient);
    const after = await policies(tx);
    if (JSON.stringify(keepClient ? before : before.filter(c => c.client_id !== id)) !== JSON.stringify(after)) {
      throw new Error('Unrelated policy changed');
    }
    if (counts) {
      await auditRemote(tx, 'grants_revoked', context, counts);
      if (!keepClient) await auditRemote(tx, 'disabled', context, counts);
    }
    return { namespace, action, remote: keepClient && row ? 'present' : 'absent', grants: 0, policies: after, counts,
      policyBefore, policyAfter: remoteHash(after), outcome: write ? (dryRun ? 'rolled_back' : 'committed') : 'verified' };
  };
  if (!write) return runCmIdentityRead(perform);
  class DryRunRollback extends Error {
    constructor(readonly receipt: Awaited<ReturnType<typeof perform>>) { super('Remote dry run'); }
  }
  // Drain in-flight IdP writers before the serializable deletion snapshot.
  try {
    return await runCmIdentityWrite(async tx => {
      const receipt = await perform(tx);
      if (dryRun) throw new DryRunRollback(receipt);
      return receipt;
    }, { exclusive: true });
  } catch (error) {
    if (!(error instanceof DryRunRollback)) throw error;
    return error.receipt;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [action, mode, ...extra] = process.argv.slice(2);
    const write = action === 'disable' || action === 'revoke';
    if (extra.length || (mode !== undefined && (!write || !['--dry-run', '--commit'].includes(mode)))) {
      throw new Error('Invalid Remote arguments');
    }
    console.log(JSON.stringify(await remoteOAuth(action, process.env.POD_NAMESPACE ?? '', {
      dryRun: write && mode !== '--commit',
    })));
  } catch (error) {
    console.error('Remote OAuth operation refused', describeCmTransactionFailure(error));
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
