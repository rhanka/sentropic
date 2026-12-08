/**
 * oauth-register-remote-client.test.ts — M-SEN-2 (WET-2.2 / remote-fastlane r17 §5.5).
 *
 * Unit-tests the prod-safe `remote` OAuth client preset and the `OAUTH_CLIENT_TENANT_ID` binding of
 * `api/src/scripts/oauth-register-client.ts`. The registration matrix (§5.5) pins, per tier:
 * client/audience `remote`, one callback only (`/auth/callback` on the tier host),
 * `client_secret_basic` + authorization code (S256), required ACR `passkey-fresh` and exactly one
 * allowed subject. Clause 1 makes the shared tenant `sentropic` (never a reserved site/mesh name).
 */
import { describe, expect, it } from 'vitest';

import {
  PASSKEY_FRESH_ACR,
  REMOTE_CLIENT_ID,
  REMOTE_CLIENT_PRESET,
  buildOAuthClientRegistration,
  resolvePolicyUpdate,
  resolveTenantWrite,
} from '../../src/scripts/oauth-register-client';

const PREPROD_CALLBACK = 'https://preprod.remote.sent-tech.ca/auth/callback';

const remoteEnv: NodeJS.ProcessEnv = {
  OAUTH_CLIENT_PRESET: 'remote',
  OAUTH_CLIENT_REDIRECT_URIS: PREPROD_CALLBACK,
  OAUTH_CLIENT_SECRET: 'strong-prod-secret-value-123456',
  OAUTH_CLIENT_ALLOWED_USER_IDS: 'user-owner-1',
};

describe('remote preset (Spec §5.5 IdP registration matrix, preprod tier)', () => {
  it('registers tenant-bound, passkey-fresh, confidential, single-subject, magic-link-off', () => {
    const values = buildOAuthClientRegistration({ ...remoteEnv });

    expect(values.clientId).toBe('remote');
    expect(values.id).toBe('client-remote');
    expect(values.tokenEndpointAuthMethod).toBe('client_secret_basic');
    expect(values.clientSecretHash).toMatch(/^[0-9a-f]{64}$/);
    expect(values.grantTypes).toEqual(['authorization_code']);
    expect(values.responseTypes).toEqual(['code']);
    expect(values.requirePkce).toBe(true);
    expect(values.requiredAcr).toBe(PASSKEY_FRESH_ACR);
    expect(values.allowedUserIds).toEqual(['user-owner-1']);
    expect(values.requireTenant).toBe(true);
    expect(values.tenantId).toBe('sentropic');
    expect(values.magicLinkSignIn).toBe(false);
    expect(values.redirectUris).toEqual([PREPROD_CALLBACK]);
  });

  it('pins the preset contract (client id, name and the tier-bound policy keys)', () => {
    expect(REMOTE_CLIENT_ID).toBe('remote');
    expect(REMOTE_CLIENT_PRESET).toMatchObject({
      OAUTH_CLIENT_ID: 'remote',
      OAUTH_CLIENT_NAME: 'Sentropic Remote Control',
      OAUTH_CLIENT_TOKEN_AUTH: 'client_secret_basic',
      OAUTH_CLIENT_GRANT_TYPES: 'authorization_code',
      OAUTH_CLIENT_SCOPES: 'openid,profile,email',
      OAUTH_CLIENT_REQUIRED_ACR: PASSKEY_FRESH_ACR,
      OAUTH_CLIENT_REQUIRE_TENANT: 'true',
      OAUTH_CLIENT_TENANT_ID: 'sentropic',
      OAUTH_CLIENT_MAGIC_LINK_SIGN_IN: 'false',
    });
  });

  it('accepts the production tier callback (exactly one URI)', () => {
    const values = buildOAuthClientRegistration({
      ...remoteEnv, OAUTH_CLIENT_REDIRECT_URIS: 'https://remote.sent-tech.ca/auth/callback',
    });
    expect(values.redirectUris).toEqual(['https://remote.sent-tech.ca/auth/callback']);
  });
});

