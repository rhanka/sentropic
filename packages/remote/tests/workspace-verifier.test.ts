import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createApiTokenSource,
  createApiWorkspaceVerifier,
  remoteApiTokenRefreshSkewSeconds,
  remoteWorkspaceVerifyScope,
} from '../src/server/workspace-verifier.ts';

function fakeClock(startMs = 1_000_000) {
  let ms = startMs;
  return { now: () => new Date(ms), advanceSeconds: (s: number) => { ms += s * 1_000; } };
}
const okToken = (access_token: string, expires_in = 900) =>
  Response.json({ access_token, token_type: 'Bearer', expires_in, scope: remoteWorkspaceVerifyScope });
const okWs = () => Response.json({ workspaceId: 'ws-1', name: 'Workspace 1' });
const wsArgs = { userId: 'u1', tenantId: 't1', workspaceId: 'ws-1' };
const apiOrigin = 'https://preprod.sentropic.sent-tech.ca';
const idpIssuer = 'https://preprod.auth.sent-tech.ca';
const baseOpts = {
  issuerUrl: idpIssuer,
  resourceUri: apiOrigin,
  clientId: 'remote-preprod',
  clientSecret: 'test-client-secret-value',
};

test('createApiTokenSource mints at issuer endpoint with resource URI and refreshes inside 60 s skew', async () => {
  const clock = fakeClock();
  const mintCalls: Array<{ url: string; auth: string | null; body: string }> = [];
  const apiUrls: string[] = [];
  const apiAuth: string[] = [];
  let seq = 0;
  const source = createApiTokenSource({
    ...baseOpts, issuerUrl: `${idpIssuer}/`, resourceUri: `${apiOrigin}/`, now: clock.now,
    fetchImpl: async (input, init) => {
      mintCalls.push({ url: String(input), auth: new Headers(init?.headers).get('authorization'), body: String(init?.body ?? '') });
      return okToken(`tok-${++seq}`);
    },
  });
  const verifier = createApiWorkspaceVerifier({
    apiBaseUrl: `${apiOrigin}/`, ...source,
    fetchImpl: async (input, init) => {
      apiUrls.push(String(input));
      apiAuth.push(new Headers(init?.headers).get('authorization') ?? '');
      return okWs();
    },
  });
  assert.equal(remoteApiTokenRefreshSkewSeconds, 60);
  assert.deepEqual(await verifier(wsArgs), { workspaceId: 'ws-1', name: 'Workspace 1' });
  assert.equal(mintCalls[0].url, 'https://preprod.auth.sent-tech.ca/api/v1/auth/oauth/token');
  assert.equal(mintCalls[0].auth, `Basic ${Buffer.from('remote-preprod:test-client-secret-value', 'utf8').toString('base64')}`);
  const params = new URLSearchParams(mintCalls[0].body);
  assert.deepEqual([params.get('grant_type'), params.get('scope'), params.get('resource')], ['client_credentials', 'remote:workspace-verify', apiOrigin]);
  assert.match(apiUrls[0], /^https:\/\/preprod\.sentropic\.sent-tech\.ca\/api\/v1\/workspaces\/ws-1\/remote-verify/u);
  // 839 s elapsed => 61 s left (> 60 s skew): cached token reused.
  clock.advanceSeconds(839);
  assert.deepEqual(await verifier(wsArgs), { workspaceId: 'ws-1', name: 'Workspace 1' });
  assert.equal(mintCalls.length, 1);
  // 840 s elapsed => 60 s left (inside skew): re-mints a fresh token.
  clock.advanceSeconds(1);
  assert.deepEqual(await verifier(wsArgs), { workspaceId: 'ws-1', name: 'Workspace 1' });
  assert.equal(mintCalls.length, 2);
  assert.deepEqual(apiAuth, ['Bearer tok-1', 'Bearer tok-1', 'Bearer tok-2']);
});

