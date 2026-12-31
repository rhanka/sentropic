/**
 * oauth-client-documents.test.ts — allowlist parsing and fetched-document
 * validation for the Pages client metadata document pilot. Pure fixtures, no
 * network and no database (bounded fetch uses an injected fake).
 */
import { describe, expect, it } from 'vitest';

import {
  buildDisabledOAuthClientDocumentEnv,
  buildOAuthClientDocumentRegistrationEnv,
  decideOAuthClientDocumentReconcile,
  fetchOAuthClientDocument,
  isPublicOAuthClientDocumentAddress,
  parseOAuthClientDocumentsAllowlist,
  resolveClientIdMetadataDocumentSupported,
  validateOAuthClientDocument,
  type OAuthClientDocumentAllowlistEntry,
  type OAuthClientDocumentFetchResponse,
} from '../../src/services/auth/oauth-client-documents';
import { buildOAuthClientRegistration } from '../../src/scripts/oauth-register-client';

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

  it('resolves the discovery opt-in, and fails loudly on a malformed allowlist', () => {
    const env = { OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_JSON: entryJson() };
    expect(resolveClientIdMetadataDocumentSupported(env)).toBe(true);
    expect(resolveClientIdMetadataDocumentSupported({})).toBe(false);
    expect(resolveClientIdMetadataDocumentSupported({ OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_JSON: '[]' })).toBe(false);
    expect(() => resolveClientIdMetadataDocumentSupported({ OAUTH_CLIENT_DOCUMENTS_ALLOWLIST_JSON: '{broken' }))
      .toThrow(/not valid JSON/);
  });

  it('refuses non-443 ports, comma-bearing URIs and non-Pages resources', () => {
    expect(() => entry({ clientId: 'https://chatgpt.com:8443/oauth/client.json' })).toThrow(/port 443/);
    expect(() => entry({ redirectUris: ['https://chatgpt.com:8443/cb'] })).toThrow(/port 443/);
    expect(() => entry({ redirectUris: ['https://chatgpt.com/cb,a'] })).toThrow(/comma/);
    expect(() => entry({ resource: `${RESOURCE},https://other.example/mcp` })).toThrow(/comma/);
    expect(() => entry({ resource: 'https://preprod.pages.sent-tech.ca/api/v1/mcp' })).toThrow(/Pages resource/);
    expect(entry({ redirectUris: ['https://chatgpt.com:443/connector_platform_oauth_redirect'] }).redirectUris)
      .toEqual([REDIRECT]);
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

  it('accepts RFC 7591 grant_types and the singular auth method', () => {
    const validated = validateOAuthClientDocument({
      client_id: CLIENT_ID,
      grant_types: ['authorization_code', 'refresh_token'],
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'none',
    }, entry({ refresh: true }));
    expect(validated.grantTypes).toEqual(['authorization_code', 'refresh_token']);
  });

  it('refuses malformed list fields instead of coercing them', () => {
    expect(() => validateOAuthClientDocument(document({ grant_types: 'authorization_code' }), entry()))
      .toThrow(/grant_types must be an array/);
    expect(() => validateOAuthClientDocument(document({ grant_types: ['authorization_code', 42] }), entry()))
      .toThrow(/grant_types must be an array/);
    expect(() => validateOAuthClientDocument(document({ redirect_uris: [REDIRECT, ''] }), entry()))
      .toThrow(/redirect_uris must be an array/);
    expect(() => validateOAuthClientDocument(document({ token_endpoint_auth_method: ['none'] }), entry()))
      .toThrow(/token_endpoint_auth_method must be a non-empty string/);
  });

  it('refuses a document carrying a secret, and renewal the document does not grant', () => {
    expect(() => validateOAuthClientDocument(document({ client_secret: 'shh' }), entry()))
      .toThrow(/client_secret/);
    expect(() => validateOAuthClientDocument(document(), entry({ refresh: true })))
      .toThrow(/refresh_token grant/);
  });

  it('digests every present spelling, so a singular change cannot hide behind a plural', () => {
    const base = validateOAuthClientDocument(document({
      token_endpoint_auth_method: 'none', token_endpoint_auth_methods_supported: ['none'],
    }), entry());
    const changed = validateOAuthClientDocument(document({
      token_endpoint_auth_method: 'client_secret_basic', token_endpoint_auth_methods_supported: ['none'],
    }), entry());
    expect(changed.digest).not.toBe(base.digest);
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

const fakeResponse = (body: unknown, overrides: Partial<OAuthClientDocumentFetchResponse> = {}): OAuthClientDocumentFetchResponse => ({
  headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'application/json; charset=utf-8' : null) },
  status: 200,
  text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  ...overrides,
});

const publicResolve = async (): Promise<string[]> => ['93.184.216.34'];

describe('fetchOAuthClientDocument', () => {
  it('fetches an approved URL once, redirects off, and parses JSON', async () => {
    let seenInit: { redirect: string } | undefined;
    const parsed = await fetchOAuthClientDocument(CLIENT_ID, {
      fetchImpl: async (_url, init) => {
        seenInit = init;
        return fakeResponse(document());
      },
      resolveHost: publicResolve,
    });
    expect(parsed).toMatchObject({ client_id: CLIENT_ID });
    expect(seenInit?.redirect).toBe('manual');
  });

  it('refuses redirects, wrong content types, oversize bodies and invalid JSON', async () => {
    const attempt = (fetchImpl: () => Promise<OAuthClientDocumentFetchResponse>, extra = {}) =>
      fetchOAuthClientDocument(CLIENT_ID, { fetchImpl, resolveHost: publicResolve, ...extra });
    await expect(attempt(async () => fakeResponse('', { status: 302 }))).rejects.toThrow(/redirect/);
    await expect(attempt(async () => fakeResponse(document(), { redirected: true }))).rejects.toThrow(/redirected/);
    await expect(attempt(async () => fakeResponse(document(), {
      headers: { get: () => 'text/html' },
    }))).rejects.toThrow(/application\/json/);
    await expect(attempt(async () => fakeResponse(document()), { maxBytes: 16 })).rejects.toThrow(/size limit/);
    await expect(attempt(async () => fakeResponse('{nope'))).rejects.toThrow(/not valid JSON/);
    await expect(attempt(async () => fakeResponse('', { status: 503 }))).rejects.toThrow(/503/);
  });

  it('refuses non-public destinations and non-https URLs before fetching', async () => {
    let calls = 0;
    const counting = async (): Promise<OAuthClientDocumentFetchResponse> => {
      calls += 1;
      return fakeResponse(document());
    };
    await expect(fetchOAuthClientDocument(CLIENT_ID, {
      fetchImpl: counting, resolveHost: async () => ['10.0.0.5'],
    })).rejects.toThrow(/public addresses/);
    await expect(fetchOAuthClientDocument('http://chatgpt.com/oauth/client.json', {
      fetchImpl: counting, resolveHost: publicResolve,
    })).rejects.toThrow(/https/);
    await expect(fetchOAuthClientDocument('https://127.0.0.1/client.json', {
      fetchImpl: counting, resolveHost: publicResolve,
    })).rejects.toThrow(/public addresses/);
    expect(calls).toBe(0);
  });

  it('classifies public and non-public addresses', () => {
    for (const good of ['8.8.8.8', '93.184.216.34', '2606:4700:4700::1111', '2001:4860:4860::8888', '2606:4700:4700::8.8.8.8']) {
      expect(isPublicOAuthClientDocumentAddress(good)).toBe(true);
    }
    for (const bad of [
      '127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.1.1', '::1', 'fe80::1', 'fd00::1', 'not-an-ip',
      // Every octet is bounded, leading zeros refused.
      '8.8.8.999', '10.0.0.257', '1.2.3.04',
      // IPv6 transition/special forms, hex-canonicalized or dotted.
      '64:ff9b::a9fe:a9fe', '64:ff9b::7f00:1', '64:ff9b::169.254.169.254', '2002:7f00:1::1', '2002:a9fe:a9fe::1',
      '2001::1', '2001:db8::1', '3fff::1', '5f00::1', '0100::1', '::ffff:127.0.0.1', 'ff02::1',
    ]) {
      expect(isPublicOAuthClientDocumentAddress(bad)).toBe(false);
    }
  });

  it('refuses non-443 document URLs before fetching', async () => {
    let calls = 0;
    const counting = async (): Promise<OAuthClientDocumentFetchResponse> => {
      calls += 1;
      return fakeResponse(document());
    };
    await expect(fetchOAuthClientDocument('https://chatgpt.com:8443/oauth/client.json', {
      fetchImpl: counting, resolveHost: publicResolve,
    })).rejects.toThrow(/port 443/);
    await expect(fetchOAuthClientDocument('https://chatgpt.com:6443/oauth/client.json', {
      fetchImpl: counting, resolveHost: publicResolve,
    })).rejects.toThrow(/port 443/);
    expect(calls).toBe(0);
  });

  it('reads a streamed body within the same bounds', async () => {
    const payload = JSON.stringify(document());
    const chunked = (size: number): OAuthClientDocumentFetchResponse => {
      const chunks = [payload.slice(0, size), payload.slice(size)].map((part) => new TextEncoder().encode(part));
      let index = 0;
      return fakeResponse('', {
        body: {
          getReader: () => ({
            cancel: async () => undefined,
            read: async () => (index < chunks.length
              ? { done: false, value: chunks[index++] }
              : { done: true, value: undefined }),
          }),
        },
      });
    };
    await expect(fetchOAuthClientDocument(CLIENT_ID, {
      fetchImpl: async () => chunked(7), resolveHost: publicResolve,
    })).resolves.toMatchObject({ client_id: CLIENT_ID });
    await expect(fetchOAuthClientDocument(CLIENT_ID, {
      fetchImpl: async () => chunked(7), maxBytes: 8, resolveHost: publicResolve,
    })).rejects.toThrow(/size limit/);
  });

  it('aborts a fetch that exceeds the timeout', async () => {
    await expect(fetchOAuthClientDocument(CLIENT_ID, {
      fetchImpl: (_url, init) => new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      }),
      resolveHost: publicResolve,
      timeoutMs: 5,
    })).rejects.toThrow(/aborted/);
  });
});

