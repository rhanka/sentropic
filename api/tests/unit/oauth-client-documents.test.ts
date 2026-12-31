/**
 * oauth-client-documents.test.ts — allowlist parsing and fetched-document
 * validation for the Pages client metadata document pilot. Pure fixtures, no
 * network and no database: fetching and the registration builder are covered
 * alongside the reconcile decisions further below in this file's companion
 * cases (bounded fetch uses an injected fake).
 */
import { describe, expect, it } from 'vitest';

import {
  parseOAuthClientDocumentsAllowlist,
  resolveClientIdMetadataDocumentSupported,
  validateOAuthClientDocument,
  type OAuthClientDocumentAllowlistEntry,
} from '../../src/services/auth/oauth-client-documents';

const CLIENT_ID = 'https://chatgpt.com/oauth/client.json';
const REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const RESOURCE = 'https://preprod.pages.sent-tech.ca/api/v1/mcp/apps/pages';

const entryJson = (overrides: Record<string, unknown> = {}): string => JSON.stringify([{
  clientId: CLIENT_ID,
  label: 'ChatGPT',
  redirectUris: [REDIRECT],
  resource: RESOURCE,
  scopes: ['pages:artifacts:write', 'pages:artifacts:read'],
  ...overrides,
}]);

const entry = (overrides: Record<string, unknown> = {}): OAuthClientDocumentAllowlistEntry =>
  parseOAuthClientDocumentsAllowlist(entryJson(overrides))[0]!;

const document = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  client_id: CLIENT_ID,
  grant_types_supported: ['authorization_code'],
  redirect_uris: [REDIRECT],
  token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
  ...overrides,
});

describe('parseOAuthClientDocumentsAllowlist', () => {
  it('treats an unset or empty allowlist as off', () => {
    expect(parseOAuthClientDocumentsAllowlist(undefined)).toEqual([]);
    expect(parseOAuthClientDocumentsAllowlist('')).toEqual([]);
    expect(parseOAuthClientDocumentsAllowlist('  ')).toEqual([]);
    expect(parseOAuthClientDocumentsAllowlist('[]')).toEqual([]);
  });

  it('parses a valid entry with local defaults and canonical scope order', () => {
    expect(entry()).toMatchObject({
      allowedUserIds: [],
      clientId: CLIENT_ID,
      documentUrl: CLIENT_ID,
      label: 'ChatGPT',
      redirectUris: [REDIRECT],
      refresh: false,
      requireTenant: false,
      resource: RESOURCE,
      scopes: ['pages:artifacts:read', 'pages:artifacts:write'],
    });
    expect(entry({ resource: `${RESOURCE}/` }).resource).toBe(RESOURCE);
  });

  it('refuses unknown keys, duplicates and a document URL apart from the client id', () => {
    expect(() => parseOAuthClientDocumentsAllowlist(entryJson({ scopesSupported: ['openid'] })))
      .toThrow(/unknown key/);
    const one = JSON.parse(entryJson())[0];
    expect(() => parseOAuthClientDocumentsAllowlist(JSON.stringify([one, one]))).toThrow(/duplicate/);
    expect(() => entry({ documentUrl: 'https://chatgpt.com/other.json' })).toThrow(/must equal clientId/);
  });

  it('refuses non-Pages scopes, pattern redirects and bad labels', () => {
    expect(() => entry({ scopes: ['openid'] })).toThrow(/subset/);
    expect(() => entry({ scopes: ['pages:artifacts:read', 'openid'] })).toThrow(/subset/);
    expect(() => entry({ redirectUris: ['https://chatgpt.com/*'] })).toThrow(/exact/);
    expect(() => entry({ redirectUris: ['http://chatgpt.com/cb'] })).toThrow(/https/);
    expect(() => entry({ label: '' })).toThrow(/label/);
  });

  it('resolves the discovery opt-in fail-closed', () => {
    const env = { OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_JSON: entryJson() };
    expect(resolveClientIdMetadataDocumentSupported(env)).toBe(true);
    expect(resolveClientIdMetadataDocumentSupported({})).toBe(false);
    expect(resolveClientIdMetadataDocumentSupported({ OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_JSON: '{broken' })).toBe(false);
    expect(resolveClientIdMetadataDocumentSupported({ OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_JSON: '[]' })).toBe(false);
  });
});

describe('validateOAuthClientDocument', () => {
  it('accepts the plural fields and keeps only the approved intersection', () => {
    const validated = validateOAuthClientDocument(document({
      client_name: 'Name From The Document',
      logo_uri: 'https://chatgpt.com/logo.png',
      redirect_uris: [REDIRECT, 'https://extra.example/callback'],
      scopes_supported: ['openid', 'pages:artifacts:read', 'other:scope'],
    }), entry());
    expect(validated.redirectUris).toEqual([REDIRECT]);
    expect(validated.tokenEndpointAuthMethod).toBe('none');
    expect(validated.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(validated).not.toHaveProperty('client_name');
  });

  it('accepts the legacy singular fields', () => {
    const validated = validateOAuthClientDocument({
      client_id: CLIENT_ID,
      grant_type: 'authorization_code',
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'none',
    }, entry());
    expect(validated.redirectUris).toEqual([REDIRECT]);
  });

  it('refuses a mismatched identifier, a missing code grant and non-public auth', () => {
    expect(() => validateOAuthClientDocument(document({ client_id: 'https://elsewhere.example/client.json' }), entry()))
      .toThrow(/does not match/);
    expect(() => validateOAuthClientDocument(document({ grant_types_supported: ['refresh_token'] }), entry()))
      .toThrow(/authorization_code/);
    expect(() => validateOAuthClientDocument(document({ token_endpoint_auth_methods_supported: ['private_key_jwt'] }), entry()))
      .toThrow(/none/);
    expect(() => validateOAuthClientDocument(document({ token_endpoint_auth_method: 'client_secret_basic' }), entry()))
      .toThrow(/none/);
  });

  it('refuses documents without an approved redirect or without object shape', () => {
    expect(() => validateOAuthClientDocument(document({ redirect_uris: ['https://extra.example/cb'] }), entry()))
      .toThrow(/none of the approved/);
    expect(() => validateOAuthClientDocument(document({ redirect_uris: [] }), entry())).toThrow(/redirect_uris/);
    expect(() => validateOAuthClientDocument(null, entry())).toThrow(/object/);
    expect(() => validateOAuthClientDocument(['x'], entry())).toThrow(/object/);
  });

  it('digests the returned security-relevant fields, order aside', () => {
    const base = validateOAuthClientDocument(document({
      redirect_uris: [REDIRECT, 'https://extra.example/cb'],
    }), entry());
    const reordered = validateOAuthClientDocument(document({
      redirect_uris: ['https://extra.example/cb', REDIRECT],
    }), entry());
    const changed = validateOAuthClientDocument(document({
      redirect_uris: [REDIRECT, 'https://other.example/cb'],
    }), entry());
    expect(reordered.digest).toBe(base.digest);
    expect(changed.digest).not.toBe(base.digest);
  });
});
