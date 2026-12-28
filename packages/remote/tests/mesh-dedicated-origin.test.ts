import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { createClusterMeshUpgradeBridge } from '#cluster-mesh/upgrade-bridge';
import { WebSocket, WebSocketServer } from 'ws';
import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import { createClusterMeshPlugin, createClusterMeshRuntime } from '@sentropic/cluster-mesh';
import { AuditPgSink, auditReadinessProbeSql } from '../src/audit/pg-sink.ts';
import type { BrokerReceipt } from '../src/audit/broker.ts';
import { buildContentSecurityPolicy, createMondayRemoteRuntime, createRemoteModule, createRemoteService, parseRemoteOptions, type MondayRuntimeDeps } from '../src/main.ts';
import type { BrokerGeneration, BrokerGenerationState } from '../src/server/broker-generation.ts';
import { InMemoryControlStateStore } from '../src/server/control-state-store.ts';
import * as feature from '../src/server/feature.ts';
import { createRemoteNodeHandler } from '../src/server/mesh.ts';
import { PgStepUpJtiStore, stepUpJtiSchemaCheckSql } from '../src/server/step-up.ts';
import { Clock } from './fixtures/broker/scenario.ts';
import { preprodConfig } from './fixtures/config/activation.ts';

// The dedicated Remote origin serves its UI at `/` (src/main.ts). These probes
// run the shipped entrypoint composition, whose public listener is the mesh
// plugin carrying the registered feature, against its own root served without
// any mesh in between.
const origin = 'https://preprod.remote.sent-tech.ca';
const ownerCookie = '__Host-remote_session=owner-tok';
const nowMs = Date.parse('2026-12-07T12:00:00.000Z');
const generationId = 'remote-dedicated-origin';
const publicPem = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' }).toString();
const readCredential = (path: string) =>
  path.endsWith('/REMOTE_PINNED_NODE_PUBLIC_KEY') ? publicPem : 'postgres://stub@127.0.0.1:5432/stub';

function claimedGeneration(clock: Clock): BrokerGeneration {
  const state = (): BrokerGenerationState => ({
    confirmed: true, brokerGeneration: 1, bootId: 'boot-test', runState: 'running',
    confirmedAgeMs: 0, superseded: false, stateGeneration: 1, fencedThroughGeneration: 0,
    authorityExpiresAtMs: clock.now() + 6_000, authorityBootDeadline: null, barrierPending: false,
    barrierComplete: true, clockUnqualified: false,
  });
  return {
    claim: async () => ({
      kind: 'claimed',
      claim: {
        brokerGeneration: 1, bootId: 'boot-test', killed: false, quarantined: false,
        revokedNodeFingerprints: [], stateGeneration: 1, fencedThroughGeneration: 0,
      },
    }),
    start: () => {}, isConfirmed: () => true, authorityValid: () => true, barrierComplete: () => true,
    checkClockContinuity: () => true, state, markCleanStop: async () => true, stop: () => {}, close: async () => {},
    adoptStateGeneration: () => {},
  };
}

