import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';

import {
  createOAuthAuditCapture,
  createOAuthAuditMiddleware,
  TOKEN_EXCHANGE_GRANT_TYPE,
  TOKEN_EXCHANGE_SUBJECT_TOKEN_TYPE,
  type OAuthAuditEvent,
} from '../src/index.js';
import { authorizePath, createOauthClient, createOauthPorts, createOauthRouterForTest } from './__fixtures__/oauth-fixtures.js';
import {
  basicAuth,
  formBody,
  oauthRedirectUri,
  oauthVerifier,
  saveOAuthCode,
  tokenRequest,
} from './__fixtures__/oauth-flow-fixtures.js';
import {
  mintSubject,
  publicAcmeClient,
  RS_AUDIENCE,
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
      audience: RS_AUDIENCE,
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

  it('logs a known client id that is an https address, and still hides an unknown or malformed one', async () => {
    const clientId = 'https://antigravity.google/oauth/client-metadata.json';
    const { ports } = await createOauthPorts({ clients: [createOauthClient({ clientId })] });
    const { events, sink } = collect();
    const { router } = createOauthRouterForTest({ oauthAudit: sink, ports });

    for (const claimed of [clientId, 'https://ghost.test/client.json', `${clientId}?x=1`]) {
      await router.request(authorizePath({ client_id: claimed }), { method: 'GET' });
    }

    expect(events.map((event) => event.client_id)).toEqual([clientId, 'invalid', 'invalid']);
    expect(JSON.stringify(events)).not.toContain('ghost.test');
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

  it('does not hang on an over-cap chunked body and logs no form-derived fields', async () => {
    const { ports } = await createOauthPorts();
    const { events, sink } = collect();
    const { router } = createOauthRouterForTest({ oauthAudit: sink, ports });
    const pad = 'x'.repeat(20 * 1024);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(`grant_type=authorization_code&code=missing-code&pad=${pad}`),
        );
        controller.close();
      },
    });
    const request = new Request('http://localhost/oauth/token', {
      body: stream,
      headers: {
        authorization: basicAuth('example-rp', 'client-secret'),
        'content-type': 'application/x-www-form-urlencoded',
      },
      method: 'POST',
      ...({ duplex: 'half' } as { duplex: 'half' }),
    });

    // The pre-fix snapshot awaited cancel() on the cloned tee branch, which
    // hangs while the handler side is unconsumed: fail fast with a clear
    // message instead of the generic test timeout.
    const response = await Promise.race([
      router.request(request),
      new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error('over-cap chunked body hung the token endpoint')), 3000);
      }),
    ]);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'invalid_grant' });
    expect(events).toHaveLength(1);
    // Header-derived identity survives; every form-derived field is absent:
    // the >16 KiB body skipped the snapshot but the handler still ran.
    expect(events[0]).toMatchObject({
      client_id: 'example-rp',
      endpoint: 'token',
      error: 'invalid_grant',
      method: 'POST',
      scopes: [],
      status: 400,
    });
    expect(events[0]).not.toHaveProperty('grant_type');
    expect(events[0]).not.toHaveProperty('unknown_scope_count');
  });

  it('skips the snapshot for an invalid-UTF-8 form body without breaking the handler', async () => {
    const { ports } = await createOauthPorts();
    const { events, sink } = collect();
    const { router } = createOauthRouterForTest({ oauthAudit: sink, ports });
    const prefix = new TextEncoder().encode('grant_type=authorization_code&client_id=example-rp&code=');
    const bytes = new Uint8Array(prefix.length + 2);
    bytes.set(prefix);
    bytes.set([0xff, 0xfe], prefix.length);

    const response = await router.request('/oauth/token', {
      body: bytes,
      headers: {
        authorization: basicAuth('example-rp', 'client-secret'),
        'content-type': 'application/x-www-form-urlencoded',
      },
      method: 'POST',
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: 'invalid_grant' });
    expect(events).toHaveLength(1);
    // The body is not fatal-decodable, so no form field is logged — but the
    // Basic identity and the handler outcome still are.
    expect(events[0]).toMatchObject({
      client_id: 'example-rp',
      endpoint: 'token',
      error: 'invalid_grant',
      method: 'POST',
      scopes: [],
      status: 400,
    });
    expect(events[0]).not.toHaveProperty('grant_type');
  });

  it('emits a 500 line when the handler throws', async () => {
    const { events, sink } = collect();
    const throwing = new Hono();
    throwing.use('/oauth/token', createOAuthAuditMiddleware({ endpoint: 'token', logger: sink }));
    throwing.post('/oauth/token', () => {
      throw new Error('handler boom');
    });

    const response = await throwing.request('/oauth/token', {
      body: 'grant_type=client_credentials',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    });

    expect(response.status).toBe(500);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      endpoint: 'token',
      grant_type: 'client_credentials',
      method: 'POST',
      refresh_issued: false,
      scopes: [],
      status: 500,
    });
  });

  it('emits one line for a revoke success', async () => {
    const { ports, store } = await createOauthPorts();
    const { events, sink } = collect();
    const { router } = createOauthRouterForTest({ oauthAudit: sink, ports });
    await saveOAuthCode(store, 'code-revoke-audit');
    const issued = (await (await tokenRequest(router, { code: 'code-revoke-audit' })).json()) as {
      access_token: string;
    };
    expect(events).toHaveLength(1);
    events.length = 0;

    const response = await router.request('/oauth/revoke', {
      body: formBody({ token: issued.access_token }),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      method: 'POST',
    });

    expect(response.status).toBe(200);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      endpoint: 'revoke',
      method: 'POST',
      refresh_issued: false,
      scopes: [],
      status: 200,
    });
    expect(events[0]).not.toHaveProperty('error');
    expect(events[0]).not.toHaveProperty('client_id');
  });

  it('emits one line for an introspect success with the server-echoed client', async () => {
    const { ports, store } = await createOauthPorts();
    const { events, sink } = collect();
    const { router } = createOauthRouterForTest({ oauthAudit: sink, ports });
    await saveOAuthCode(store, 'code-introspect-audit');
    const issued = (await (await tokenRequest(router, { code: 'code-introspect-audit' })).json()) as {
      access_token: string;
    };
    events.length = 0;

    const response = await router.request('/oauth/introspect', {
      body: formBody({ token: issued.access_token }),
      headers: {
        authorization: basicAuth('example-rp', 'client-secret'),
        'content-type': 'application/x-www-form-urlencoded',
      },
      method: 'POST',
    });

    expect(response.status).toBe(200);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      client_id: 'example-rp',
      endpoint: 'introspect',
      method: 'POST',
      refresh_issued: false,
      scopes: ['email', 'openid', 'profile'],
      status: 200,
    });
    expect(events[0]).not.toHaveProperty('error');
  });

  it('emits one line for a token-exchange success with the granted scope', async () => {
    const { ports, store } = await createOauthPorts({
      clients: [publicAcmeClient()],
      serviceClients: [workloadClient()],
    });
    const { events, sink } = collect();
    const { router } = createOauthRouterForTest({ oauthAudit: sink, ports });
    const subject = await mintSubject(ports, store, {});

    const response = await router.request('/oauth/token', {
      body: new URLSearchParams({
        audience: RS_AUDIENCE,
        grant_type: TOKEN_EXCHANGE_GRANT_TYPE,
        scope: 'acme:search',
        subject_token: subject,
        subject_token_type: TOKEN_EXCHANGE_SUBJECT_TOKEN_TYPE,
      }).toString(),
      headers: {
        authorization: basicAuth('rs-workload-client', 'workload-secret'),
        'content-type': 'application/x-www-form-urlencoded',
      },
      method: 'POST',
    });

    expect(response.status).toBe(200);
    expect(events).toHaveLength(1);
    // The granted response scope is server-validated, so it is logged as-is;
    // the acme scope is outside the test router's default request allowlist,
    // so the requested value still collapses to the unknown count.
    expect(events[0]).toMatchObject({
      client_id: 'rs-workload-client',
      endpoint: 'token',
      grant_type: TOKEN_EXCHANGE_GRANT_TYPE,
      method: 'POST',
      refresh_issued: false,
      scopes: ['acme:search'],
      status: 200,
      unknown_scope_count: 1,
    });
    expect(events[0]).not.toHaveProperty('error');
  });
});
