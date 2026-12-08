import { describe, expect, it } from 'vitest';

import { createOAuthAuditCapture, TOKEN_EXCHANGE_GRANT_TYPE, type OAuthAuditEvent } from '../src/index.js';
import { authorizePath, createOauthClient, createOauthPorts, createOauthRouterForTest } from './__fixtures__/oauth-fixtures.js';
import {
  basicAuth,
  oauthRedirectUri,
  oauthVerifier,
  saveOAuthCode,
  tokenRequest,
} from './__fixtures__/oauth-flow-fixtures.js';
import { mintSubject, RADAR_AUDIENCE, workloadClient } from './__fixtures__/token-exchange-fixtures.js';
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
      scopes: ['offline_access', 'openid', 'profile'],
      status: 200,
    });
    expect(event).not.toHaveProperty('refresh_ttl_class');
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
      scopes: ['offline_access', 'openid', 'profile'],
      status: 200,
    });
    expect(events[1]).not.toHaveProperty('refresh_ttl_class');
  });

  it('emits one line with the error code for a failed token exchange', async () => {
    const workloadTemplate = workloadClient();
    const workload = {
      ...workloadTemplate,
      allowedScopes: ['rs:search'],
      clientId: 'rs-workload-client',
      exchangePolicy: workloadTemplate.exchangePolicy
        ? { ...workloadTemplate.exchangePolicy, actorSub: 'rs-workload-client', allowedScopes: ['rs:search'] }
        : workloadTemplate.exchangePolicy,
    };
    const { ports, store } = await createOauthPorts({
      clients: [createOauthClient()],
      serviceClients: [workload],
    });
    const { events, sink } = collect();
    const { router } = createOauthRouterForTest({ oauthAudit: sink, ports });
    const subject = await mintSubject(ports, store, {});
    const form = new URLSearchParams({
      audience: RADAR_AUDIENCE,
      grant_type: TOKEN_EXCHANGE_GRANT_TYPE,
      scope: 'rs:search',
      subject_token: subject,
      subject_token_type: 'urn:ietf:params:oauth:token-type:id_token',
    });

    const response = await router.request('/oauth/token', {
      body: form.toString(),
      headers: {
        authorization: basicAuth('rs-workload-client', 'workload-secret'),
        'content-type': 'application/x-www-form-urlencoded',
      },
      method: 'POST',
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'invalid_request' });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      client_id: 'rs-workload-client',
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

  it('logs invalid for a Basic value with no colon and never logs the raw value', async () => {
    const { ports } = await createOauthPorts();
    const { events, sink } = collect();
    const { router } = createOauthRouterForTest({ oauthAudit: sink, ports });
    // No colon: attacker-controlled Basic content, e.g. a pasted secret.
    const smuggled = 'smuggled-secret-marker-zz9';

    const response = await router.request('/oauth/token', {
      body: new URLSearchParams({ code: 'missing-code', grant_type: 'authorization_code' }).toString(),
      headers: {
        authorization: `Basic ${Buffer.from(smuggled, 'utf8').toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      method: 'POST',
    });

    expect(response.status).toBe(401);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ client_id: 'invalid', endpoint: 'token', status: 401 });
    const line = JSON.stringify({ level: 30, msg: 'oauth_audit', ...events[0] });
    expect(line).not.toContain(smuggled);
  });

  it('logs invalid for a malformed Basic credential', async () => {
    const { ports } = await createOauthPorts();
    const { events, sink } = collect();
    const { router } = createOauthRouterForTest({ oauthAudit: sink, ports });

    const response = await router.request('/oauth/token', {
      body: new URLSearchParams({ code: 'missing-code', grant_type: 'authorization_code' }).toString(),
      headers: {
        authorization: 'Basic !!!not-base64!!!',
        'content-type': 'application/x-www-form-urlencoded',
      },
      method: 'POST',
    });

    expect(response.status).toBe(401);
    expect(events).toHaveLength(1);
    expect(events[0].client_id).toBe('invalid');
  });

  it('logs invalid for oversized and control-char client ids without echoing them', async () => {
    const { ports } = await createOauthPorts();
    const { events, sink } = collect();
    const { router } = createOauthRouterForTest({ oauthAudit: sink, ports });
    const oversized = `example-rp-${'x'.repeat(120)}`;
    expect(oversized.length).toBeGreaterThan(128);

    const oversizedResponse = await router.request('/oauth/token', {
      body: new URLSearchParams({ client_id: oversized, code: 'missing-code', grant_type: 'authorization_code' }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    });
    const injectedResponse = await router.request('/oauth/token', {
      body: new URLSearchParams({
        client_id: 'example-rp\ninjected',
        code: 'missing-code',
        grant_type: 'authorization_code',
      }).toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    });

    expect(oversizedResponse.status).toBe(401);
    expect(injectedResponse.status).toBe(401);
    expect(events).toHaveLength(2);
    expect(events[0].client_id).toBe('invalid');
    expect(events[1].client_id).toBe('invalid');
    const line = JSON.stringify({ level: 30, msg: 'oauth_audit', ...events[0] });
    expect(line).not.toContain(oversized);
    expect(JSON.stringify(events[1])).not.toContain('example-rp\ninjected');
  });

  it('logs invalid for a strict-valid but unknown client id', async () => {
    const { ports } = await createOauthPorts();
    const { events, sink } = collect();
    const { router } = createOauthRouterForTest({ oauthAudit: sink, ports });

    const response = await router.request(authorizePath({ client_id: 'ghost-client-9' }), { method: 'GET' });

    expect(response.status).toBe(400);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ client_id: 'invalid', endpoint: 'authorize', error: 'invalid_request' });
    expect(JSON.stringify(events[0])).not.toContain('ghost-client-9');
  });

  it('collapses unknown, oversized and control-char scopes to a count', async () => {
    const { ports } = await createOauthPorts();
    const { events, sink } = collect();
    const { router } = createOauthRouterForTest({ oauthAudit: sink, ports });
    const big = `zz${'y'.repeat(300)}`;

    const response = await router.request('/oauth/token', {
      body: new URLSearchParams({
        code: 'missing-code',
        code_verifier: oauthVerifier,
        grant_type: 'authorization_code',
        redirect_uri: oauthRedirectUri,
        scope: ['openid', 'no:such-scope', big, 'bad\x01scope'].join(' '),
      }).toString(),
      headers: {
        authorization: basicAuth('example-rp', 'client-secret'),
        'content-type': 'application/x-www-form-urlencoded',
      },
      method: 'POST',
    });

    expect(response.status).toBe(400);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ scopes: ['openid'], status: 400, unknown_scope_count: 3 });
    const line = JSON.stringify({ level: 30, msg: 'oauth_audit', ...events[0] });
    expect(line).not.toContain('no:such-scope');
    expect(line).not.toContain(big);
  });

  it('logs only the allowlisted error on authorize redirects, never code or state', async () => {
    const { ports } = await createOauthPorts();
    const { events, sink } = collect();
    const { router } = createOauthRouterForTest({ oauthAudit: sink, ports });

    const response = await router.request(authorizePath({ response_type: 'token' }), { method: 'GET' });

    expect(response.status).toBe(302);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      client_id: 'example-rp',
      endpoint: 'authorize',
      error: 'unsupported_response_type',
      method: 'GET',
      scopes: ['email', 'openid', 'profile'],
      status: 302,
    });
    const line = JSON.stringify({ level: 30, msg: 'oauth_audit', ...events[0] });
    expect(line).not.toContain('rp-state');
    expect(line).not.toContain('Location');
  });

  it('skips the body snapshot for non-form posts', async () => {
    const { ports } = await createOauthPorts();
    const { events, sink } = collect();
    const { router } = createOauthRouterForTest({ oauthAudit: sink, ports });

    const response = await router.request('/oauth/token', {
      body: JSON.stringify({ client_id: 'example-rp', code: 'missing-code', grant_type: 'authorization_code' }),
      headers: { 'content-type': 'application/json' },
      method: 'POST',
    });

    expect(response.status).toBe(400);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      endpoint: 'token',
      error: 'unsupported_grant_type',
      method: 'POST',
      scopes: [],
      status: 400,
    });
    expect(events[0]).not.toHaveProperty('grant_type');
    expect(events[0]).not.toHaveProperty('client_id');
    expect(events[0]).not.toHaveProperty('unknown_scope_count');
  });

  it('never lets a throwing sink break the response', async () => {
    const { ports } = await createOauthPorts();
    const { router } = createOauthRouterForTest({
      oauthAudit: () => {
        throw new Error('sink boom');
      },
      ports,
    });

    const response = await tokenRequest(router, { code: 'missing-code' });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'invalid_grant' });
  });

  it('keeps exactly one line per request when attempts retry', async () => {
    const { ports } = await createOauthPorts();
    // A pass-through sink sees every execution: two attempts, two events.
    const direct = collect();
    const directRouter = createOauthRouterForTest({ oauthAudit: direct.sink, ports }).router;
    await tokenRequest(directRouter, { code: 'missing-code' });
    await tokenRequest(directRouter, { code: 'missing-code' });
    expect(direct.events).toHaveLength(2);

    // The CM ingress passes a capture instead and flushes once after commit:
    // the second attempt overwrites the first, so rolled-back lines stay silent.
    const capture = createOAuthAuditCapture();
    const staged = createOauthRouterForTest({ oauthAudit: capture.sink, ports }).router;
    await tokenRequest(staged, { code: 'missing-code' });
    await tokenRequest(staged, { code: 'missing-code' });
    const pending = capture.take();
    expect(pending).toBeDefined();
    expect(pending).toMatchObject({ endpoint: 'token', error: 'invalid_grant', status: 400 });
    expect(capture.take()).toBeUndefined();
  });
});