function fixture(t: { after: (fn: () => unknown) => void }) {
  const clock = new Clock();
  clock.advance(nowMs);
  const scratch = join(process.cwd(), '.tmp');
  mkdirSync(scratch, { recursive: true });
  const uiDir = mkdtempSync(join(scratch, 'dedicated-ui-'));
  t.after(() => rmSync(uiDir, { recursive: true, force: true }));
  mkdirSync(join(uiDir, 'assets'));
  writeFileSync(join(uiDir, 'index.html'), '<!doctype html><html><body>remote</body></html>');
  writeFileSync(join(uiDir, 'assets', 'shell.html'), '<!doctype html><html><body>remote</body></html>');
  writeFileSync(join(uiDir, 'assets', 'app.js'), 'export {};\n');
  writeFileSync(join(uiDir, 'assets', 'base.css'), 'body{}\n');
  const pool = {
    query: (async (sql: string) => {
      if (sql === auditReadinessProbeSql) return { rows: [{ has_table_privilege: true }], rowCount: 1 };
      if (sql === stepUpJtiSchemaCheckSql) return { rows: [{ exists: true }], rowCount: 1 };
      return { rows: [{ '?column?': 1 }], rowCount: 1 };
    }) as never,
  };
  const session = async (request: Request) => request.headers.get('cookie') === ownerCookie
    ? { siteSessionId: 'site-1', expiresAt: clock.now() + 3_600_000, meshId: 'remote-preprod', tenantId: 'sentropic', userId: 'owner-sub' }
    : null;
  let root: Hono | undefined;
  const config = parseRemoteOptions({
    ...preprodConfig,
    REMOTE_AUDIT_BACKEND: 'postgres',
    REMOTE_TENANT_ID: 'sentropic',
    REMOTE_OWNER_USER_ID: 'owner-sub',
    REMOTE_PINNED_NODE_ID: 'ws-1',
    REMOTE_PINNED_NODE_PUBLIC_KEY_REF: 'preprod-pinned-node-pub',
    REMOTE_V1_EXPIRES_AT: '2026-12-21T00:00:00.000Z',
    REMOTE_PUBLIC_PORT: '0',
    REMOTE_HEALTH_PORT: '0',
    REMOTE_UTC_ERROR_BOUND_MS: '100',
    REMOTE_UI_DIST_DIR: uiDir,
  }, { readCredential, now: () => clock.now() });
  const deps: MondayRuntimeDeps = {
    useLiveAuth: false,
    readCredential,
    clock,
    host: '127.0.0.1',
    log: () => undefined,
    siteLoginBackend: {
      isAvailable: () => true,
      // The login port receives the production root itself: UI, control and
      // login routes are all mounted on it.
      mount(app, routes) {
        root = app;
        app.post(routes.path + '/logout', () => new Response(null, { status: 200 }));
      },
      authorizeWebSocket: session,
      authorizeRequest: session,
    },
    stepUpProofSource: { isAvailable: () => true, readProof: async () => null },
    auditSink: new AuditPgSink<BrokerReceipt>({ now: () => clock.now(), pool }),
    stepUpJtiStore: new PgStepUpJtiStore({ now: () => clock.now(), pool }),
    controlStateStore: new InMemoryControlStateStore({ now: () => clock.now() }),
    brokerGeneration: claimedGeneration(clock),
    qualifiedClock: { sample: () => ({ bootTimeMs: 1_000, utcMs: clock.now(), utcErrorBoundMs: 10 }) },
  };
  return { config, deps, clock, get root() { return root; } };
}

async function dedicatedRuntime(t: { after: (fn: () => unknown) => void }) {
  const setup = fixture(t);
  const { config, deps, clock } = setup;
  const runtime = createMondayRemoteRuntime(config, deps);
  const { root } = setup;
  const ports = await runtime.start();
  t.after(async () => {
    const stopping = runtime.stop();
    clock.advance(5_000);
    await stopping;
  });
  assert.ok(root, 'the dedicated composition mounts its login port on the root');
  return { publicPort: ports.publicPort, root, admissions: () => runtime.host.admissions() };
}

const meshRuntime = (receipts: string[] = []) => createClusterMeshRuntime({
  generationId,
  config: { capacity: { poolSize: 1 } },
  context: {
    verify: async (input) => ({
      invocationId: input.invocationId,
      correlationId: input.correlationId,
      generationId,
      principal: { principalId: 'owner-sub', kind: 'human' as const, verifierId: 'auth-hono' },
      workspace: { bindingId: 'binding-1', workspaceId: 'workspace-1', revision: '1' },
      scopes: ['remote.control'],
      policyRevision: 'policy-1',
      issuedAt: '2026-01-01T00:00:00.000Z',
    }),
  },
  registration: { authorize: async () => { throw new Error('not exercised'); } },
  receipts: { append: async receipt => { receipts.push(receipt.generationId); } },
});

