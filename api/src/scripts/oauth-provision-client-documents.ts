#!/usr/bin/env tsx
//
// Provision `oauth_clients` rows from allowlisted client metadata documents.
//
// Reads `OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_JSON` (empty/unset = nothing to do),
// fetches each approved document within fixed bounds, validates it, and upserts
// its row with the registration builder's values plus the provenance stamp.
// An unchanged document revalidates; a changed digest waits for
// `OAUTH_CIMD_PROMOTE_DIGEST`; a hand-registered row also needs
// `OAUTH_CIMD_ADOPT_CLIENT_ID`. `--disable-withdrawn` narrows managed rows
// whose entry left the allowlist. Other rows are never touched.
import { pathToFileURL } from 'node:url';
import { eq, isNotNull } from 'drizzle-orm';

import { db, pool } from '../db/client';
import { oauthClients } from '../db/schema';
import {
  buildDisabledOAuthClientDocumentEnv,
  buildOAuthClientDocumentRegistrationEnv,
  decideOAuthClientDocumentReconcile,
  fetchOAuthClientDocument,
  OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_ENV,
  parseOAuthClientDocumentsAllowlist,
  validateOAuthClientDocument,
  type OAuthClientDocumentAllowlistEntry,
  type StoredOAuthClientDocumentState,
  type ValidatedOAuthClientDocument,
} from '../services/auth/oauth-client-documents';
import {
  buildOAuthClientRegistration,
  resolvePolicyUpdate,
  resolveTenantWrite,
  type OAuthClientRegistrationValues,
} from './oauth-register-client';

type StoredClientRow = Pick<typeof oauthClients.$inferSelect,
  | 'allowedScopes' | 'allowedUserIds' | 'clientId' | 'clientMetadataCheckedAt' | 'clientMetadataDocumentDigest'
  | 'clientMetadataDocumentUrl' | 'grantTypes' | 'magicLinkSignIn' | 'name' | 'redirectUris'
  | 'requiredAcr' | 'resourceIndicators' | 'requireTenant' | 'tenantId' | 'tokenEndpointAuthMethod'>;

const STORED_COLUMNS = {
  allowedScopes: oauthClients.allowedScopes,
  allowedUserIds: oauthClients.allowedUserIds,
  clientId: oauthClients.clientId,
  clientMetadataCheckedAt: oauthClients.clientMetadataCheckedAt,
  clientMetadataDocumentDigest: oauthClients.clientMetadataDocumentDigest,
  clientMetadataDocumentUrl: oauthClients.clientMetadataDocumentUrl,
  grantTypes: oauthClients.grantTypes,
  magicLinkSignIn: oauthClients.magicLinkSignIn,
  name: oauthClients.name,
  redirectUris: oauthClients.redirectUris,
  requiredAcr: oauthClients.requiredAcr,
  resourceIndicators: oauthClients.resourceIndicators,
  requireTenant: oauthClients.requireTenant,
  tenantId: oauthClients.tenantId,
  tokenEndpointAuthMethod: oauthClients.tokenEndpointAuthMethod,
};

const readStoredClient = async (clientId: string): Promise<StoredClientRow | null> => {
  const [row] = await db.select(STORED_COLUMNS).from(oauthClients)
    .where(eq(oauthClients.clientId, clientId)).limit(1);
  return row ?? null;
};

const toStoredDocumentState = (row: StoredClientRow | null): StoredOAuthClientDocumentState | null =>
  row ? { digest: row.clientMetadataDocumentDigest, documentUrl: row.clientMetadataDocumentUrl } : null;

