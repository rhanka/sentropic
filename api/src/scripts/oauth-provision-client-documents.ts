#!/usr/bin/env tsx
//
// Provision `oauth_clients` rows from allowlisted client metadata documents.
//
// Reads `OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_JSON` (empty/unset = nothing to do),
// fetches each approved document within fixed bounds, validates it, and upserts
// its row with the registration builder's values plus the provenance stamp.
// An unchanged document revalidates; a changed digest waits for
// `OAUTH_CIMD_PROMOTE_DIGEST`. Hand-registered rows are never adopted. Every
// run narrows managed rows whose entry left the allowlist or whose fetch or
// validation failed, and revokes their consents, codes and token rows.
// Other rows are never touched.
import { pathToFileURL } from 'node:url';
import { eq, isNotNull, sql } from 'drizzle-orm';

import { db, pool } from '../db/client';
import {
  authorizationCodes, oauthClients, oauthConsents, oauthTokens, revokedTokens,
} from '../db/schema';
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
  resolveTenantWrite,
  type OAuthClientRegistrationValues,
} from './oauth-register-client';

export type StoredClientRow = Pick<typeof oauthClients.$inferSelect,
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

export interface DocumentStamp {
  checkedAt: Date;
  digest: string | null;
  documentUrl: string | null;
}

/** The observed provenance a conditional write is fenced on. */
export interface DocumentProvenanceExpectation {
  digest: string | null;
  documentUrl: string | null;
}

const expectedProvenance = (stored: StoredClientRow | null): DocumentProvenanceExpectation | null =>
  stored ? { digest: stored.clientMetadataDocumentDigest, documentUrl: stored.clientMetadataDocumentUrl } : null;

/**
 * Write one provisioned row plus its document provenance stamp. Local policy
 * is explicit: the builder values win as-is (no preservation of stored user
 * lists, ACR or grants). `expected === null` is a plain insert, so a row
 * registered concurrently at the same client id fails instead of being
 * overwritten; otherwise the update is fenced on the observed provenance,
 * so a concurrent promotion or withdrawal is never rolled back.
 */
const upsertClientDocumentRow = async (
  values: OAuthClientRegistrationValues,
  stored: StoredClientRow | null,
  stamp: DocumentStamp,
  expected: DocumentProvenanceExpectation | null,
): Promise<void> => {
  const requireTenant = values.requireTenant ?? stored?.requireTenant ?? true;
  const magicLinkSignIn = values.magicLinkSignIn ?? stored?.magicLinkSignIn ?? false;
  const tenantWrite = resolveTenantWrite(stored?.tenantId, values.tenantId);
  const row = {
    ...values,
    clientMetadataCheckedAt: stamp.checkedAt,
    clientMetadataDocumentDigest: stamp.digest,
    clientMetadataDocumentUrl: stamp.documentUrl,
    magicLinkSignIn,
    requireTenant,
    requiredAcr: values.requiredAcr,
    tenantId: tenantWrite.tenantId,
  };
  if (expected === null) {
    await db.insert(oauthClients).values(row);
    return;
  }
  const saved = await db.insert(oauthClients).values(row).onConflictDoUpdate({
    set: {
      allowedScopes: row.allowedScopes,
      allowedUserIds: row.allowedUserIds,
      clientMetadataCheckedAt: row.clientMetadataCheckedAt,
      clientMetadataDocumentDigest: row.clientMetadataDocumentDigest,
      clientMetadataDocumentUrl: row.clientMetadataDocumentUrl,
      clientSecretHash: row.clientSecretHash,
      dpopBoundAccessTokens: row.dpopBoundAccessTokens,
      grantTypes: values.grantTypes,
      magicLinkSignIn,
      name: row.name,
      redirectUris: row.redirectUris,
      requirePkce: row.requirePkce,
      requireTenant,
      requiredAcr: values.requiredAcr,
      resourceIndicators: row.resourceIndicators,
      responseTypes: row.responseTypes,
      tenantId: tenantWrite.tenantId,
      tokenEndpointAuthMethod: row.tokenEndpointAuthMethod,
      updatedAt: row.updatedAt,
    },
    setWhere: sql`${oauthClients.clientMetadataDocumentUrl} IS NOT DISTINCT FROM ${expected.documentUrl}
      AND ${oauthClients.clientMetadataDocumentDigest} IS NOT DISTINCT FROM ${expected.digest}`,
    target: oauthClients.clientId,
  }).returning({ clientId: oauthClients.clientId });
  if (saved.length === 0) {
    throw new Error('client row changed concurrently (provenance mismatch)');
  }
};

/** Revoke everything a withdrawn client could still spend: token rows, codes, consents. */
const revokeWithdrawnClient = async (clientId: string): Promise<void> => {
  const tokenRows = await db.select({
    expiresAt: oauthTokens.expiresAt,
    jti: oauthTokens.jti,
    tenantId: oauthTokens.tenantId,
    userId: oauthTokens.userId,
  }).from(oauthTokens).where(eq(oauthTokens.clientId, clientId));
  if (tokenRows.length > 0) {
    const now = new Date();
    await db.insert(revokedTokens).values(tokenRows.map((row) => ({
      clientId,
      expiresAt: row.expiresAt,
      jti: row.jti,
      revokedAt: now,
      tenantId: row.tenantId,
      userId: row.userId,
    }))).onConflictDoNothing();
  }
  await db.delete(oauthTokens).where(eq(oauthTokens.clientId, clientId));
  await db.delete(authorizationCodes).where(eq(authorizationCodes.clientId, clientId));
  await db.delete(oauthConsents).where(eq(oauthConsents.clientId, clientId));
};