async function listenRoot(t: { after: (fn: () => unknown) => void }, root: Hono): Promise<number> {
  const server = createServer((req, res) => { void createRemoteNodeHandler(root, { origin })(req, res); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return (server.address() as { port: number }).port;
}

async function listenMesh(t: { after: (fn: () => unknown) => void }, root: Hono, claims: readonly string[]): Promise<number> {
  const app = createClusterMeshPlugin({
    runtime: meshRuntime(),
    namespaces: [feature.createRemoteFeatureModule({
      enabled: true, generationId, claims, createHandler: () => createRemoteNodeHandler(root, { origin }),
    })],
    mounts: { '/apps': '/' },
  });
  const server = createServer(getRequestListener(app.fetch));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return (server.address() as { port: number }).port;
}

// Per-connection and body-framing headers belong to each transport; every other
// header (security policy, caching, content type) must be identical.
const transportHeaders = new Set(['connection', 'content-length', 'date', 'keep-alive', 'transfer-encoding']);

interface Probe {
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly status: number;
}

async function observe(port: number, probe: Probe) {
  const answer = await fetch(`http://127.0.0.1:${port}${probe.path}`, {
    method: probe.method, headers: probe.headers, body: probe.body, redirect: 'manual',
  });
  return {
    status: answer.status,
    headers: [...answer.headers].filter(([name]) => !transportHeaders.has(name)).sort(),
    body: await answer.text(),
  };
}

const owner = { origin, cookie: ownerCookie };
const probes: readonly Probe[] = [
  // The UI the dedicated origin serves at its exact root, and its assets.
  { method: 'GET', path: '/', status: 302 },
  { method: 'GET', path: '/', headers: { cookie: '__Host-remote_session=invalid' }, status: 302 },
  { method: 'GET', path: '/', headers: owner, status: 200 },
  { method: 'GET', path: '/', headers: { accept: 'text/html,application/xhtml+xml' }, status: 302 },
  { method: 'GET', path: '/', headers: { accept: 'text/html;q=0,application/json' }, status: 401 },
  { method: 'GET', path: '/', headers: { accept: 'application/json' }, status: 401 },
  { method: 'GET', path: '/', headers: { accept: 'text/html;q=0, */*;q=0.8' }, status: 401 },
  { method: 'GET', path: '/assets/shell.html', status: 302 },
  { method: 'GET', path: '/assets/shell.html', headers: owner, status: 200 },
  { method: 'GET', path: '/assets/shell.html', headers: { accept: 'application/json' }, status: 401 },
  { method: 'GET', path: '/?previousConnectionId=c-1', status: 302 },
  { method: 'HEAD', path: '/', status: 302 },
  { method: 'POST', path: '/', body: 'x', status: 404 },
  { method: 'GET', path: '/assets/app.js', status: 200 },
  { method: 'GET', path: '/assets/base.css', status: 200 },
  { method: 'GET', path: '/assets/missing.js', status: 404 },
  // Login and step-up ceremony pages.
  { method: 'GET', path: '/auth/step-up/blank', status: 200 },
  { method: 'GET', path: '/auth/step-up/done', status: 200 },
  { method: 'GET', path: '/auth/step-up/launch', status: 404 },
  { method: 'POST', path: '/auth/step-up', headers: owner, body: '{}', status: 404 },
  { method: 'POST', path: '/auth/step-up/start', body: '{}', status: 400 },
  { method: 'POST', path: '/auth/step-up/start', headers: owner, body: '{"startTicket":"unknown"}', status: 400 },
  { method: 'POST', path: '/auth/logout', headers: { origin: 'https://evil.sent-tech.ca' }, status: 403 },
  { method: 'POST', path: '/auth/logout', headers: owner, status: 200 },
  // Control routes: foreign origin, no session, owner without a challenge.
  ...['/api/v1/reactivate', '/api/v1/quarantine/recover'].flatMap((path): Probe[] => [
    { method: 'POST', path, headers: { origin: 'https://evil.sent-tech.ca' }, status: 403 },
    { method: 'POST', path, headers: { origin }, status: 401 },
    { method: 'POST', path, headers: owner, body: '{', status: 400 },
    { method: 'POST', path, headers: owner, body: '{"recoveryChallengeId":"unknown"}', status: 409 },
  ]),
  { method: 'GET', path: '/api/v1/unknown', status: 404 },
  { method: 'GET', path: '/api/v1/kill', status: 404 },
  { method: 'POST', path: '/api/v1/kill', headers: { origin: 'https://evil.sent-tech.ca' }, status: 403 },
  { method: 'POST', path: '/api/v1/kill', headers: { origin }, status: 401 },
  { method: 'POST', path: '/api/v1/kill', headers: owner, body: '{"revokeKey":false,"orderId":"c29tZXJhbmRvbW9yZGVyaQ"}', status: 200 },
];

test('the shipped entrypoint answers the UI and control routes exactly as its own root does', async (t) => {
  const shipped = await dedicatedRuntime(t);
  const direct = await dedicatedRuntime(t);
  const directPort = await listenRoot(t, direct.root);
  for (const probe of probes) {
    const label = `${probe.method} ${probe.path} ${JSON.stringify(probe.headers ?? {})}`;
    const expected = await observe(directPort, probe);
    assert.equal(expected.status, probe.status, `${label}: the root answers as documented`);
    const headers = new Map(expected.headers);
    if (probe.status === 200 && probe.path === '/') {
      assert.equal(headers.get('content-security-policy'), buildContentSecurityPolicy(origin));
      assert.match(expected.body, /<body>remote<\/body>/u);
    }
    if (probe.status === 302) {
      assert.equal(headers.get('location'), '/auth/login');
      assert.equal(headers.get('cache-control'), 'no-store');
      assert.equal(expected.body, '');
    }
    if (probe.status === 401) assert.equal(headers.has('location'), false);
    assert.deepEqual(await observe(shipped.publicPort, probe), expected, label);
  }
});

test('the shipped entrypoint is the mesh composition: claims, path refusal and admission apply', async (t) => {
  const { publicPort, admissions } = await dedicatedRuntime(t);
  const before = admissions();
  assert.equal((await observe(publicPort, { method: 'GET', path: '/', headers: owner, status: 200 })).status, 200);
  assert.deepEqual(admissions(), { accepted: before.accepted + 1, refused: before.refused });
  // An encoded separator is refused by the namespace router before any admission.
  const refused = await observe(publicPort, { method: 'GET', path: '/assets/%2fapp.js', status: 400 });
  assert.deepEqual([refused.status, refused.body], [400, '{"error":"invalid_path"}']);
  // A path outside the dedicated-origin claims never reaches Remote.
  for (const path of ['/index.html', '/apps', '/healthz/control', '/enrolment/v1/start']) {
    assert.equal((await observe(publicPort, { method: 'GET', path, status: 404 })).status, 404, path);
  }
  assert.deepEqual(admissions(), { accepted: before.accepted + 1, refused: before.refused });
});

test('browser upgrades without a valid owner session refuse before switching protocols', async (t) => {
  const { publicPort } = await dedicatedRuntime(t);
  for (const cookie of ['', '__Host-remote_session=invalid']) {
    const peer = new WebSocket(`ws://127.0.0.1:${publicPort}/ws/v1`, { headers: { origin, cookie } });
    t.after(() => peer.terminate());
    const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      peer.once('unexpected-response', (_, res) => { res.resume(); resolve(res); });
      peer.once('error', reject);
      peer.once('open', () => reject(new Error('unexpected upgrade')));
    });
    assert.equal(response.statusCode, 401);
    assert.equal(response.headers.location, undefined);
  }
});