describe('remote preset fail-closed guards', () => {
  it('requires the secret, the redirect URIs and the allowed subject', () => {
    for (const key of ['OAUTH_CLIENT_REDIRECT_URIS', 'OAUTH_CLIENT_SECRET', 'OAUTH_CLIENT_ALLOWED_USER_IDS']) {
      expect(() => buildOAuthClientRegistration({ ...remoteEnv, [key]: ' ' })).toThrow(new RegExp(key));
    }
  });

  it('refuses anything but the exact tier /auth/callback: sibling paths, other hosts, several URIs', () => {
    for (const uris of [
      'https://remote.sent-tech.ca/other',
      'https://remote.sent-tech.ca/auth/callback/x',
      'https://evil.example.com/auth/callback',
      'https://preprod.remote.sent-tech.ca:8443/auth/callback',
      `${PREPROD_CALLBACK},https://remote.sent-tech.ca/auth/callback`,
    ]) {
      expect(() => buildOAuthClientRegistration({ ...remoteEnv, OAUTH_CLIENT_REDIRECT_URIS: uris }))
        .toThrow(/exactly one redirect URI/);
    }
    // Plain http is rejected earlier by the generic insecure-URI guard, not by the preset guard.
    expect(() => buildOAuthClientRegistration({
      ...remoteEnv, OAUTH_CLIENT_REDIRECT_URIS: 'http://preprod.remote.sent-tech.ca/auth/callback',
    })).toThrow(/insecure/);
  });

  it('refuses an empty or multi-subject allowlist on day 1', () => {
    expect(() => buildOAuthClientRegistration({ ...remoteEnv, OAUTH_CLIENT_ALLOWED_USER_IDS: '' }))
      .toThrow(/ALLOWED_USER_IDS/);
    expect(() => buildOAuthClientRegistration({ ...remoteEnv, OAUTH_CLIENT_ALLOWED_USER_IDS: 'user-1,user-2' }))
      .toThrow(/exactly one subject/);
  });

  it('refuses a weaker ACR, a public client, refresh, magic-link or tenant-less policy', () => {
    expect(() => buildOAuthClientRegistration({ ...remoteEnv, OAUTH_CLIENT_REQUIRED_ACR: 'urn:sentropic:loa:bearer' }))
      .toThrow(/REQUIRED_ACR/);
    expect(() => buildOAuthClientRegistration({ ...remoteEnv, OAUTH_CLIENT_TOKEN_AUTH: 'none' }))
      .toThrow(/TOKEN_AUTH/);
    expect(() => buildOAuthClientRegistration({ ...remoteEnv, OAUTH_CLIENT_GRANT_TYPES: 'authorization_code,refresh_token' }))
      .toThrow(/GRANT_TYPES/);
    expect(() => buildOAuthClientRegistration({ ...remoteEnv, OAUTH_CLIENT_MAGIC_LINK_SIGN_IN: 'true' }))
      .toThrow(/MAGIC_LINK_SIGN_IN/);
    expect(() => buildOAuthClientRegistration({ ...remoteEnv, OAUTH_CLIENT_REQUIRE_TENANT: 'false' }))
      .toThrow(/REQUIRE_TENANT/);
  });

  it('refuses a reserved site/mesh name as the tenant (WET-2.2 clause 1)', () => {
    // An explicitly empty value is NOT refused: for the remote preset it falls back to
    // 'sentropic' (see the next test); only named refusals throw.
    for (const tenant of ['remote', 'remote-prod', 'remote-preprod', 'pages', 'pages-prod']) {
      expect(() => buildOAuthClientRegistration({ ...remoteEnv, OAUTH_CLIENT_TENANT_ID: tenant }))
        .toThrow(/TENANT_ID/);
    }
  });

  it('never yields a NULL tenant on a new row: an explicitly empty OAUTH_CLIENT_TENANT_ID falls back to the preset sentropic', () => {
    const values = buildOAuthClientRegistration({ ...remoteEnv, OAUTH_CLIENT_TENANT_ID: '' });
    expect(values.tenantId).toBe('sentropic');
  });
});

