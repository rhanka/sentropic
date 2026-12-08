import { describe, expect, it } from 'vitest';

import { TOKEN_EXCHANGE_GRANT_TYPE, type OAuthAuditEvent } from '../src/index.js';
import { createOauthPorts, createOauthRouterForTest } from './__fixtures__/oauth-fixtures.js';
import { basicAuth, saveOAuthCode, tokenRequest } from './__fixtures__/oauth-flow-fixtures.js';
import {
  mintSubject,
  publicImmoClient,
  RADAR_AUDIENCE,
  workloadClient,
} from './__fixtures__/token-exchange-fixtures.js';
import { refreshFixture } from './oauth/refresh-fixtures.js';

const collect = (): { events: OAuthAuditEvent[]; sink: (event: OAuthAuditEvent) => void } => {
  const events: OAuthAuditEvent[] = [];
  return { events, sink: (event) => events.push(event) };
};

const saveOfflineCode = (store: Parameters<typeof saveOAuthCode>[0], code: string) =>
  saveOAuthCode(store, code, {
    amr: ['federated'],
    audience: 'https://resource.test/mcp',
    issuer: 'http://localhost:9197',
    offlineGrantId: 'epoch-1',
    resource: 'https://resource.test/mcp',
    scope: 'openid profile offline_access',
  });

describe('OAuth outcome audit', () => {
  it('emits one line for an authorization_code success with offline_access and a refresh issued', async () => {
    const fixture = await refreshFixture();
    const { events, sink } = collect();
    const { router } = createOauthRouterForTest({
      oauthAudit: sink,
      ports: fixture.ports,
      refreshTokenTtlSeconds: 1296000,
    });
    await saveOfflineCode(fixture.store, 'offline-code');

    const response = await tokenRequest(router, { code: 'offline-code' });

    expect(response.status).toBe(200);
    const body = (await response.json()) as { refresh_token?: unknown };
    expect(typeof body.refresh_token).toBe('string');
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event).toMatchObject({
      client_id: 'example-rp',
      endpoint: 'token',
      grant_type: 'authorization_code',
      method: 'POST',
      refresh_issued: true,
      refresh_ttl_class: 'standard',
      scopes: ['offline_access', 'openid', 'profile'],
      status: 200,
    });
    expect(Number.isNaN(Date.parse(event.time))).toBe(false);
    expect(event.duration_ms).toEqual(expect.any(Number));
    expect(event.duration_ms).toBeGreaterThanOrEqual(0);
    expect(event).not.toHaveProperty('reason');
    expect(event).not.toHaveProperty('error');
  });

  it('emits one line for a refresh_token grant with a refresh issued', async () => {
    const fixture = await refreshFixture();
    const { events, sink } = collect();
    const { router } = createOauthRouterForTest({
      oauthAudit: sink,
      ports: fixture.ports,
      refreshTokenTtlSeconds: 1296000,
    });
    await saveOfflineCode(fixture.store, 'offline-code-renew');
    const issued = (await (await tokenRequest(router, { code: 'offline-code-renew' })).json()) as {
      refresh_token: string;
    };

    const response = await tokenRequest(router, { grant_type: 'refresh_token', refresh_token: issued.refresh_token });

    expect(response.status).toBe(200);
    const renewed = (await response.json()) as { refresh_token?: unknown };
    expect(typeof renewed.refresh_token).toBe('string');
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      client_id: 'example-rp',
      endpoint: 'token',
      grant_type: 'refresh_token',
      method: 'POST',
      refresh_issued: true,
      refresh_ttl_class: 'standard',
      scopes: ['offline_access', 'openid', 'profile'],
      status: 200,
    });
  });

  it('emits one line with the error code for a failed token exchange', async () => {
    const { ports, store } = await createOauthPorts({
      clients: [publicImmoClient()],
      serviceClients: [workloadClient()],
    });
    const { events, sink } = collect();
    const { router } = createOauthRouterForTest({ oauthAudit: sink, ports });
    const subject = await mintSubject(ports, store, {});
    const form = new URLSearchParams({
      audience: RADAR_AUDIENCE,
      grant_type: TOKEN_EXCHANGE_GRANT_TYPE,
      scope: 'immo:search',
      subject_token: subject,
      subject_token_type: 'urn:ietf:params:oauth:token-type:id_token',
    });

    const response = await router.request('/oauth/token', {
      body: form.toString(),
      headers: {
        authorization: basicAuth('immo-mcp-workload', 'workload-secret'),
        'content-type': 'application/x-www-form-urlencoded',
      },
      method: 'POST',
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'invalid_request' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      client_id: 'immo-mcp-workload',
      endpoint: 'token',
      error: 'invalid_request',
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
      method: 'POST',
      refresh_issued: false,
      status: 400,
    });
    expect(events[0]).not.toHaveProperty('refresh_ttl_class');
    expect(events[0]).not.toHaveProperty('reason');
  });

  it('never logs secrets, tokens, or descriptions that could echo input', async () => {
    const { ports } = await createOauthPorts();
    const { events, sink } = collect();
    const { router } = createOauthRouterForTest({ oauthAudit: sink, ports });
    const markers = {
      assertion: 'assertion-marker-redact-me',
      basicSecret: 'basic-marker-redact-me',
      clientSecret: 'client-secret-marker-redact-me',
      code: 'code-marker-redact-me',
      cookie: 'cookie-marker-redact-me',
      refreshToken: 'refresh-marker-redact-me',
      subjectToken: 'subject-marker-redact-me',
      verifier: 'verifier-marker-redact-me',
    };
    const form = new URLSearchParams({
      assertion: markers.assertion,
      client_secret: markers.clientSecret,
      code: markers.code,
      code_verifier: markers.verifier,
      grant_type: 'authorization_code',
      refresh_token: markers.refreshToken,
      subject_token: markers.subjectToken,
      token: markers.subjectToken,
    });

    const response = await router.request('/oauth/token', {
      body: form.toString(),
      headers: {
        authorization: basicAuth('example-rp', markers.basicSecret),
        cookie: `session=${markers.cookie}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      method: 'POST',
    });

    expect(response.status).toBe(401);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ endpoint: 'token', method: 'POST', status: 401, error: 'invalid_client' });
    // The line below is what the standalone IdP prints to stdout: assert on
    // its exact serialized shape, as a public MCP client secret or token must
    // never reach the logs even when the caller submits them.
    const line = JSON.stringify({ level: 30, msg: 'oauth_audit', ...events[0] });
    for (const marker of Object.values(markers)) {
      expect(line).not.toContain(marker);
    }
    for (const forbiddenKey of [
      '"error_description"',
      '"refresh_token"',
      '"code_verifier"',
      '"client_secret"',
      '"subject_token"',
      '"actor_token"',
      '"assertion"',
      '"authorization"',
      '"cookie"',
    ]) {
      expect(line).not.toContain(forbiddenKey);
    }
  });

  it('emits the closed-set error code for a failed authorization_code exchange', async () => {
    const { ports } = await createOauthPorts();
    const { events, sink } = collect();
    const { router } = createOauthRouterForTest({ oauthAudit: sink, ports });

    const response = await tokenRequest(router, { code: 'missing-code' });

    expect(response.status).toBe(400);
    expect(events).toHaveLength(1);
    // The token handler answers invalid_grant here: a closed-set member.
    expect(events[0].error).toBe('invalid_grant');
  });
});
