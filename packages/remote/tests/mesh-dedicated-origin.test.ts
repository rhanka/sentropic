import { createRemoteBinding, dedicatedAuthority } from '../src/server/mesh-host.ts';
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
import { stopStandalone, buildContentSecurityPolicy, createMondayRemoteRuntime, createRemoteModule, createRemoteService, parseRemoteOptions, type MondayRuntimeDeps } from '../src/main.ts';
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


const liveCredential = (path: string) => path.endsWith('_KEY') ? Buffer.alloc(32, 7).toString('base64')
  : path.endsWith('_SECRET') ? 'test-secret' : 'postgres://test@127.0.0.1:1/test';

test('only qualification standalone accepts test dependencies', t => {
  const { config, deps } = fixture(t);
  for (const profile of ['production', 'enterprise'] as const) {
    const options = { ...config, base: { ...config.base, profile } };
    assert.throws(() => createMondayRemoteRuntime(options, deps), /qualification/);
    assert.throws(() => createMondayRemoteRuntime(options, { useLiveAuth: true, clock: deps.clock }), /qualification/);
  }
  const runtime = meshRuntime();
  assert.throws(() => createRemoteService(config, { ...deps, runtime }), /unsupported/i);
  assert.throws(() => createRemoteModule(config, { runtime: undefined! }), /requires/);
});

test('late credential and profile checks precede pools, failed mounting rolls back all resources', async t => {
  const { config } = fixture(t);
  const pools = t.mock.method(pg.Pool.prototype, 'on');
  const ended = t.mock.method(pg.Pool.prototype, 'end');
  const sockets = t.mock.method(WebSocketServer.prototype, 'close');
  assert.throws(() => createRemoteService(config, {
    runtime: meshRuntime(), readCredential: path => path.endsWith('NONCE_KEY') ? 'invalid' : liveCredential(path),
  }), /REMOTE_REFRESH_NONCE_KEY_REF/);
  const clientProfilePath = join(config.uiDistDir, 'bad.json');
  writeFileSync(clientProfilePath, 'sensitive invalid profile');
  assert.throws(() => createRemoteService({ ...config, clientProfilePath }, { runtime: meshRuntime(), readCredential: liveCredential }),
    /^Error: Invalid Remote profile input$/);
  assert.equal(pools.mock.callCount(), 0);
  const failure = { ...config, get uiDistDir(): string { throw Error('mount failed'); } };
  assert.throws(() => createRemoteService(failure, { runtime: meshRuntime(), readCredential: liveCredential }), /mount failed/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ended.mock.callCount(), 8);
  assert.equal(sockets.mock.callCount(), 2);
});