export interface OAuthClientDocumentProvisionDeps {
  fetchDocument: (url: string) => Promise<unknown>;
  listManagedClients: () => Promise<StoredClientRow[]>;
  readClient: (clientId: string) => Promise<StoredClientRow | null>;
  revokeWithdrawn: (clientId: string) => Promise<void>;
  upsert: (
    values: OAuthClientRegistrationValues,
    stored: StoredClientRow | null,
    stamp: DocumentStamp,
    expected: DocumentProvenanceExpectation | null,
  ) => Promise<void>;
}

const defaultProvisionDeps: OAuthClientDocumentProvisionDeps = {
  fetchDocument: (url) => fetchOAuthClientDocument(url),
  listManagedClients: () => db.select(STORED_COLUMNS).from(oauthClients)
    .where(isNotNull(oauthClients.clientMetadataDocumentUrl)),
  readClient: readStoredClient,
  revokeWithdrawn: revokeWithdrawnClient,
  upsert: upsertClientDocumentRow,
};

/**
 * Narrow one managed row off and revoke its grants. The digest stamp is
 * cleared, so a concurrent run holding pre-withdrawal state fails its
 * provenance fence instead of resurrecting the row; re-adding the entry
 * later needs a promoted digest.
 */
const disableManagedRow = async (
  row: StoredClientRow,
  deps: OAuthClientDocumentProvisionDeps,
): Promise<void> => {
  const values = buildOAuthClientRegistration(buildDisabledOAuthClientDocumentEnv(row));
  await deps.upsert(values, row, {
    checkedAt: new Date(),
    digest: null,
    documentUrl: row.clientMetadataDocumentUrl,
  }, expectedProvenance(row));
  await deps.revokeWithdrawn(row.clientId);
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
 * Reconcile every allowlist entry once. The document is fetched and validated
 * before the stored row is read, so the decision fences on current state. A
 * failed fetch or validation narrows the managed row off; a changed digest or
 * an unmanaged row is reported with the digest to present back, and writes
 * nothing. Managed rows absent from the allowlist are always narrowed off.
 */
export const provisionOAuthClientDocuments = async (
  source: NodeJS.ProcessEnv = process.env,
  options: {
    args?: string[];
    deps?: Partial<OAuthClientDocumentProvisionDeps>;
    promoteDigest?: string | null;
  } = {},
): Promise<{ failures: string[]; results: OAuthClientDocumentProvisionResult[] }> => {
  const args = options.args ?? [];
  const deps: OAuthClientDocumentProvisionDeps = { ...defaultProvisionDeps, ...options.deps };
  const entries = parseOAuthClientDocumentsAllowlist(source[OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_ENV]);
  const promoteDigest = options.promoteDigest ?? envFlag(source, args, '--promote-digest', 'OAUTH_CIMD_PROMOTE_DIGEST');
  const results: OAuthClientDocumentProvisionResult[] = [];
  const failures: string[] = [];
  const describeError = (error: unknown): string => (error instanceof Error ? error.message : String(error));
  const reconcileEntry = async (entry: OAuthClientDocumentAllowlistEntry): Promise<void> => {
    const validated: ValidatedOAuthClientDocument = validateOAuthClientDocument(
      await deps.fetchDocument(entry.documentUrl), entry,
    );
    const stored = await deps.readClient(entry.clientId);
    const decision = decideOAuthClientDocumentReconcile({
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
    await deps.upsert(values, stored, {
      checkedAt: new Date(),
      digest: validated.digest,
      documentUrl: entry.documentUrl,
    }, expectedProvenance(stored));
    results.push({ clientId: entry.clientId, decision });
  };
  for (const entry of entries) {
    try {
      await reconcileEntry(entry);
    } catch (error) {
      failures.push(`${entry.clientId}: ${describeError(error)}`);
      try {
        const row = await deps.readClient(entry.clientId);
        if (row && row.clientMetadataDocumentUrl === entry.documentUrl) {
          await disableManagedRow(row, deps);
          results.push({ clientId: entry.clientId, decision: 'disable' });
        }
      } catch (disableError) {
        failures.push(`${entry.clientId}: disable after failure failed: ${describeError(disableError)}`);
      }
    }
  }
  const approved = new Set(entries.map((entry) => entry.clientId));
  for (const row of await deps.listManagedClients()) {
    if (approved.has(row.clientId)) continue;
    try {
      await disableManagedRow(row, deps);
      results.push({ clientId: row.clientId, decision: 'disable' });
    } catch (error) {
      failures.push(`${row.clientId}: disable failed: ${describeError(error)}`);
    }
  }
  return { failures, results };
};

const main = async (): Promise<void> => {
  const args = process.argv.slice(2);
  const { failures, results } = await provisionOAuthClientDocuments(process.env, { args });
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