test('the exact root claim answers the root only', async (t) => {
  const seen: string[] = [];
  const root = new Hono().all('*', (c) => { seen.push(new URL(c.req.url).pathname); return c.text('remote'); });
  const port = await listenMesh(t, root, ['/']);
  for (const path of ['/', '/?probe=kept']) {
    assert.equal((await fetch(`http://127.0.0.1:${port}${path}`)).status, 200, path);
  }
  for (const path of ['/index.html', '/assets/app.js', '/pages/one', '/apps', '/apps/', '/api/v1/kill']) {
    assert.equal((await fetch(`http://127.0.0.1:${port}${path}`)).status, 404, `${path} is not claimed by the root`);
  }
  assert.deepEqual(seen, ['/', '/']);
});

test('a HEAD probe of the root leaves the connection usable, as its own root does', async (t) => {
  const shipped = await dedicatedRuntime(t);
  const direct = await dedicatedRuntime(t);
  for (const [name, port] of [['direct', await listenRoot(t, direct.root)], ['shipped', shipped.publicPort]] as const) {
    const socket = connect(port, '127.0.0.1');
    t.after(() => socket.destroy());
    let received = '';
    socket.setEncoding('utf8').on('data', (chunk) => { received += chunk; }).on('error', () => undefined);
    const closed = new Promise((resolve) => socket.once('close', resolve));
    const headAnswered = new Promise((resolve) => socket.once('data', resolve));
    socket.write('HEAD / HTTP/1.1\r\nHost: remote\r\n\r\n');
    await Promise.race([headAnswered, closed]);
    // A torn connection closes here, before the second request is written.
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 50))]);
    if (!socket.destroyed) socket.write('GET / HTTP/1.1\r\nHost: remote\r\nConnection: close\r\n\r\n');
    await closed;
    assert.equal(received.match(/^HTTP\/1\.1 302 /gmu)?.length, 2, `${name}: ${received}`);
  }
});