describe('local policy row and reconcile decisions', () => {
  it('feeds the registration builder local label, resource, scopes and renewal', () => {
    const validated = validateOAuthClientDocument(document({
      client_name: 'Name From The Document',
      grant_types_supported: ['authorization_code', 'refresh_token'],
      redirect_uris: [REDIRECT, 'https://extra.example/cb'],
    }), entry({ refresh: true }));
    const values = buildOAuthClientRegistration(
      buildOAuthClientDocumentRegistrationEnv(entry({ refresh: true }), validated),
    );
    expect(values.clientId).toBe(CLIENT_ID);
    expect(values.name).toBe('ChatGPT');
    expect(values.redirectUris).toEqual([REDIRECT]);
    expect(values.resourceIndicators).toEqual([RESOURCE]);
    expect(values.allowedScopes).toEqual(['pages:artifacts:read', 'pages:artifacts:write', 'offline_access']);
    expect(values.grantTypes).toEqual(['authorization_code', 'refresh_token']);
    expect(values.tokenEndpointAuthMethod).toBe('none');
    expect(values.clientSecretHash).toBeNull();
    expect(values.requireTenant).toBe(false);
  });

  it('keeps renewal off unless the entry enables it', () => {
    const e = entry();
    const values = buildOAuthClientRegistration(
      buildOAuthClientDocumentRegistrationEnv(e, validateOAuthClientDocument(document(), e)),
    );
    expect(values.allowedScopes).toEqual(['pages:artifacts:read', 'pages:artifacts:write']);
    expect(values.grantTypes).toEqual(['authorization_code']);
  });

  it('creates, revalidates, and gates changes and adoption on the presented digest', () => {
    const e = entry();
    const validated = validateOAuthClientDocument(document(), e);
    const changed = validateOAuthClientDocument(document({
      redirect_uris: [REDIRECT, 'https://other.example/cb'],
    }), e);
    const decide = (input: Parameters<typeof decideOAuthClientDocumentReconcile>[0]) =>
      decideOAuthClientDocumentReconcile(input);
    expect(decide({ entry: e, stored: null, validated })).toBe('create');
    expect(decide({ entry: e, stored: { documentUrl: CLIENT_ID, digest: validated.digest }, validated }))
      .toBe('revalidate');
    expect(decide({ entry: e, stored: { documentUrl: CLIENT_ID, digest: validated.digest }, validated: changed }))
      .toBe('review_required');
    expect(decide({
      entry: e, promoteDigest: changed.digest,
      stored: { documentUrl: CLIENT_ID, digest: validated.digest }, validated: changed,
    })).toBe('promote');
    expect(decide({ entry: e, stored: { documentUrl: null, digest: null }, validated })).toBe('refuse_unmanaged');
    // No adoption: even presenting the digest never takes over a static row.
    expect(decide({
      entry: e, promoteDigest: validated.digest,
      stored: { documentUrl: null, digest: null }, validated,
    })).toBe('refuse_unmanaged');
  });

  it('narrows a withdrawn row off through the registration builder', () => {
    const env = buildDisabledOAuthClientDocumentEnv({
      clientId: CLIENT_ID,
      name: 'ChatGPT',
      redirectUris: [REDIRECT],
      resourceIndicators: [RESOURCE],
    });
    const values = buildOAuthClientRegistration(env);
    expect(values.redirectUris).toEqual(['https://preprod.pages.sent-tech.ca/mcp-disabled']);
    expect(values.allowedScopes).toEqual(['disabled']);
    expect(values.resourceIndicators).toEqual([]);
    expect(values.grantTypes).toEqual(['authorization_code']);
  });
});