describe('OAUTH_CLIENT_TENANT_ID (outside the remote preset)', () => {
  const serviceEnv: NodeJS.ProcessEnv = {
    OAUTH_CLIENT_ID: 'immo-mcp',
    OAUTH_CLIENT_REDIRECT_URIS: 'https://claude.ai/api/mcp/auth_callback',
    OAUTH_CLIENT_SECRET: 'a-strong-generated-secret-value',
    OAUTH_CLIENT_TENANT_ID: 'sentropic',
  };

  it('leaves the tenant unset when the variable is omitted (keep the column default)', () => {
    expect(buildOAuthClientRegistration({ ...serviceEnv, OAUTH_CLIENT_TENANT_ID: '' }).tenantId).toBeNull();
  });

  it('rejects an unknown or reserved tenant that the client policy would refuse', () => {
    expect(() => buildOAuthClientRegistration({ ...serviceEnv, OAUTH_CLIENT_TENANT_ID: 'nowhere' }))
      .toThrow(/TENANT_ID/);
    expect(() => buildOAuthClientRegistration({ ...serviceEnv, OAUTH_CLIENT_TENANT_ID: 'remote' }))
      .toThrow(/TENANT_ID/);
  });
});

describe('tenant preservation on rotation (secret rotation omits the variable)', () => {
  const stored = {
    allowedUserIds: ['user-owner-1'],
    requiredAcr: PASSKEY_FRESH_ACR,
    requireTenant: true,
    tenantId: 'sentropic',
  };

  it('preserves the stored tenant and policy across a secret-only rotation', () => {
    const incoming = buildOAuthClientRegistration({
      OAUTH_CLIENT_PRESET: 'remote',
      OAUTH_CLIENT_REDIRECT_URIS: PREPROD_CALLBACK,
      OAUTH_CLIENT_SECRET: 'a-rotated-secret-value-987654321',
      OAUTH_CLIENT_ALLOWED_USER_IDS: 'user-owner-1',
      OAUTH_CLIENT_TENANT_ID: '',
    });
    // The preset binding is non-clearable: the empty value re-asserts 'sentropic' instead of null.
    expect(incoming.tenantId).toBe('sentropic');

    const policy = resolvePolicyUpdate(stored, incoming);
    expect(policy.tenantId ?? stored.tenantId).toBe('sentropic');
    expect(policy.requiredAcr).toBe(PASSKEY_FRESH_ACR);
    expect(policy.allowedUserIds).toEqual(['user-owner-1']);
  });

  it('preserves the stored tenant of a non-preset client when the variable is omitted', () => {
    const incoming = buildOAuthClientRegistration({
      OAUTH_CLIENT_ID: 'immo-mcp',
      OAUTH_CLIENT_REDIRECT_URIS: 'https://claude.ai/api/mcp/auth_callback',
      OAUTH_CLIENT_SECRET: 'a-rotated-secret-value-987654321',
      OAUTH_CLIENT_TENANT_ID: '',
    });
    expect(incoming.tenantId).toBeNull();

    const policy = resolvePolicyUpdate(stored, incoming);
    expect(policy.tenantId).toBe('sentropic');
  });
});

describe('resolveTenantWrite (never write an explicit NULL tenant_id)', () => {
  it('omits the key on a new row with no tenant, so the insert keeps the column default', () => {
    expect(resolveTenantWrite(null, null)).toEqual({});
    expect('tenantId' in resolveTenantWrite(undefined, undefined)).toBe(false);
  });

  it('writes an explicit tenant on a new row', () => {
    expect(resolveTenantWrite(null, 'sentropic')).toEqual({ tenantId: 'sentropic' });
  });

  it('keeps the stored tenant on a rotation that omits the variable', () => {
    expect(resolveTenantWrite('sentropic', null)).toEqual({ tenantId: 'sentropic' });
  });

  it('lets an explicit rotation value win over the stored one', () => {
    expect(resolveTenantWrite('old-tenant', 'sentropic')).toEqual({ tenantId: 'sentropic' });
  });
});