test('host binds scoped authority first and drains both upgrade routes and HTTP before admission', async t => {
  const { config } = fixture(t);
  const receipts: string[] = [];
  const runtime = meshRuntime(receipts);
  const queries = t.mock.method(pg.Pool.prototype, 'query', async () => { throw Error('offline'); });
  const service = createRemoteModule({ ...config, v1ExpiresAtMs: Date.now() + 60_000 },
    { runtime, readCredential: liveCredential, log() {} });
  t.after(() => service.close());
  assert.equal(service.state(), 'unavailable');
  const scoped = { context: service.authority.context, receipts: runtime.receiptPort, generationId };
  const namespaces = [{ ...service.module, createRouter: () => service.module.createRouter(scoped),
    createUpgrade: () => service.module.createUpgrade!(scoped) }];
  const mounts = { '/apps': '/' };
  const view = createClusterMeshPlugin({ runtime, namespaces, mounts });
  const bridge = createClusterMeshUpgradeBridge({ namespaces, mounts, ...scoped });
  const server = createServer(getRequestListener(view.fetch, { overrideGlobalObjects: false }));
  server.on('upgrade', bridge.handle);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as { port: number }).port;
  assert.equal((await observe(port, probes[0])).status, 503);
  assert.deepEqual(receipts, []);
  const abandoned = createRemoteModule(config, { runtime, readCredential: liveCredential });
  await abandoned.close();
  abandoned.activate();
  assert.equal(queries.mock.callCount(), 0);
  service.activate();
  const started = queries.mock.callCount();
  service.activate();
  assert.equal(queries.mock.callCount(), started);
  assert.equal(service.state(), 'locked');
  await observe(port, probes[0]);
  assert.deepEqual(receipts, [generationId]);
  assert.ok(queries.mock.callCount() > 0);
  const trunk = new WebSocket('ws://127.0.0.1:' + port + '/trunk/v1');
  let handshakes = 0;
  trunk.on('upgrade', () => { handshakes++; });
  await new Promise<void>((resolve, reject) => {
    trunk.once('error', reject);
    trunk.once('open', resolve);
  });
  trunk.terminate();
  assert.equal(handshakes, 1);
  assert.equal(service.stop(), undefined);
  assert.equal(service.state(), 'unavailable');
  assert.equal((await observe(port, probes[0])).status, 503);
  for (const route of ['/ws/v1', '/trunk/v1']) {
    const peer = new WebSocket('ws://127.0.0.1:' + port + route);
    await new Promise<void>((resolve, reject) => {
      peer.once('error', reject);
      peer.once('unexpected-response', (_, response) => {
        response.resume();
        assert.equal(response.statusCode, 503);
        resolve();
      });
    });
  }
  assert.deepEqual(receipts, [generationId, generationId]);
  assert.equal(service.close(), service.close());
  await service.close();
  assert.ok(server.listening);
});

test('credential failures cannot disclose reader diagnostics', t => {
  const { config } = fixture(t);
  assert.throws(() => createRemoteModule(config, {
    runtime: meshRuntime(),
    readCredential() { throw new Error('sensitive-test-value'); },
  }), /^Error: Remote credential unavailable: \/run\/remote\/credentials\/REMOTE_AUDIT_DB_URL$/u);
});

