import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Login screens render one federation button per configured provider. This drives the real
 * `listConfiguredFederationProviders` (env-only) and the real `/providers` route.
 */

const mocks = vi.hoisted(() => ({
  env: {} as Record<string, string | undefined>,
  federationWired: true,
}));

vi.mock('../../../src/config/env', () => ({ env: mocks.env }));
vi.mock('../../../src/services/identity/cm-federation-completion', () => ({
  createCmFederationCompletion: () => vi.fn(),
}));
vi.mock('../../../src/routes/auth/oauth', () => ({
  getSentropicOAuthPorts: () => ({ federation: mocks.federationWired ? {} : undefined }),
  resolveOAuthIssuer: () => 'https://idp.example',
  resolveOAuthUiBaseUrl: () => 'https://ui.example',
}));
vi.mock('../../../src/services/session-manager', () => ({ validateSession: vi.fn() }));
vi.mock('@sentropic/auth-hono', () => ({ createAuthSessionService: () => ({ createSession: vi.fn() }) }));

const { hostRedirectUri, listConfiguredFederationProviders } = await import('../../../src/services/auth/federation/registry');
const { createFederationRouter } = await import('../../../src/routes/namespaces/auth/federation');
const router = createFederationRouter('/api/v1/oauth/authorize');
const callback = (id: string) => `https://idp.example/api/v1/auth/federation/${id}/callback`;

describe('configured federation provider list', () => {
  beforeEach(() => {
    for (const key of Object.keys(mocks.env)) delete mocks.env[key];
    mocks.federationWired = true;
  });

  it('lists no provider when no credential is configured, Google included', async () => {
    expect(listConfiguredFederationProviders(callback)).toEqual([]);
    const res = await router.request('/providers');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toEqual({ providers: [] });
  });

  it('lists every configured provider in display order without Google', async () => {
    Object.assign(mocks.env, {
      GITHUB_OAUTH_CLIENT_ID: 'gh', GITHUB_OAUTH_CLIENT_SECRET: 'gh-secret',
      MICROSOFT_OAUTH_CLIENT_ID: 'ms', MICROSOFT_OAUTH_CLIENT_SECRET: 'ms-secret', MICROSOFT_OAUTH_TENANT: 'common',
      FACEBOOK_OAUTH_CLIENT_ID: 'fb', FACEBOOK_OAUTH_CLIENT_SECRET: 'fb-secret',
    });
    const res = await router.request('/providers');
    expect(await res.json()).toEqual({ providers: [
      { id: 'microsoft', label: 'Microsoft' },
      { id: 'github', label: 'GitHub' },
      { id: 'facebook', label: 'Facebook' },
    ] });
  });

  it('skips a provider whose credentials are partial', () => {
    Object.assign(mocks.env, { GOOGLE_OAUTH_CLIENT_ID: 'g' });
    expect(listConfiguredFederationProviders(callback)).toEqual([]);
    mocks.env.GOOGLE_OAUTH_CLIENT_SECRET = 'g-secret';
    expect(listConfiguredFederationProviders(callback)).toEqual([{ id: 'google', label: 'Google' }]);
  });

  it('lists nothing when federation is not wired on the host', async () => {
    Object.assign(mocks.env, { GOOGLE_OAUTH_CLIENT_ID: 'g', GOOGLE_OAUTH_CLIENT_SECRET: 'g-secret' });
    mocks.federationWired = false;
    expect(await (await router.request('/providers')).json()).toEqual({ providers: [] });
  });
});

describe('per-host federation callback', () => {
  const productCallback = 'https://app.example/api/v1/auth/federation/google/callback';

  it('uses the host callback when the shared override is unset or blank', () => {
    expect(hostRedirectUri(undefined, productCallback)).toBe(productCallback);
    expect(hostRedirectUri('', productCallback)).toBe(productCallback);
    expect(hostRedirectUri('   ', productCallback)).toBe(productCallback);
  });

  it('ignores an override that targets the other host or is malformed', () => {
    expect(hostRedirectUri(callback('google'), productCallback)).toBe(productCallback);
    expect(hostRedirectUri('not a url', productCallback)).toBe(productCallback);
  });

  it('honours an override aimed at the requesting host, scheme included', () => {
    const override = 'https://app.example/api/v1/auth/federation/google/callback?x=1';
    expect(hostRedirectUri(override, productCallback.replace('https:', 'http:'))).toBe(override);
  });

  it('keeps listing a provider whose shared override is blank', () => {
    Object.assign(mocks.env, { GOOGLE_OAUTH_CLIENT_ID: 'g', GOOGLE_OAUTH_CLIENT_SECRET: 's', GOOGLE_OAUTH_REDIRECT_URI: '' });
    expect(listConfiguredFederationProviders(callback)).toEqual([{ id: 'google', label: 'Google' }]);
  });
});