/** One-line differences between a stored row and the incoming local policy (adoption log). */
const describePolicyDiff = (stored: StoredClientRow, values: OAuthClientRegistrationValues): string[] => {
  const lines: string[] = [];
  const compare = (field: string, before: unknown, after: unknown): void => {
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      lines.push(`  ${field}: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
    }
  };
  compare('name', stored.name, values.name);
  compare('redirectUris', stored.redirectUris, values.redirectUris);
  compare('allowedScopes', stored.allowedScopes, values.allowedScopes);
  compare('resourceIndicators', stored.resourceIndicators, values.resourceIndicators);
  compare('grantTypes', stored.grantTypes, values.grantTypes);
  compare('tokenEndpointAuthMethod', stored.tokenEndpointAuthMethod, values.tokenEndpointAuthMethod);
  return lines;
};

interface DocumentStamp {
  checkedAt: Date;
  digest: string | null;
  documentUrl: string | null;
}

/** The registration script's upsert, plus the document provenance stamp. */
const upsertClientDocumentRow = async (
  values: OAuthClientRegistrationValues,
  stored: StoredClientRow | null,
  stamp: DocumentStamp,
): Promise<void> => {
  const policy = resolvePolicyUpdate(
    stored ? {
      allowedUserIds: stored.allowedUserIds ?? [],
      grantTypes: stored.grantTypes,
      requiredAcr: stored.requiredAcr ?? null,
      tenantId: stored.tenantId,
    } : null,
    {
      allowedUserIds: values.allowedUserIds,
      grantTypes: values.grantTypes,
      requiredAcr: values.requiredAcr,
      tenantId: values.tenantId,
    },
  );
  const requireTenant = values.requireTenant ?? stored?.requireTenant ?? true;
  const magicLinkSignIn = values.magicLinkSignIn ?? stored?.magicLinkSignIn ?? false;
  const tenantWrite = resolveTenantWrite(stored?.tenantId, policy.tenantId ?? values.tenantId);
  const row = {
    ...values,
    allowedUserIds: policy.allowedUserIds,
    clientMetadataCheckedAt: stamp.checkedAt,
    clientMetadataDocumentDigest: stamp.digest,
    clientMetadataDocumentUrl: stamp.documentUrl,
    magicLinkSignIn,
    requireTenant,
    requiredAcr: policy.requiredAcr,
    tenantId: tenantWrite.tenantId,
  };
  await db.insert(oauthClients).values(row).onConflictDoUpdate({
    set: {
      allowedScopes: row.allowedScopes,
      allowedUserIds: row.allowedUserIds,
      clientMetadataCheckedAt: row.clientMetadataCheckedAt,
      clientMetadataDocumentDigest: row.clientMetadataDocumentDigest,
      clientMetadataDocumentUrl: row.clientMetadataDocumentUrl,
      clientSecretHash: row.clientSecretHash,
      dpopBoundAccessTokens: row.dpopBoundAccessTokens,
      grantTypes: policy.grantTypes ?? values.grantTypes,
      magicLinkSignIn,
      name: row.name,
      redirectUris: row.redirectUris,
      requirePkce: row.requirePkce,
      requireTenant,
      requiredAcr: policy.requiredAcr,
      resourceIndicators: row.resourceIndicators,
      responseTypes: row.responseTypes,
      tenantId: tenantWrite.tenantId,
      tokenEndpointAuthMethod: row.tokenEndpointAuthMethod,
      updatedAt: row.updatedAt,
    },
    target: oauthClients.clientId,
  });
};

export interface OAuthClientDocumentProvisionResult {
  clientId: string;
  decision: string;
}

const envFlag = (source: NodeJS.ProcessEnv, args: string[], flag: string, envName: string): string | null => {
  const fromArgs = args.find((arg) => arg.startsWith(`${flag}=`))?.slice(flag.length + 1);
  return fromArgs ?? source[envName] ?? null;
};

/**
 * Reconcile every allowlist entry once. A failed fetch or validation leaves the
 * stored row untouched and is reported; a changed digest or an unmanaged row is
 * reported with the digest to present back, and writes nothing.
 */
export const provisionOAuthClientDocuments = async (
  source: NodeJS.ProcessEnv = process.env,
  options: { adoptClientId?: string | null; args?: string[]; disableWithdrawn?: boolean; promoteDigest?: string | null } = {},
): Promise<{ failures: string[]; results: OAuthClientDocumentProvisionResult[] }> => {
  const args = options.args ?? [];
  const entries = parseOAuthClientDocumentsAllowlist(source[OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_ENV]);
  const adoptClientId = options.adoptClientId ?? envFlag(source, args, '--adopt', 'OAUTH_CIMD_ADOPT_CLIENT_ID');
  const promoteDigest = options.promoteDigest ?? envFlag(source, args, '--promote-digest', 'OAUTH_CIMD_PROMOTE_DIGEST');
  const results: OAuthClientDocumentProvisionResult[] = [];
  const failures: string[] = [];
  const reconcileEntry = async (entry: OAuthClientDocumentAllowlistEntry): Promise<void> => {
    const stored = await readStoredClient(entry.clientId);
    const validated: ValidatedOAuthClientDocument = validateOAuthClientDocument(
      await fetchOAuthClientDocument(entry.documentUrl), entry,
    );
    const decision = decideOAuthClientDocumentReconcile({
      adoptClientId,
      entry,
      promoteDigest,
      stored: toStoredDocumentState(stored),
      validated,
    });
    if (decision === 'review_required' || decision === 'refuse_unmanaged') {
      failures.push(`${entry.clientId}: ${decision} (digest ${validated.digest})`);
      results.push({ clientId: entry.clientId, decision });
      return;
    }
    const values = buildOAuthClientRegistration(buildOAuthClientDocumentRegistrationEnv(entry, validated));
    if (decision === 'adopt' && stored) {
      console.log(`Adopting ${entry.clientId}; policy changes:`);
      for (const line of describePolicyDiff(stored, values)) console.log(line);
    }
    await upsertClientDocumentRow(values, stored, {
      checkedAt: new Date(),
      digest: validated.digest,
      documentUrl: entry.documentUrl,
    });
    results.push({ clientId: entry.clientId, decision });
  };
  for (const entry of entries) {
    try {
      await reconcileEntry(entry);
    } catch (error) {
      failures.push(`${entry.clientId}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (options.disableWithdrawn) {
    const approved = new Set(entries.map((entry) => entry.clientId));
    const managed = await db.select(STORED_COLUMNS).from(oauthClients)
      .where(isNotNull(oauthClients.clientMetadataDocumentUrl));
    for (const row of managed) {
      if (approved.has(row.clientId)) continue;
      const values = buildOAuthClientRegistration(buildDisabledOAuthClientDocumentEnv(row));
      await upsertClientDocumentRow(values, row, {
        checkedAt: new Date(),
        digest: row.clientMetadataDocumentDigest,
        documentUrl: row.clientMetadataDocumentUrl,
      });
      results.push({ clientId: row.clientId, decision: 'disable' });
    }
  }
  return { failures, results };
};

const main = async (): Promise<void> => {
  const args = process.argv.slice(2);
  const { failures, results } = await provisionOAuthClientDocuments(process.env, {
    args,
    disableWithdrawn: args.includes('--disable-withdrawn'),
  });
  for (const result of results) console.log(`${result.clientId}: ${result.decision}`);
  if (results.length === 0 && failures.length === 0) {
    console.log('Client document allowlist is empty: nothing to provision.');
  }
  for (const failure of failures) console.error(`FAILED ${failure}`);
  if (failures.length > 0) process.exitCode = 1;
};

const entrypoint = process.argv[1];
const invokedDirectly = entrypoint !== undefined && import.meta.url === pathToFileURL(entrypoint).href;

if (invokedDirectly) {
  try {
    await main();
  } catch (error) {
    console.error('Failed to provision client document rows:', error);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}
