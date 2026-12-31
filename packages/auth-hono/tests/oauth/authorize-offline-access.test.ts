import { describe, expect, it } from 'vitest';
import { authorizePath, createOauthClient, createOauthPorts, createOauthRouterForTest } from '../__fixtures__/oauth-fixtures.js';
import { oauthChallenge, tokenRequest } from '../__fixtures__/oauth-flow-fixtures.js';
import { refreshFixture } from './refresh-fixtures.js';
import { createWellKnownRouter, hasOfflineCoverage, isRefreshEligibleClient } from '../../src/index.js';

describe('offline authorization consent', () => {
  it('should require both grants even when a registration bypasses the registration script', () => {
    const client = createOauthClient({ allowedScopes: ['offline_access'], grantTypes: ['refresh_token'] });
    expect(isRefreshEligibleClient(client)).toBe(false);
    client.grantTypes.push('authorization_code');
    expect(isRefreshEligibleClient(client)).toBe(true);
  });

  it('should require exact issuer, epoch, scope set and resource or explicit default approval', () => {
    const grant = { scopes: ['read', 'offline_access'], offlineScopes: ['read', 'offline_access'],
      offlineGrantId: 'epoch', offlineIssuer: 'https://idp.test', offlineConsentedAt: new Date(),
      approvedResources: ['https://a.test'], defaultAudienceApproved: false };
    const request = { issuer: 'https://idp.test', offlineGrantId: 'epoch', scope: 'read offline_access', resource: 'https://a.test' };
    expect(hasOfflineCoverage(grant, request)).toBe(true);
    expect(hasOfflineCoverage({ scopes: grant.scopes }, request)).toBe(false);
    for (const patch of [{ issuer: 'https://other.test' }, { offlineGrantId: 'old' },
      { scope: 'write offline_access' }, { resource: 'https://b.test' }, { resource: null }]) {
      expect(hasOfflineCoverage(grant, { ...request, ...patch })).toBe(false);
    }
    expect(hasOfflineCoverage({ ...grant, defaultAudienceApproved: true }, { ...request, resource: null })).toBe(true);
  });
  it('should advertise refresh without client_id, and per client when one is named', async () => {
    const f = await refreshFixture();
    const discovery = createWellKnownRouter({ issuer: 'http://localhost:9197', ports: f.ports });
    for (const endpoint of ['/openid-configuration', '/oauth-authorization-server']) {
      const general = await (await discovery.request(endpoint)).json();
      expect(general.grant_types_supported).toContain('refresh_token');
      expect(general.scopes_supported).toContain('offline_access');
      for (const name of ['unknown-client', '']) {
        const unknown = await (await discovery.request(`${endpoint}?client_id=${name}`)).json();
        expect(unknown.grant_types_supported).not.toContain('refresh_token');
        expect(unknown.scopes_supported).not.toContain('offline_access');
      }
      const enabled = await (await discovery.request(`${endpoint}?client_id=example-rp`)).json();
      expect(enabled.grant_types_supported).toContain('refresh_token');
      expect(enabled.scopes_supported).toContain('offline_access');
      f.client.requiredAcr = 'urn:sentropic:loa:bearer';
      expect((await (await discovery.request(`${endpoint}?client_id=example-rp`)).json()).grant_types_supported)
        .not.toContain('refresh_token');
      f.client.requiredAcr = null;
    }
    delete f.ports.oauthRefresh;
    const withoutStore = await (await discovery.request('/openid-configuration')).json();
    expect(withoutStore.grant_types_supported).not.toContain('refresh_token');
    expect(withoutStore.scopes_supported).not.toContain('offline_access');
  });
  it('should seal offline access only for opted-in clients and require current resource-specific consent', async () => {
    const f = await refreshFixture();
    const response = await f.router.request(authorizePath({ scope: 'profile offline_access', resource: 'https://resource.test/mcp' }));
    expect(new URL(response.headers.get('location')!).searchParams.has('code')).toBe(true);
    const other = await f.router.request(authorizePath({ scope: 'profile offline_access' }));
    expect(new URL(other.headers.get('location')!).searchParams.has('code')).toBe(true);
    f.withdraw();
    const legacy = await f.router.request(authorizePath({ scope: 'profile offline_access' }));
    expect(legacy.headers.get('location')).toContain('/auth/oauth/consent');
  });

  it.each([
    ['no refresh grant', { grantTypes: ['authorization_code'] }],
    ['no offline_access scope', { allowedScopes: ['openid', 'profile'] }],
    ['a required ACR', { requiredAcr: 'urn:sentropic:loa:bearer' }],
  ])('should sign in without renewal a client with %s', async (_label, patch) => {
    const f = await refreshFixture();
    Object.assign(f.client, patch);
    const response = await f.router.request(authorizePath({ code_challenge: oauthChallenge,
      resource: 'https://resource.test/mcp', scope: 'profile offline_access' }));
    const location = new URL(response.headers.get('location')!);
    expect(location.searchParams.get('error')).toBeNull();
    const tokens = await tokenRequest(f.router, { code: location.searchParams.get('code')! });
    expect(tokens.status).toBe(200);
    const body = await tokens.json();
    expect(body.scope).toBe('profile');
    expect(body.refresh_token).toBeUndefined();
    expect(f.rows.size).toBe(0);
  });

  it('should treat a lone ignored offline_access as an empty scope and still refuse any other scope', async () => {
    const { ports } = await createOauthPorts({ clients: [createOauthClient()], authenticated: true });
    const { router, stateCodec } = createOauthRouterForTest({ ports });
    const alone = new URL((await router.request(authorizePath({ scope: 'offline_access' }))).headers.get('location')!);
    expect(alone.pathname).toBe('/auth/oauth/consent');
    expect((await stateCodec.unseal(alone.searchParams.get('state')!))?.scope).toBe('');
    const other = await router.request(authorizePath({ scope: 'openid admin offline_access' }));
    expect(new URL(other.headers.get('location')!).searchParams.get('error')).toBe('invalid_scope');
  });
});
