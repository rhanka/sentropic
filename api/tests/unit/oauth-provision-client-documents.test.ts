/**
 * oauth-provision-client-documents.test.ts — reconciliation flow against an
 * in-memory store: create, refuse a static row, review/promote a digest
 * change, and withdrawal of removed or failing entries by default.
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
  const upserts: { expected: unknown; stampDigest: string | null }[] = [];
  const revoked: string[] = [];
  const deps: OAuthClientDocumentProvisionDeps = {
    fetchDocument: fetchDocument ?? (async () => DOCUMENT),
    listManagedClients: async () =>
      [...rows.values()].filter((row) => row.clientMetadataDocumentUrl !== null),
    readClient: async (clientId) => rows.get(clientId) ?? null,
    revokeWithdrawn: async (clientId) => { revoked.push(clientId); },
    upsert: async (values: OAuthClientRegistrationValues, _stored, stamp, expected) => {
      upserts.push({ expected, stampDigest: stamp.digest });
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
  };
  return { deps, revoked, rows, upserts };
};

describe('provisionOAuthClientDocuments', () => {
  it('creates a managed row with a plain insert fence', async () => {
    const fake = makeFake([]);
    const { failures, results } = await provisionOAuthClientDocuments(ENV, { deps: fake.deps });
    expect(failures).toEqual([]);
    expect(results).toEqual([{ clientId: CLIENT_ID, decision: 'create' }]);
    expect(fake.upserts[0]!.expected).toBeNull();
    expect(fake.rows.get(CLIENT_ID)?.clientMetadataDocumentUrl).toBe(CLIENT_ID);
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
    expect(fake.upserts.at(-1)).toMatchObject({
      expected: { digest: 'stale-digest', documentUrl: CLIENT_ID }, stampDigest: digest,
    });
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

  it('narrows off a managed row whose document fetch fails', async () => {
    const failing = async (): Promise<unknown> => { throw new Error('fetch failed with status 503'); };
    const fake = makeFake([makeRow(CLIENT_ID, CLIENT_ID, 'some-digest')], failing);
    const { failures, results } = await provisionOAuthClientDocuments(ENV, { deps: fake.deps });
    expect(failures[0]).toContain('503');
    expect(results).toEqual([{ clientId: CLIENT_ID, decision: 'disable' }]);
    expect(fake.revoked).toEqual([CLIENT_ID]);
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
