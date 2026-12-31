/**
 * oauth-provision-client-documents.test.ts — reconciliation flow against an
 * in-memory store: create, refuse a static row, review/promote a digest
 * change, withdrawal of removed or invalid entries, and fetch failures
 * leaving the row untouched, all under one lock acquisition per run.
 */
import { describe, expect, it } from 'vitest';

import {
  parseOAuthClientDocumentsAllowlist, validateOAuthClientDocument,
} from '../../src/services/auth/oauth-client-documents';
import {
  provisionOAuthClientDocuments,
  type OAuthClientDocumentProvisionDeps,
  type StoredClientRow,
} from '../../src/scripts/oauth-provision-client-documents';
import type { OAuthClientRegistrationValues } from '../../src/scripts/oauth-register-client';

const CLIENT_ID = 'https://chatgpt.com/oauth/client.json';
const REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const RESOURCE = 'https://preprod.pages.sent-tech.ca/api/v1/mcp/apps/pages';
const ALLOWLIST = JSON.stringify([{
  clientId: CLIENT_ID, label: 'ChatGPT', redirectUris: [REDIRECT],
  resource: RESOURCE, scopes: ['pages:artifacts:read', 'pages:artifacts:write'],
}]);
const ENV = { OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_JSON: ALLOWLIST };
const DOCUMENT = {
  client_id: CLIENT_ID, grant_types: ['authorization_code'],
  redirect_uris: [REDIRECT], token_endpoint_auth_method: 'none',
};

const makeRow = (clientId: string, documentUrl: string | null, digest: string | null): StoredClientRow => ({
  allowedScopes: ['pages:artifacts:read'], allowedUserIds: [], clientId,
  clientMetadataCheckedAt: documentUrl ? new Date() : null,
  clientMetadataDocumentDigest: digest, clientMetadataDocumentUrl: documentUrl,
  grantTypes: ['authorization_code'], magicLinkSignIn: false, name: 'ChatGPT',
  redirectUris: [REDIRECT], requiredAcr: null, resourceIndicators: [RESOURCE],
  requireTenant: false, tenantId: 'sentropic', tokenEndpointAuthMethod: 'none',
});

const makeFake = (initial: StoredClientRow[], fetchDocument?: () => Promise<unknown>) => {
  const rows = new Map(initial.map((row) => [row.clientId, { ...row }]));
  const upserts: { stampDigest: string | null; stampUrl: string | null }[] = [];
  const revoked: string[] = [];
  const lockState = { held: false, runs: 0 };
  const deps: OAuthClientDocumentProvisionDeps = {
    fetchDocument: fetchDocument ?? (async () => DOCUMENT),
    listManagedClients: async () =>
      [...rows.values()].filter((row) => row.clientMetadataDocumentUrl !== null),
    readClient: async (clientId) => rows.get(clientId) ?? null,
    revokeWithdrawn: async (clientId) => { revoked.push(clientId); },
    upsert: async (values: OAuthClientRegistrationValues, _stored, stamp) => {
      upserts.push({ stampDigest: stamp.digest, stampUrl: stamp.documentUrl });
      const existing = rows.get(values.clientId) ?? makeRow(values.clientId, null, null);
      rows.set(values.clientId, {
        ...existing, allowedScopes: values.allowedScopes, clientId: values.clientId,
        clientMetadataCheckedAt: stamp.checkedAt, clientMetadataDocumentDigest: stamp.digest,
        clientMetadataDocumentUrl: stamp.documentUrl, grantTypes: values.grantTypes,
        name: values.name, redirectUris: values.redirectUris,
        resourceIndicators: values.resourceIndicators,
        tokenEndpointAuthMethod: values.tokenEndpointAuthMethod,
      });
    },
    withProvisioningLock: async (work) => {
      lockState.runs += 1;
      lockState.held = true;
      try {
        return await work();
      } finally {
        lockState.held = false;
      }
    },
  };
  return { deps, lockState, revoked, rows, upserts };
};

