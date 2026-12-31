/**
 * oauth-register-client.test.ts — BR-39l Lot 6.
 *
 * Unit-tests the pure `buildOAuthClientRegistration` env→values builder of the prod-safe OAuth
 * client registration script, focused on the new RFC 8707 `resource_indicators` support and the
 * preserved prod-safe guards. No DB: the builder is side-effect-free and the script's DB upsert
 * only runs when the module is invoked directly.
 */
import { describe, expect, it } from 'vitest';

import { buildOAuthClientRegistration, resolvePolicyUpdate } from '../../src/scripts/oauth-register-client';

const baseEnv: NodeJS.ProcessEnv = {
  OAUTH_CLIENT_ID: 'immo-mcp',
  OAUTH_CLIENT_NAME: 'Immo MCP (claude.ai)',
  OAUTH_CLIENT_REDIRECT_URIS: 'https://claude.ai/api/mcp/auth_callback',
  OAUTH_CLIENT_SECRET: 'a-strong-generated-secret-value',
  OAUTH_CLIENT_SCOPES: 'openid,immo:read,immo:search,immo:documents:read',
  OAUTH_CLIENT_RESOURCE_INDICATORS: 'https://immo.sent-tech.ca/mcp',
};

describe('buildOAuthClientRegistration', () => {
  it('opts in only through explicit supported grant types', () => {
    expect(buildOAuthClientRegistration({
      ...baseEnv, OAUTH_CLIENT_GRANT_TYPES: 'authorization_code, refresh_token',
    }).grantTypes).toEqual(['authorization_code', 'refresh_token']);
    for (const grants of ['refresh_token', 'client_credentials', '', 'authorization_code,password']) {
      expect(() => buildOAuthClientRegistration({
        ...baseEnv, OAUTH_CLIENT_GRANT_TYPES: grants,
      })).toThrow(/OAUTH_CLIENT_GRANT_TYPES/);
    }
  });

  it('sets resource_indicators from OAUTH_CLIENT_RESOURCE_INDICATORS and keeps the static-client shape', () => {
    const values = buildOAuthClientRegistration({ ...baseEnv });

    expect(values.resourceIndicators).toEqual(['https://immo.sent-tech.ca/mcp']);
    expect(values.clientId).toBe('immo-mcp');
    expect(values.id).toBe('client-immo-mcp');
    expect(values.redirectUris).toEqual(['https://claude.ai/api/mcp/auth_callback']);
    expect(values.allowedScopes).toEqual(['openid', 'immo:read', 'immo:search', 'immo:documents:read']);
    expect(values.grantTypes).toEqual(['authorization_code']);
    expect(values.requirePkce).toBe(true);
    expect(values.tokenEndpointAuthMethod).toBe('client_secret_basic');
  });

  it('parses multiple comma-separated resource indicators (trimming whitespace)', () => {
    const values = buildOAuthClientRegistration({
      ...baseEnv,
      OAUTH_CLIENT_RESOURCE_INDICATORS: 'https://a.example.com/mcp, https://b.example.com/mcp',
    });
    expect(values.resourceIndicators).toEqual(['https://a.example.com/mcp', 'https://b.example.com/mcp']);
  });

  it('defaults resource_indicators to [] (RFC 8707 default-deny) when the env var is absent', () => {
    const withoutRi: NodeJS.ProcessEnv = { ...baseEnv };
    delete withoutRi.OAUTH_CLIENT_RESOURCE_INDICATORS;
    const values = buildOAuthClientRegistration(withoutRi);
    expect(values.resourceIndicators).toEqual([]);
  });

  it('rejects a non-https resource indicator', () => {
    expect(() =>
      buildOAuthClientRegistration({
        ...baseEnv,
        OAUTH_CLIENT_RESOURCE_INDICATORS: 'http://immo.sent-tech.ca/mcp',
      }),
    ).toThrow(/resource indicators/i);
  });

  it('hashes the client secret (sha256) and never stores plaintext', () => {
    const values = buildOAuthClientRegistration({ ...baseEnv });
    expect(values.clientSecretHash).not.toContain('a-strong-generated-secret-value');
    expect(values.clientSecretHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('keeps the prod-safe guards (localhost redirect + dev-only secret)', () => {
    expect(() =>
      buildOAuthClientRegistration({ ...baseEnv, OAUTH_CLIENT_REDIRECT_URIS: 'http://localhost:5173/cb' }),
    ).toThrow(/insecure\/localhost/i);
    expect(() =>
      buildOAuthClientRegistration({ ...baseEnv, OAUTH_CLIENT_SECRET: 'dev-only-secret' }),
    ).toThrow(/dev-only/i);
  });

  it('mints a PUBLIC client (token_endpoint_auth_method=none, PKCE, no secret) in none-mode', () => {
    const publicEnv: NodeJS.ProcessEnv = { ...baseEnv, OAUTH_CLIENT_TOKEN_AUTH: 'none' };
    delete publicEnv.OAUTH_CLIENT_SECRET;
    const values = buildOAuthClientRegistration(publicEnv);

    expect(values.tokenEndpointAuthMethod).toBe('none');
    expect(values.clientSecretHash).toBeNull();
    expect(values.requirePkce).toBe(true);
    expect(values.grantTypes).toEqual(['authorization_code']);
    expect(values.resourceIndicators).toEqual(['https://immo.sent-tech.ca/mcp']);
  });

  it('keeps confidential (client_secret_basic) as the default and still requires a secret', () => {
    const values = buildOAuthClientRegistration({ ...baseEnv });
    expect(values.tokenEndpointAuthMethod).toBe('client_secret_basic');

    const noSecret: NodeJS.ProcessEnv = { ...baseEnv };
    delete noSecret.OAUTH_CLIENT_SECRET;
    expect(() => buildOAuthClientRegistration(noSecret)).toThrow(/OAUTH_CLIENT_SECRET/);
  });

  it('rejects an unsupported OAUTH_CLIENT_TOKEN_AUTH value', () => {
    expect(() =>
      buildOAuthClientRegistration({ ...baseEnv, OAUTH_CLIENT_TOKEN_AUTH: 'private_key_jwt' }),
    ).toThrow(/OAUTH_CLIENT_TOKEN_AUTH/);
  });

  it('defaults required_acr to null and allowed_user_ids to [] (no policy, zero change)', () => {
    const values = buildOAuthClientRegistration({ ...baseEnv });
    expect(values.requiredAcr).toBeNull();
    expect(values.allowedUserIds).toEqual([]);
  });

  it('parses OAUTH_CLIENT_REQUIRED_ACR + OAUTH_CLIENT_ALLOWED_USER_IDS for a 2FA owner client', () => {
    const values = buildOAuthClientRegistration({
      ...baseEnv,
      OAUTH_CLIENT_ALLOWED_USER_IDS: 'owner-sub-1, owner-sub-2',
      OAUTH_CLIENT_REQUIRED_ACR: 'urn:sentropic:loa:passkey-fresh',
    });
    expect(values.requiredAcr).toBe('urn:sentropic:loa:passkey-fresh');
    expect(values.allowedUserIds).toEqual(['owner-sub-1', 'owner-sub-2']);
  });

  it('rejects an unsupported OAUTH_CLIENT_REQUIRED_ACR value', () => {
    expect(() =>
      buildOAuthClientRegistration({ ...baseEnv, OAUTH_CLIENT_REQUIRED_ACR: 'urn:example:gold' }),
    ).toThrow(/OAUTH_CLIENT_REQUIRED_ACR/);
  });
});

describe('requireTenant (0022: omission preserves stored policy)', () => {
  it('returns null when OAUTH_CLIENT_REQUIRE_TENANT is omitted', () => {
    expect(buildOAuthClientRegistration({ ...baseEnv }).requireTenant).toBeNull();
  });

  it('parses explicit true/false tenant-optionality', () => {
    expect(buildOAuthClientRegistration({
      ...baseEnv, OAUTH_CLIENT_REQUIRE_TENANT: 'false',
    }).requireTenant).toBe(false);
    expect(buildOAuthClientRegistration({
      ...baseEnv, OAUTH_CLIENT_REQUIRE_TENANT: 'true',
    }).requireTenant).toBe(true);
  });

  it('rejects a non-boolean tenant-optionality value', () => {
    expect(() => buildOAuthClientRegistration({
      ...baseEnv, OAUTH_CLIENT_REQUIRE_TENANT: 'yes',
    })).toThrow(/OAUTH_CLIENT_REQUIRE_TENANT/);
  });
});

describe('magicLinkSignIn (per-client policy)', () => {
  it('returns null when OAUTH_CLIENT_MAGIC_LINK_SIGN_IN is omitted and parses true/false', () => {
    expect(buildOAuthClientRegistration({ ...baseEnv }).magicLinkSignIn).toBeNull();
    expect(buildOAuthClientRegistration({
      ...baseEnv, OAUTH_CLIENT_MAGIC_LINK_SIGN_IN: 'true',
    }).magicLinkSignIn).toBe(true);
    expect(buildOAuthClientRegistration({
      ...baseEnv, OAUTH_CLIENT_MAGIC_LINK_SIGN_IN: 'false',
    }).magicLinkSignIn).toBe(false);
    expect(() => buildOAuthClientRegistration({
      ...baseEnv, OAUTH_CLIENT_MAGIC_LINK_SIGN_IN: 'enabled',
    })).toThrow(/OAUTH_CLIENT_MAGIC_LINK_SIGN_IN/);
  });
});

describe('resolvePolicyUpdate (F5: never wipe policy on rotation)', () => {
  const stored = { allowedUserIds: ['owner-1'], requiredAcr: 'urn:sentropic:loa:passkey-fresh' };

  it('preserves refresh opt-in on secret rotation and allows explicit disablement', () => {
    const optedIn = { ...stored, grantTypes: ['authorization_code', 'refresh_token'] };
    const incoming = { allowedUserIds: [], requiredAcr: null };
    expect(resolvePolicyUpdate(optedIn, incoming).grantTypes).toEqual(optedIn.grantTypes);
    expect(resolvePolicyUpdate(optedIn, { ...incoming, grantTypes: ['authorization_code'] }))
      .toEqual({ ...stored, grantTypes: ['authorization_code'] });
  });

  it('takes incoming values as-is for a new client', () => {
    expect(
      resolvePolicyUpdate(null, { allowedUserIds: [], requiredAcr: null })
    ).toEqual({ allowedUserIds: [], requiredAcr: null });
  });

  it('preserves stored policy when rotation omits both env vars', () => {
    expect(
      resolvePolicyUpdate(stored, { allowedUserIds: [], requiredAcr: null })
    ).toEqual(stored);
  });

  it('replaces policy when rotation provides both env vars', () => {
    expect(
      resolvePolicyUpdate(stored, { allowedUserIds: ['owner-2'], requiredAcr: 'urn:sentropic:loa:bearer' })
    ).toEqual({ allowedUserIds: ['owner-2'], requiredAcr: 'urn:sentropic:loa:bearer' });
  });

  it('merges per-field: provided ACR wins, omitted allowlist stays', () => {
    expect(
      resolvePolicyUpdate(stored, { allowedUserIds: [], requiredAcr: 'urn:sentropic:loa:bearer' })
    ).toEqual({ allowedUserIds: ['owner-1'], requiredAcr: 'urn:sentropic:loa:bearer' });
  });
});

describe('sentropic-mcp preset (claude.ai connector)', () => {
  const presetEnv: NodeJS.ProcessEnv = {
    OAUTH_CLIENT_PRESET: 'sentropic-mcp',
    OAUTH_CLIENT_RESOURCE_INDICATORS: 'https://sentropic.sent-tech.ca/api/v1/mcp',
  };

  it('registers a public PKCE client with refresh, both callbacks, the resource and offline_access', () => {
    const values = buildOAuthClientRegistration(presetEnv);
    expect(values.clientId).toBe('sentropic-mcp');
    expect(values.tokenEndpointAuthMethod).toBe('none');
    expect(values.clientSecretHash).toBeNull();
    expect(values.requirePkce).toBe(true);
    expect(values.grantTypes).toEqual(['authorization_code', 'refresh_token']);
    expect(values.redirectUris).toEqual([
      'https://claude.ai/api/mcp/auth_callback',
      'https://claude.com/api/mcp/auth_callback',
    ]);
    expect(values.resourceIndicators).toEqual(['https://sentropic.sent-tech.ca/api/v1/mcp']);
    expect(values.allowedScopes).toEqual(['mcp:discover', 'mcp:resources:read', 'mcp:tools:invoke', 'offline_access']);
  });

  it('refuses a preset without a resource indicator or with an unknown name', () => {
    expect(() => buildOAuthClientRegistration({ OAUTH_CLIENT_PRESET: 'sentropic-mcp' })).toThrow(/RESOURCE_INDICATORS/);
    expect(() => buildOAuthClientRegistration({ ...presetEnv, OAUTH_CLIENT_PRESET: 'nope' })).toThrow(/Unknown/);
  });

  it('lets explicit variables override the preset', () => {
    const values = buildOAuthClientRegistration({ ...presetEnv, OAUTH_CLIENT_NAME: 'Override' });
    expect(values.name).toBe('Override');
  });
});

describe('h2a-cli preset (owner-delegated public CLI)', () => {
  const cliEnv: NodeJS.ProcessEnv = {
    OAUTH_CLIENT_PRESET: 'h2a-cli',
    OAUTH_CLIENT_RESOURCE_INDICATORS: 'https://preprod.sentropic.sent-tech.ca/api/v1/mcp',
    OAUTH_CLIENT_ALLOWED_USER_IDS: 'owner-sub',
  };

  it('registers a public PKCE loopback client with product scopes and owner-only access', () => {
    const values = buildOAuthClientRegistration(cliEnv);
    expect(values).toMatchObject({
      clientId: 'h2a-cli', clientSecretHash: null, requirePkce: true, requiredAcr: null,
      tokenEndpointAuthMethod: 'none', grantTypes: ['authorization_code', 'refresh_token'],
      redirectUris: ['http://127.0.0.1/callback'], allowedUserIds: ['owner-sub'],
      resourceIndicators: ['https://preprod.sentropic.sent-tech.ca/api/v1/mcp'],
    });
    expect(values.allowedScopes).toEqual(['openid', 'offline_access', 'mcp:discover', 'mcp:resources:read',
      'mcp:tools:invoke', 'immo:artifacts:read', 'immo:artifacts:write', 'pages:artifacts:read',
      'pages:artifacts:write', 'product:read', 'git:live:read', 'git:live:write', 'memory:read',
      'remote:read', 'pages:read']);
  });

  it('requires the owner subject and the resource (no service principal, no audience-less token)', () => {
    for (const key of ['OAUTH_CLIENT_ALLOWED_USER_IDS', 'OAUTH_CLIENT_RESOURCE_INDICATORS']) {
      expect(() => buildOAuthClientRegistration({ ...cliEnv, [key]: ' ' })).toThrow(new RegExp(key));
    }
  });

  it('accepts only port-less or fixed-port loopback IP redirects, and only for a public client', () => {
    expect(buildOAuthClientRegistration({ ...cliEnv, OAUTH_CLIENT_REDIRECT_URIS: 'http://127.0.0.1:8080/callback' })
      .redirectUris).toEqual(['http://127.0.0.1:8080/callback']);
    for (const uri of ['http://localhost/callback', 'http://127.0.0.1/cb#x']) {
      expect(() => buildOAuthClientRegistration({ ...cliEnv, OAUTH_CLIENT_REDIRECT_URIS: uri })).toThrow(/insecure/);
    }
    expect(buildOAuthClientRegistration({ ...cliEnv, OAUTH_CLIENT_REDIRECT_URIS: 'http://[::1]/callback' })
      .redirectUris).toEqual(['http://[::1]/callback']);
    expect(() => buildOAuthClientRegistration({ ...baseEnv, OAUTH_CLIENT_REDIRECT_URIS: 'http://127.0.0.1/callback' }))
      .toThrow(/insecure/);
  });
});

describe('fixed-port localhost callback (public native client, RFC 8252 §8.3)', () => {
  const publicNativeEnv: NodeJS.ProcessEnv = {
    OAUTH_CLIENT_ID: 'native-app',
    OAUTH_CLIENT_NAME: 'Public native client',
    OAUTH_CLIENT_TOKEN_AUTH: 'none',
    OAUTH_CLIENT_REDIRECT_URIS: 'http://localhost:33418/callback',
  };

  it('accepts an exact fixed-port localhost callback for a public client, stored verbatim', () => {
    const values = buildOAuthClientRegistration({ ...publicNativeEnv });
    expect(values.tokenEndpointAuthMethod).toBe('none');
    expect(values.clientSecretHash).toBeNull();
    expect(values.redirectUris).toEqual(['http://localhost:33418/callback']);
  });

  it('accepts the boundary ports 1024 and 65535', () => {
    for (const uri of ['http://localhost:1024/callback', 'http://localhost:65535/callback']) {
      expect(
        buildOAuthClientRegistration({ ...publicNativeEnv, OAUTH_CLIENT_REDIRECT_URIS: uri }).redirectUris,
      ).toEqual([uri]);
    }
  });

  it('refuses the fixed-port localhost callback for a confidential client', () => {
    expect(() =>
      buildOAuthClientRegistration({ ...baseEnv, OAUTH_CLIENT_REDIRECT_URIS: 'http://localhost:33418/callback' }),
    ).toThrow(/insecure/);
  });

  it('stays strict: exact host localhost, explicit port 1024-65535, non-empty path, no query/fragment/credentials', () => {
    for (const uri of [
      'http://localhost/callback',
      'http://localhost:0/callback',
      'http://localhost:1023/callback',
      'http://localhost:65536/callback',
      'http://localhost:33418',
      'http://localhost:33418/',
      'https://localhost:33418/callback',
      'http://localhost:33418/callback#x',
      'http://user@localhost:33418/cb',
      'http://localhost.evil.com:33418/callback',
      'http://localhost:33418/callback?x=1',
    ]) {
      expect(() =>
        buildOAuthClientRegistration({ ...publicNativeEnv, OAUTH_CLIENT_REDIRECT_URIS: uri }),
      ).toThrow(/insecure/);
    }
  });

  it('keeps the existing port-less loopback and https behaviour unchanged', () => {
    expect(buildOAuthClientRegistration({
      ...publicNativeEnv, OAUTH_CLIENT_REDIRECT_URIS: 'http://127.0.0.1/callback',
    }).redirectUris).toEqual(['http://127.0.0.1/callback']);
    expect(buildOAuthClientRegistration({
      ...publicNativeEnv, OAUTH_CLIENT_REDIRECT_URIS: 'http://[::1]/callback',
    }).redirectUris).toEqual(['http://[::1]/callback']);
    expect(buildOAuthClientRegistration({
      ...baseEnv, OAUTH_CLIENT_REDIRECT_URIS: 'https://example.com/auth/callback',
    }).redirectUris).toEqual(['https://example.com/auth/callback']);
    expect(() => buildOAuthClientRegistration({
      ...baseEnv, OAUTH_CLIENT_REDIRECT_URIS: 'http://127.0.0.1/callback',
    })).toThrow(/insecure/);
  });
});

describe('fixed-port 127.0.0.1 loopback callback (public client only)', () => {
  const publicLoopbackEnv: NodeJS.ProcessEnv = {
    OAUTH_CLIENT_ID: 'h2a-cli',
    OAUTH_CLIENT_NAME: 'h2a CLI',
    OAUTH_CLIENT_TOKEN_AUTH: 'none',
    OAUTH_CLIENT_REDIRECT_URIS: 'http://127.0.0.1:38117/callback',
    OAUTH_CLIENT_SCOPES: 'openid,mcp:discover,mcp:tools:invoke',
  };

  it('accepts http://127.0.0.1:38117/callback for a public client, stored verbatim', () => {
    const values = buildOAuthClientRegistration({ ...publicLoopbackEnv });
    expect(values.tokenEndpointAuthMethod).toBe('none');
    expect(values.clientSecretHash).toBeNull();
    expect(values.requirePkce).toBe(true);
    expect(values.redirectUris).toEqual(['http://127.0.0.1:38117/callback']);
    expect(values.allowedScopes).toEqual(['openid', 'mcp:discover', 'mcp:tools:invoke']);
  });

  it('refuses the fixed-port 127.0.0.1 callback for a confidential client', () => {
    expect(() =>
      buildOAuthClientRegistration({ ...baseEnv, OAUTH_CLIENT_REDIRECT_URIS: 'http://127.0.0.1:38117/callback' }),
    ).toThrow(/insecure/);
  });

  it('refuses http://localhost without a port and any non-loopback http host', () => {
    for (const uri of [
      'http://localhost/callback',
      'http://example.com:38117/callback',
      'http://192.168.0.10:38117/callback',
      'http://[::1]:38117/callback',
      'http://127.0.0.1.evil.com:38117/callback',
    ]) {
      expect(() =>
        buildOAuthClientRegistration({ ...publicLoopbackEnv, OAUTH_CLIENT_REDIRECT_URIS: uri }),
      ).toThrow(/insecure/);
    }
  });

  it('refuses a missing or invalid port on the fixed-port 127.0.0.1 form', () => {
    for (const uri of [
      'http://127.0.0.1:/callback',
      'http://127.0.0.1:0/callback',
      'http://127.0.0.1:1023/callback',
      'http://127.0.0.1:65536/callback',
      'http://127.0.0.1:38117',
      'http://127.0.0.1:38117/callback?x=1',
      'http://127.0.0.1:38117/callback#x',
    ]) {
      expect(() =>
        buildOAuthClientRegistration({ ...publicLoopbackEnv, OAUTH_CLIENT_REDIRECT_URIS: uri }),
      ).toThrow(/insecure/);
    }
  });
});

describe('callback-id marker (public native client, port-less http://127.0.0.1 only)', () => {
  const ENTRY = 'http://127.0.0.1/oauth/callback/{callback-id}';
  const publicEnv: NodeJS.ProcessEnv = {
    OAUTH_CLIENT_ID: 'pages-mcp', OAUTH_CLIENT_NAME: 'Pages MCP', OAUTH_CLIENT_TOKEN_AUTH: 'none',
  };

  it('stores the marker verbatim next to exact addresses for a public client', () => {
    const uris = ['http://127.0.0.1/callback', 'http://127.0.0.1/callback/dVofgff1j-l4', ENTRY,
      'https://antigravity.google/oauth-callback'];
    expect(buildOAuthClientRegistration({ ...publicEnv, OAUTH_CLIENT_REDIRECT_URIS: uris.join(',') }).redirectUris)
      .toEqual(uris);
  });

  it('refuses the marker for a confidential client', () => {
    expect(() => buildOAuthClientRegistration({ ...baseEnv, OAUTH_CLIENT_REDIRECT_URIS: ENTRY })).toThrow(/patterns/);
  });

  it.each([
    'http://127.0.0.1:5000/oauth/callback/{callback-id}',
    'http://localhost/oauth/callback/{callback-id}',
    'http://localhost:33418/oauth/callback/{callback-id}',
    'http://[::1]/oauth/callback/{callback-id}',
    'http://127.0.0.1.evil.test/oauth/callback/{callback-id}',
    'http://a@127.0.0.1/oauth/callback/{callback-id}',
    'https://127.0.0.1/oauth/callback/{callback-id}',
    'https://client.test/oauth/callback/{callback-id}',
    'http://127.0.0.1/{callback-id}',
    'http://127.0.0.1/{callback-id}/callback',
    'http://127.0.0.1/oauth/{callback-id}/{callback-id}',
    'http://127.0.0.1/oauth/callback/x{callback-id}',
    'http://127.0.0.1/oauth/callback/{callback-id}/',
    'http://127.0.0.1/oauth/callback/{callback-id}?x=1',
    'http://127.0.0.1/oauth/callback?id={callback-id}',
    'http://127.0.0.1/oauth/callback/{id}',
    'http://127.0.0.1/oauth/callback/{',
    'http://127.0.0.1/oauth/callback/*',
    'https://client.test/*',
  ])('refuses %s for a public client', (uri) => {
    expect(() => buildOAuthClientRegistration({ ...publicEnv, OAUTH_CLIENT_REDIRECT_URIS: uri })).toThrow(/patterns/);
  });
});
