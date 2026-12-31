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