test('import is inert and the standalone entry reports configuration failure without values', () => {
  const env = { NODE_OPTIONS: process.env.NODE_OPTIONS, REMOTE_OWNER_USER_ID: 'sensitive value' };
  const imported = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { Server } from 'node:net';
    Server.prototype.listen = () => assert.fail('unexpected listener');
    const fs = (await import('node:fs')).default;
    const read = fs.readFileSync;
    fs.readFileSync = (path, ...args) => {
      assert.doesNotMatch(String(path), /step-up-schema[.]sql/);
      return read(path, ...args);
    };
    (await import('node:module')).syncBuiltinESMExports();
    const signals = () => ['SIGINT', 'SIGTERM'].map(name => process.listenerCount(name));
    const before = signals();
    await import('./src/main.ts');
    assert.deepEqual(signals(), before);
  `], { env, encoding: 'utf8' });
  assert.equal(imported.status, 0, imported.stderr);
  const cli = spawnSync(process.execPath, ['src/main.ts'], { env, encoding: 'utf8' });
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /Invalid Remote Monday configuration: REMOTE_OWNER_USER_ID/u);
  assert.doesNotMatch(cli.stderr, /sensitive value/u);
});


test('failed standalone public bind releases health without claiming a generation', async t => {
  const { config, deps } = fixture(t);
  const occupied = createServer();
  await new Promise<void>(resolve => occupied.listen(0, '127.0.0.1', resolve));
  t.after(() => occupied.close());
  const port = (occupied.address() as { port: number }).port;
  const claims = t.mock.method(deps.brokerGeneration!, 'claim');
  const runtime = createMondayRemoteRuntime({ ...config, publicPort: port }, deps);
  const health = t.mock.method(runtime.host, 'listenHealth');
  await assert.rejects(runtime.start(), { code: 'EADDRINUSE' });
  assert.equal(claims.mock.callCount(), 0);
  const released = await health.mock.calls[0].result;
  const check = createServer();
  t.after(() => check.close());
  await new Promise<void>((resolve, reject) => {
    check.once('error', reject);
    check.listen(released, '127.0.0.1', resolve);
  });
});

test('a slow login sees cancellation and cannot pin the generation or block a sibling', { timeout: 4000 }, async t => {
  const { config, deps } = fixture(t);
  const other = await dedicatedRuntime(t);
  const entered = Promise.withResolvers<AbortSignal>();
  const held = Promise.withResolvers<null>();
  const runtime = createMondayRemoteRuntime(config, {
    ...deps, siteLoginBackend: { ...deps.siteLoginBackend!,
      authorizeRequest(request) { entered.resolve(request.signal); return held.promise; },
    },
  });
  t.after(async () => { held.resolve(null); await runtime.stop(); });
  const { publicPort } = await runtime.start();
  const request = observe(publicPort, probes[2]);
  const signal = await entered.promise;
  const closing = runtime.stop();
  assert.ok(signal.aborted);
  assert.equal((await request).status, 503);
  for (const path of ['/api/v1/kill', '/auth/logout']) {
    const probe = probes.find(p => p.path === path && p.status === 200)!;
    assert.equal((await observe(other.publicPort, probe)).status, 200);
  }
  await closing;
  assert.equal(runtime.controlState.snapshot().killed, false);
});

for (const path of ['/api/v1/kill', '/auth/logout']) {
  test('drain finishes an admitted POST ' + path + ' before the clean marker', { timeout: 4000 }, async t => {
    const { config, deps } = fixture(t);
    const entered = Promise.withResolvers<AbortSignal>();
    const release = Promise.withResolvers<void>();
    const marker = t.mock.method(deps.brokerGeneration!, 'markCleanStop');
    const runtime = createMondayRemoteRuntime(config, {
      ...deps, siteLoginBackend: { ...deps.siteLoginBackend!,
        async authorizeRequest(request) {
          entered.resolve(request.signal);
          await release.promise;
          return deps.siteLoginBackend!.authorizeRequest!(request);
        },
      },
    });
    t.after(async () => { release.resolve(); await runtime.stop(); });
    const { publicPort } = await runtime.start();
    const response = observe(publicPort, probes.find(p => p.path === path && p.status === 200)!);
    const signal = await entered.promise;
    const closing = runtime.stop();
    assert.equal(signal.aborted, false);
    assert.equal(marker.mock.callCount(), 0);
    release.resolve();
    assert.equal((await response).status, 200);
    await closing;
    assert.equal(marker.mock.callCount(), 1);
    assert.equal(runtime.controlState.snapshot().killed, path.endsWith('kill'));
  });
}

test('state follows serving readiness while an owner stop locks only control', async t => {
  const { config, deps, clock } = fixture(t);
  const runtime = createMondayRemoteRuntime(config, deps);
  t.after(() => runtime.stop());
  assert.equal(runtime.state(), 'unavailable');
  const { publicPort, healthPort } = await runtime.start();
  const status = async (path: string) => (await fetch('http://127.0.0.1:' + healthPort + path)).status;
  assert.equal(await status('/readyz'), 200);
  assert.equal(runtime.state(), 'serving');
  const probe = probes.find(p => p.path === '/api/v1/kill' && p.status === 200)!;
  assert.equal((await observe(publicPort, probe)).status, 200);
  assert.equal(await status('/readyz'), 200);
  assert.equal(await status('/readyz/control'), 503);
  assert.equal(runtime.state(), 'locked');
  const state = runtime.controlState;
  assert.ok((await state.permit('reactivate', state.snapshot().stateGeneration, 'key')).ok);
  assert.equal(runtime.state(), 'serving');
  clock.advance(config.v1ExpiresAtMs - clock.now());
  assert.equal(await status('/readyz'), 503);
  assert.equal(runtime.state(), 'unavailable');
});

test('a blocked flush cannot hold the generation past the shutdown budget', async t => {
  const { config, deps } = fixture(t);
  const release = t.mock.method(deps.brokerGeneration!, 'close');
  const marker = t.mock.method(deps.brokerGeneration!, 'markCleanStop');
  const blocked = Promise.withResolvers<void>();
  t.mock.method(deps.controlStateStore!, 'flushPending', () => {
    blocked.resolve();
    return new Promise(() => {});
  });
  const runtime = createMondayRemoteRuntime(config, deps);
  await runtime.start();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const closing = runtime.stop();
  await blocked.promise;
  t.mock.timers.tick(14_000);
  await assert.rejects(closing, /timed out/);
  assert.equal(release.mock.callCount(), 1);
  assert.equal(marker.mock.callCount(), 0);
});

test('standalone waits for a running private probe before releasing the generation', async t => {
  const { config, deps } = fixture(t);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<boolean>();
  const order: string[] = [];
  t.mock.method(deps.controlStateStore!, 'isReady', async () => {
    entered.resolve();
    const result = await release.promise;
    order.push('probe');
    return result;
  });
  t.mock.method(deps.brokerGeneration!, 'stop', () => { order.push('stop'); });
  t.mock.method(deps.brokerGeneration!, 'markCleanStop', async () => { order.push('marker'); return true; });
  const runtime = createMondayRemoteRuntime(config, deps);
  t.after(async () => { release.resolve(false); await runtime.stop(); });
  const { healthPort } = await runtime.start();
  const request = fetch('http://127.0.0.1:' + healthPort + '/healthz/control').catch(() => undefined);
  await entered.promise;
  const closing = runtime.stop();
  await request;
  assert.deepEqual(order, []);
  release.resolve(false);
  await closing;
  assert.deepEqual(order, ['probe', 'stop', 'marker']);
});

test('standalone exit status reflects close failure and supersession', async () => {
  const clean = { stop: async () => {} };
  assert.equal(await stopStandalone(clean, () => false), 0);
  assert.equal(await stopStandalone(clean, () => true), 1);
  assert.equal(await stopStandalone({ stop: async () => { throw Error('close failed'); } }, () => false), 1);
});

for (const stall of [false, true]) {
  test('timeout audit precedes sink close, stalled=' + stall, async t => {
    const { config, deps } = fixture(t);
    const flushing = Promise.withResolvers<void>();
    const writing = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const events: string[] = [];
    if (stall) t.mock.method(deps.brokerGeneration!, 'close', () => new Promise(() => {}));
    t.mock.method(deps.controlStateStore!, 'flushPending', () => {
      flushing.resolve();
      return new Promise(() => {});
    });
    t.mock.method(deps.auditSink!, 'append', async (receipt: BrokerReceipt) => {
      if (receipt.reason !== 'drain-timeout') return;
      events.push('writing');
      writing.resolve();
      await release.promise;
      events.push('written');
    });
    assert.ok(deps.auditSink instanceof AuditPgSink);
    t.mock.method(deps.auditSink, 'close', async () => { events.push('closed'); });
    const runtime = createMondayRemoteRuntime(config, deps);
    await runtime.start();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const stopped = assert.rejects(runtime.stop(), /timed out/);
    await flushing.promise;
    t.mock.timers.tick(14_000);
    await writing.promise;
    assert.deepEqual(events, ['writing']);
    if (stall) t.mock.timers.tick(400);
    else release.resolve();
    if (stall) {
      await new Promise(resolve => setImmediate(resolve));
      t.mock.timers.tick(400);
    }
    await stopped;
    assert.deepEqual(events, stall ? ['writing', 'closed'] : ['writing', 'written', 'closed']);
  });
}

for (const path of ['/api/v1/kill', '/auth/logout']) {
  test('stop between admission and handler protects ' + path, async t => {
    const { config, deps } = fixture(t);
    const broker = createMondayRemoteRuntime(config, deps);
    t.after(() => broker.stop());
    const runtime = meshRuntime();
    const entered = Promise.withResolvers<AbortSignal>();
    const finish = Promise.withResolvers<void>();
    const options = { origin, meshId: 'remote-preprod', tenantId: 'sentropic' };
    let started = false;
    const binding = createRemoteBinding({
      ...options, audit: broker.audit, cookieName: 'session', health: async () => undefined,
      trunk: { dial: () => undefined },
      app: { async fetch(request) {
        started = true;
        entered.resolve(request.signal);
        await finish.promise;
        return new Response(null);
      } },
    }, runtime);
    t.after(async () => { finish.resolve(); await binding.close(); });
    const receipt = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const router = binding.module.createRouter({
      context: dedicatedAuthority(options).ports.context,
      receipts: { append: () => { held.resolve(); return receipt.promise; } },
    });
    const server = createServer(getRequestListener(router.fetch, { overrideGlobalObjects: false }));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const response = observe((server.address() as { port: number }).port, { method: 'POST', path, status: 200 });
    await held.promise;
    t.mock.timers.enable({ apis: ['setTimeout'] });
    receipt.resolve();
    // Resume admitInvocation, abandonOnAbort and admit, leaving dispatch queued.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(started, false);
    binding.stopAccepting();
    const waiting = binding.finishControls();
    const signal = await entered.promise;
    assert.ok(waiting);
    t.mock.timers.tick(1_999);
    assert.equal(signal.aborted, false);
    if (path.endsWith('kill')) finish.resolve();
    else t.mock.timers.tick(1);
    await waiting;
    assert.equal((await response).status, path.endsWith('kill') ? 200 : 503);
    if (path.endsWith('logout')) assert.equal(signal.aborted, true);
  });
}

for (const rollback of [true, false]) {
  test('release pre-activation timebox, rollback=' + rollback, async t => {
    const { config, deps, clock } = fixture(t);
    const cancel = t.mock.fn();
    t.mock.method(clock, 'schedule', () => cancel);
    if (rollback) {
      const failure = { ...config, get uiDistDir(): string { throw Error('mount failed'); } };
      assert.throws(() => createMondayRemoteRuntime(failure, deps), /mount failed/);
    } else await createMondayRemoteRuntime(config, deps).stop();
    assert.equal(cancel.mock.callCount(), 1);
  });
}

test('private readiness is unavailable before activation', async t => {
  const { config, deps } = fixture(t);
  const runtime = createMondayRemoteRuntime(config, deps);
  t.after(() => runtime.stop());
  const port = await runtime.host.listenHealth(0);
  assert.equal(runtime.state(), 'unavailable');
  assert.equal((await fetch('http://127.0.0.1:' + port + '/readyz')).status, 503);
});

test('sync state and probes safely refuse async qualification readiness', async t => {
  const { config, deps } = fixture(t);
  let reject = false;
  const runtime = createMondayRemoteRuntime(config, {
    ...deps, stepUpProofSource: { ...deps.stepUpProofSource!, isAvailable: async () => { if (reject) throw Error('offline'); return true; } },
  });
  t.after(() => runtime.stop());
  const { healthPort } = await runtime.start();
  assert.equal(runtime.state(), 'unavailable');
  assert.equal((await fetch('http://127.0.0.1:' + healthPort + '/readyz')).status, 503);
  reject = true;
  assert.equal(runtime.state(), 'unavailable');
  await new Promise(resolve => setImmediate(resolve));
});

test('standalone refuses module-only and unknown dependencies outside qualification', t => {
  const { config } = fixture(t);
  const options = { ...config, base: { ...config.base, profile: 'production' as const } };
  for (const extra of [{ runtime: meshRuntime() }, { unknown: true }]) {
    assert.throws(() => createMondayRemoteRuntime(options, { ...extra, useLiveAuth: true }), /qualification/);
  }
});