test('createApiTokenSource uses explicit REMOTE_API_TOKEN_ENDPOINT override when provided', async () => {
  const seenUrls: string[] = [];
  const source = createApiTokenSource({
    ...baseOpts,
    issuerUrl: 'https://api.example.test',
    resourceUri: 'https://api.example.test',
    tokenEndpoint: 'https://api.example.test/api/v1/oauth/token',
    fetchImpl: async (input) => { seenUrls.push(String(input)); return okToken('co-located-tok'); },
  });
  assert.equal(await source.bearerToken(), 'co-located-tok');
  assert.deepEqual(seenUrls, ['https://api.example.test/api/v1/oauth/token']);
});

test('createApiTokenSource single-flights concurrent mint requests', async () => {
  let mintCount = 0;
  let release!: (res: Response) => void;
  const gate = new Promise<Response>((resolve) => { release = resolve; });
  const source = createApiTokenSource({
    ...baseOpts,
    now: fakeClock().now,
    fetchImpl: async () => { mintCount += 1; return gate; },
  });
  const first = source.bearerToken();
  const second = source.bearerToken();
  release(okToken('shared-tok'));
  assert.deepEqual(await Promise.all([first, second]), ['shared-tok', 'shared-tok']);
  assert.equal(mintCount, 1);
});

test('createApiWorkspaceVerifier clears cache and retries once on 401, recovering if retry succeeds', async () => {
  let mintCount = 0;
  const apiAuth: string[] = [];
  const source = createApiTokenSource({ ...baseOpts, now: fakeClock().now, fetchImpl: async () => okToken(`tok-${++mintCount}`) });
  const verifier = createApiWorkspaceVerifier({
    apiBaseUrl: apiOrigin, ...source,
    fetchImpl: async (_input, init) => {
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      apiAuth.push(auth);
      return auth === 'Bearer tok-1' ? new Response(null, { status: 401 }) : okWs();
    },
  });
  assert.deepEqual(await verifier(wsArgs), { workspaceId: 'ws-1', name: 'Workspace 1' });
  assert.equal(mintCount, 2);
  assert.deepEqual(apiAuth, ['Bearer tok-1', 'Bearer tok-2']);
});

test('createApiWorkspaceVerifier retries only once on repeated 401 and fails closed with null', async () => {
  let mintCount = 0;
  let apiCalls = 0;
  const source = createApiTokenSource({ ...baseOpts, now: fakeClock().now, fetchImpl: async () => okToken(`tok-${++mintCount}`) });
  const verifier = createApiWorkspaceVerifier({
    apiBaseUrl: apiOrigin, ...source,
    fetchImpl: async () => { apiCalls += 1; return new Response(null, { status: 401 }); },
  });
  assert.equal(await verifier(wsArgs), null);
  assert.equal(mintCount, 2);
  assert.equal(apiCalls, 2);
});

test('createApiWorkspaceVerifier awaits async bearerToken and does not retry on 403', async () => {
  let cleared = 0;
  let apiCalls = 0;
  const verifier = createApiWorkspaceVerifier({
    apiBaseUrl: apiOrigin, bearerToken: async () => 'async-token', onUnauthorized: () => { cleared += 1; },
    fetchImpl: async (_input, init) => {
      apiCalls += 1;
      assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer async-token');
      return new Response(null, { status: 403 });
    },
  });
  assert.equal(await verifier(wsArgs), null);
  assert.equal(cleared, 0);
  assert.equal(apiCalls, 1);
});

test('createApiWorkspaceVerifier returns null without throwing when mint endpoint is down or returns invalid_client', async () => {
  for (const mode of ['down', 'invalid_client'] as const) {
    let apiCalls = 0;
    const source = createApiTokenSource({
      ...baseOpts,
      fetchImpl: async () => mode === 'down'
        ? Promise.reject(new Error('ECONNREFUSED'))
        : Response.json({ error: 'invalid_client' }, { status: 401 }),
    });
    const verifier = createApiWorkspaceVerifier({
      apiBaseUrl: apiOrigin, ...source,
      fetchImpl: async () => { apiCalls += 1; return okWs(); },
    });
    assert.equal(await verifier(wsArgs), null, mode);
    assert.equal(apiCalls, 0, mode);
  }
});