describe('provisionOAuthClientDocuments', () => {
  it('creates a managed row and stamps its provenance', async () => {
    const fake = makeFake([]);
    const { failures, results } = await provisionOAuthClientDocuments(ENV, { deps: fake.deps });
    expect(failures).toEqual([]);
    expect(results).toEqual([{ clientId: CLIENT_ID, decision: 'create' }]);
    expect(fake.upserts[0]).toMatchObject({ stampUrl: CLIENT_ID });
    expect(fake.rows.get(CLIENT_ID)?.clientMetadataDocumentUrl).toBe(CLIENT_ID);
  });

  it('holds the provisioning lock for the whole run', async () => {
    const fake = makeFake([]);
    const heldDuringFetch: boolean[] = [];
    fake.deps.fetchDocument = async () => {
      heldDuringFetch.push(fake.lockState.held);
      return DOCUMENT;
    };
    await provisionOAuthClientDocuments(ENV, { deps: fake.deps });
    expect(fake.lockState.runs).toBe(1);
    expect(heldDuringFetch).toEqual([true]);
    expect(fake.lockState.held).toBe(false);
  });

  it('refuses a hand-registered row instead of adopting it', async () => {
    const fake = makeFake([makeRow(CLIENT_ID, null, null)]);
    const { failures, results } = await provisionOAuthClientDocuments(ENV, { deps: fake.deps });
    expect(results).toEqual([{ clientId: CLIENT_ID, decision: 'refuse_unmanaged' }]);
    expect(failures[0]).toContain('refuse_unmanaged');
    expect(fake.upserts).toEqual([]);
    expect(fake.revoked).toEqual([]);
  });

  it('holds a digest change for review, then promotes the presented digest', async () => {
    const entry = parseOAuthClientDocumentsAllowlist(ALLOWLIST)[0]!;
    const digest = validateOAuthClientDocument(DOCUMENT, entry).digest;
    const fake = makeFake([makeRow(CLIENT_ID, CLIENT_ID, 'stale-digest')]);
    const held = await provisionOAuthClientDocuments(ENV, { deps: fake.deps });
    expect(held.results).toEqual([{ clientId: CLIENT_ID, decision: 'review_required' }]);
    expect(fake.upserts).toEqual([]);
    const promoted = await provisionOAuthClientDocuments(ENV, { deps: fake.deps, promoteDigest: digest });
    expect(promoted.results).toEqual([{ clientId: CLIENT_ID, decision: 'promote' }]);
    expect(fake.upserts.at(-1)).toMatchObject({ stampDigest: digest, stampUrl: CLIENT_ID });
  });

  it('withdraws managed rows absent from the allowlist by default', async () => {
    const fake = makeFake([makeRow(CLIENT_ID, CLIENT_ID, 'some-digest')]);
    const { failures, results } = await provisionOAuthClientDocuments(
      { OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_JSON: '[]' }, { deps: fake.deps },
    );
    expect(failures).toEqual([]);
    expect(results).toEqual([{ clientId: CLIENT_ID, decision: 'disable' }]);
    expect(fake.revoked).toEqual([CLIENT_ID]);
    const row = fake.rows.get(CLIENT_ID)!;
    expect(row.allowedScopes).toEqual(['disabled']);
    expect(row.clientMetadataDocumentDigest).toBeNull();
  });

  it('leaves a managed row untouched when its document fetch fails', async () => {
    const failing = async (): Promise<unknown> => { throw new Error('fetch failed with status 503'); };
    const fake = makeFake([makeRow(CLIENT_ID, CLIENT_ID, 'some-digest')], failing);
    const { failures, results } = await provisionOAuthClientDocuments(ENV, { deps: fake.deps });
    expect(failures[0]).toContain('fetch failed');
    expect(failures[0]).toContain('503');
    expect(results).toEqual([]);
    expect(fake.upserts).toEqual([]);
    expect(fake.revoked).toEqual([]);
    const row = fake.rows.get(CLIENT_ID)!;
    expect(row.allowedScopes).toEqual(['pages:artifacts:read']);
    expect(row.clientMetadataDocumentDigest).toBe('some-digest');
  });

  it('narrows off a managed row whose fetched document fails validation', async () => {
    const invalid = async (): Promise<unknown> => ({ ...DOCUMENT, client_id: 'https://elsewhere.example/client.json' });
    const fake = makeFake([makeRow(CLIENT_ID, CLIENT_ID, 'some-digest')], invalid);
    const { failures, results } = await provisionOAuthClientDocuments(ENV, { deps: fake.deps });
    expect(failures[0]).toContain('does not match');
    expect(results).toEqual([{ clientId: CLIENT_ID, decision: 'disable' }]);
    expect(fake.revoked).toEqual([CLIENT_ID]);
    expect(fake.rows.get(CLIENT_ID)?.allowedScopes).toEqual(['disabled']);
  });

  it('leaves a static row alone when a document fetch fails', async () => {
    const failing = async (): Promise<unknown> => { throw new Error('fetch failed with status 503'); };
    const fake = makeFake([makeRow(CLIENT_ID, null, null)], failing);
    const { failures, results } = await provisionOAuthClientDocuments(ENV, { deps: fake.deps });
    expect(failures).toHaveLength(1);
    expect(results).toEqual([]);
    expect(fake.upserts).toEqual([]);
    expect(fake.revoked).toEqual([]);
  });
});
