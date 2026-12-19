import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { test } from 'node:test';
import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import { composeRemoteRoot, createClusterMeshPlugin, createClusterMeshRuntime } from '@sentropic/cluster-mesh';
import { WebSocket } from 'ws';
import { BrokerAudit } from '../src/audit/broker.ts';
import { remoteMounts } from '../src/ports/remote.ts';
import { createRemoteFeatureModule } from '../src/server/feature.ts';
import { createRemoteNodeHandler } from '../src/server/mesh.ts';
import { createRemoteMeshUpgrade } from '../src/server/mesh-upgrade.ts';
import type { BrowserSocket } from '../src/server/mesh-upgrade.ts';

const origin = 'https://preprod.remote.sent-tech.ca';
const cookieName = '__Host-remote_session';
const refused = (what: string) => async (): Promise<never> => { throw new Error(`${what} refused`); };

// The shared account authority derives its verified context from the
// invocation it was handed (N3): identity echoed, principal fixed.
const verifiedFrom = (input: { invocationId: string; correlationId: string; generationId: string }) => ({
  invocationId: input.invocationId,
  correlationId: input.correlationId,
  generationId: input.generationId,
  principal: { principalId: 'owner-sub', kind: 'human' as const, verifierId: 'auth-hono' },
  workspace: { bindingId: 'binding-1', workspaceId: 'workspace-1', revision: '1' },
  scopes: ['remote.control'],
  policyRevision: 'policy-1',
  issuedAt: '2026-01-01T00:00:00.000Z',
});

const runtime = () => createClusterMeshRuntime({
  generationId: 'remote-mesh-feature',
  config: { capacity: { poolSize: 1 } },
  // The feature admits through the shared authority; these tests exercise
  // mounting, not admission, so the context admits and records nothing.
  context: { verify: async (input) => verifiedFrom(input) },
  registration: { authorize: refused('cluster registration') },
  receipts: { append: async () => undefined },
});

const audit = () => new BrokerAudit({
  log: () => undefined,
  metric: () => undefined,
  audit: { isReady: () => true, append: async () => undefined },
});

const upgradeContext = { context: { verify: refused('x') }, receipts: { append: refused('y') } };

async function listen(
  t: { after: (fn: () => void) => void },
  app: { fetch(request: Request): Response | Promise<Response> },
): Promise<{ server: Server; port: number }> {
  const server = createServer(getRequestListener(app.fetch));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { server, port: (server.address() as { port: number }).port };
}

// The mesh host owns the HTTP server and its `upgrade` event. It parses the
// request and hands the upgrade to the namespace surface with the same
// arguments `createClusterMeshUpgradeBridge` passes.
function attachMeshUpgrades(
  server: Server,
  upgrade: ReturnType<typeof createRemoteMeshUpgrade>,
): void {
  server.on('upgrade', (incoming: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = incoming.url ?? '/';
    const path = url.split('?', 1)[0];
    const route = upgrade.upgrade.paths.find((declared) => declared === path) ?? path;
    upgrade.upgrade.handle(
      { url, method: incoming.method ?? 'GET', path, route, headers: incoming.headers },
      { request: incoming, socket, head },
    );
  });
}

function client(port: number, path: string, headers: Record<string, string>): WebSocket {
  return new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
}

function opened(socket: WebSocket): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', (error) => reject(error));
    socket.once('unexpected-response', (_request, response) => reject(new Error(`status ${response.statusCode}`)));
  });
}

function firstMessage(socket: WebSocket): Promise<{ text: string; binary: boolean }> {
  return new Promise<{ text: string; binary: boolean }>((resolve) => {
    socket.once('message', (data, isBinary) => resolve({ text: Buffer.from(data as Buffer).toString('utf8'), binary: isBinary }));
  });
}

async function until(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('registered remote feature mounts its HTTP routes through the cluster-mesh plugin', async (t) => {
  const calls = { created: 0 };
  const root = new Hono()
    .get('/auth/callback', (c) => c.json({ route: 'auth-callback' }))
    .get('/status', (c) => c.json({ route: 'remote-ui' }));
  const module = createRemoteFeatureModule({
    enabled: true,
    generationId: 'remote-mesh-feature',
    createHandler: () => { calls.created += 1; return createRemoteNodeHandler(root); },
  });
  assert.equal(module.namespace, '/apps');
  assert.equal(module.enabled, true);
  assert.equal(calls.created, 0, 'preparation must not build the remote handler');
  const app = createClusterMeshPlugin({ runtime: runtime(), namespaces: [module], mounts: { '/apps': '/' } });
  assert.equal(calls.created, 1);
  const { port } = await listen(t, app);
  const answer = await fetch(`http://127.0.0.1:${port}/auth/callback`);
  assert.equal(answer.status, 200);
  assert.deepEqual(await answer.json(), { route: 'auth-callback' });
  // The mount map maps /apps to /, so the namespace prefix is never public.
  assert.equal((await fetch(`http://127.0.0.1:${port}/apps/auth/callback`)).status, 404);
});

test('disabled remote feature mounts nothing and exposes no upgrade surface', async (t) => {
  const calls = { created: 0 };
  const module = createRemoteFeatureModule({
    enabled: false,
    createHandler: () => { calls.created += 1; return createRemoteNodeHandler(new Hono()); },
  });
  assert.equal(module.namespace, '/apps');
  assert.equal(module.enabled, false);
  assert.equal(module.createUpgrade, undefined);
  assert.throws(() => module.createRouter(upgradeContext as never), /disabled/);
  const app = createClusterMeshPlugin({ runtime: runtime(), namespaces: [module], mounts: { '/apps': '/' } });
  const { port } = await listen(t, app);
  assert.equal((await fetch(`http://127.0.0.1:${port}/auth/callback`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${port}/ws/v1`)).status, 404);
  assert.equal(calls.created, 0);
});

test('the browser websocket connects, receives and sends through the mesh surface', async (t) => {
  const app = createClusterMeshPlugin({
    runtime: runtime(),
    namespaces: [createRemoteFeatureModule({ enabled: true, generationId: 'remote-mesh-feature', createHandler: () => createRemoteNodeHandler(new Hono()) })],
    mounts: { '/apps': '/' },
  });
  const seen: { records: unknown[]; previousId?: string; socket?: BrowserSocket } = { records: [] };
  const upgrade = createRemoteMeshUpgrade({ origin, cookieName, audit: audit(), trunk: { dial: () => undefined } });
  assert.deepEqual(upgrade.upgrade.paths, [remoteMounts.trunk.replace('/trunk/v1', '/ws/v1'), remoteMounts.trunk]);
  upgrade.browserPort.install('/ws/v1', async (_request, socket, previousConnectionId) => {
    seen.previousId = previousConnectionId;
    seen.socket = socket;
    return { connectionId: 'connection-1', receive: (record) => { seen.records.push(record); }, disconnect: () => undefined };
  });
  const { server, port } = await listen(t, app);
  attachMeshUpgrades(server, upgrade);
  t.after(() => { void upgrade.close(); });
  const peer = client(port, '/ws/v1?previousConnectionId=connection-0', { origin, cookie: `${cookieName}=valid-token` });
  t.after(() => peer.terminate());
  const welcome = firstMessage(peer);
  await opened(peer);
  await until(() => seen.socket !== undefined, 'browser admission');
  assert.equal(seen.previousId, 'connection-0');
  assert.equal(seen.socket?.write({ v: 1, s: 1, t: 'welcome' } as never), true);
  assert.deepEqual(JSON.parse((await welcome).text), { v: 1, s: 1, t: 'welcome' });
  peer.send(JSON.stringify({ v: 1, s: 1, ch: 0, t: 'hello' }));
  await until(() => seen.records.length > 0, 'inbound browser record');
  assert.deepEqual(seen.records[0], { v: 1, s: 1, ch: 0, t: 'hello' });
});

test('the trunk websocket dials through the mesh surface and carries binary frames', async (t) => {
  const app = createClusterMeshPlugin({
    runtime: runtime(),
    namespaces: [createRemoteFeatureModule({ enabled: true, generationId: 'remote-mesh-feature', createHandler: () => createRemoteNodeHandler(new Hono()) })],
    mounts: { '/apps': '/' },
  });
  const seen: { dialed: number; wrote: boolean; received: number[] } = { dialed: 0, wrote: false, received: [] };
  const upgrade = createRemoteMeshUpgrade({
    origin,
    cookieName,
    audit: audit(),
    trunk: {
      dial(_request, transport) {
        seen.dialed += 1;
        seen.wrote = transport.write(new Uint8Array([1, 2, 3]));
        transport.onMessage((bytes) => { seen.received.push(...bytes); });
        return { attachment: undefined as never, socket: { write: () => true, flush: async () => undefined, close: () => undefined }, trunkId: 'trunk-feature' };
      },
    },
  });
  const { server, port } = await listen(t, app);
  attachMeshUpgrades(server, upgrade);
  t.after(() => { void upgrade.close(); });
  const peer = client(port, '/trunk/v1', {});
  t.after(() => peer.terminate());
  const frame = firstMessage(peer);
  await opened(peer);
  await until(() => seen.dialed === 1, 'trunk dial');
  assert.equal(seen.wrote, true);
  assert.deepEqual([...Buffer.from((await frame).text)][0], 1);
  peer.send(new Uint8Array([9, 8]));
  await until(() => seen.received.length === 2, 'inbound trunk bytes');
  assert.deepEqual(seen.received, [9, 8]);
});

test('an upgrade on a path the feature does not declare is refused with 404', async (t) => {
  const app = createClusterMeshPlugin({
    runtime: runtime(),
    namespaces: [createRemoteFeatureModule({ enabled: true, generationId: 'remote-mesh-feature', createHandler: () => createRemoteNodeHandler(new Hono()) })],
    mounts: { '/apps': '/' },
  });
  const installed: string[] = [];
  const upgrade = createRemoteMeshUpgrade({ origin, cookieName, audit: audit(), trunk: { dial: () => undefined } });
  upgrade.browserPort.install('/ws/v1', async () => { installed.push('browser'); return undefined; });
  const { server, port } = await listen(t, app);
  attachMeshUpgrades(server, upgrade);
  t.after(() => { void upgrade.close(); });
  const refusedPeer = client(port, '/nope', { origin, cookie: `${cookieName}=valid-token` });
  t.after(() => refusedPeer.terminate());
  await assert.rejects(opened(refusedPeer), /status 404/);
  const wrongOrigin = client(port, '/ws/v1', { origin: 'https://evil.sent-tech.ca', cookie: `${cookieName}=valid-token` });
  t.after(() => wrongOrigin.terminate());
  await assert.rejects(opened(wrongOrigin), /status 400/);
  assert.deepEqual(installed, []);
});

// M5: parity is asserted against the relocated production root itself
// (`composeRemoteRoot`: auth router, both upgrade decisions, the /apps
// enrolment router and the UI router), not against two instances of the new
// adapter over a hand-built router.
const authorityBinding = {
  serviceId: 'remote',
  tier: 'preprod',
  meshId: 'remote-preprod',
  publicOrigin: 'https://preprod.remote.sent-tech.ca',
  trunkEndpoint: 'wss://preprod.remote.sent-tech.ca/trunk/v1',
  storage: { engine: 'postgres', storeMeshId: 'remote-preprod', allowedTenants: ['tenant-a'], dedicatedAuditWriter: true },
  admissionReady: true,
  receiptPortReady: true,
} as const;

function productionRoot() {
  const authRouter = new Hono()
    .get('/login', (c) => c.text('auth-login'))
    .post('/step-up', async (c) => c.json({ stepped: await c.req.text() }));
  const uiRouter = new Hono().get('/remote-ui/status', (c) => c.json({ route: 'remote-ui' }));
  const enrolmentRouter = new Hono()
    .get('/enrolment/v1/start', (c) => c.json({ route: 'enrolment' }))
    .get('/enrolment/v1/stream', () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('streamed-body'));
        controller.close();
      },
    }), { headers: { 'content-type': 'text/plain' } }));
  const upgradeAdapter = {
    handleTrunkUpgrade: async () => ({ ok: true as const, path: '/trunk/v1' as const, meshId: 'remote-preprod', tenantId: 'tenant-a' }),
    handleBrowserUpgrade: async () => ({ ok: false as const, status: 503 as const, code: 'not_accepting' }),
  };
  return composeRemoteRoot({
    runtime: runtime(),
    binding: authorityBinding,
    enrolmentModule: { namespace: '/apps', enabled: true, createRouter: () => enrolmentRouter },
    authRouter,
    uiRouter,
    upgradeAdapter,
    mounts: { '/apps': '/' },
  });
}

test('the mesh-mounted feature answers what the relocated production root answers', async (t) => {
  const composed = productionRoot();
  const nativeHandler = createRemoteNodeHandler(composed.app);
  const native = createServer((req, res) => { void nativeHandler(req, res); });
  await new Promise<void>((resolve) => native.listen(0, '127.0.0.1', resolve));
  t.after(() => { native.closeAllConnections(); native.close(); });
  const nativePort = (native.address() as { port: number }).port;
  const app = createClusterMeshPlugin({
    runtime: runtime(),
    namespaces: [createRemoteFeatureModule({
      enabled: true,
      generationId: 'remote-mesh-feature',
      claims: ['/enrolment/v1', '/remote-ui'],
      createHandler: () => createRemoteNodeHandler(composed.app),
    })],
    mounts: { '/apps': '/' },
  });
  const { port } = await listen(t, app);
  const probes = [
    { method: 'GET', path: '/auth/login' },
    { method: 'POST', path: '/auth/step-up', body: 'payload' },
    { method: 'GET', path: '/enrolment/v1/start' },
    { method: 'GET', path: '/enrolment/v1/stream' },
    { method: 'GET', path: '/remote-ui/status' },
    { method: 'GET', path: '/ws/v1' },
    { method: 'GET', path: '/trunk/v1' },
    { method: 'GET', path: '/missing' },
  ] as const;
  for (const probe of probes) {
    const body = 'body' in probe ? probe.body : undefined;
    const viaMesh = await fetch(`http://127.0.0.1:${port}${probe.path}`, { method: probe.method, body });
    const viaNative = await fetch(`http://127.0.0.1:${nativePort}${probe.path}`, { method: probe.method, body });
    assert.equal(viaMesh.status, viaNative.status, `${probe.method} ${probe.path} status`);
    assert.equal(await viaMesh.text(), await viaNative.text(), `${probe.method} ${probe.path} body`);
    assert.equal(viaMesh.headers.get('cache-control'), viaNative.headers.get('cache-control'), `${probe.path} cache-control`);
    assert.equal(viaMesh.headers.get('content-type'), viaNative.headers.get('content-type'), `${probe.path} content-type`);
  }
});

test('a refused authority binding still refuses to compose the production root', () => {
  assert.throws(
    () => composeRemoteRoot({
      runtime: runtime(),
      binding: { ...authorityBinding, admissionReady: false },
      enrolmentModule: { namespace: '/apps', enabled: true, createRouter: () => new Hono() },
      authRouter: new Hono(),
      uiRouter: new Hono(),
      upgradeAdapter: { handleTrunkUpgrade: async () => ({ ok: false, status: 503, code: 'x' }), handleBrowserUpgrade: async () => ({ ok: false, status: 503, code: 'x' }) },
      mounts: { '/apps': '/' },
    }),
    /authority_not_ready/,
  );
});

// M5 (round 2): admission parity is proven against the REAL production root
// composition (`composeRemoteRoot`, with the registered feature as its
// enrolment module) on one side and the mutualized mesh plugin on the other
// — two different compositions sharing one runtime authority, not the same
// composed app measured twice. Refusal, receipt-unavailability and acceptance
// must agree, including whether the handler is reached.
test('admission parity between the production root and the mesh-mounted feature', async (t) => {
  const scenarios = [
    { name: 'authority refuses', mode: 'refuse' },
    { name: 'receipts unavailable', mode: 'receipt-fails' },
    { name: 'authority admits', mode: 'admit' },
  ] as const;
  for (const scenario of scenarios) {
    const hits = { count: 0 };
    const recorded: Record<string, unknown>[] = [];
    const unverifiedRefusals: Record<string, unknown>[] = [];
    const attempts = { count: 0 };
    const parityRuntime = createClusterMeshRuntime({
      generationId: 'remote-mesh-parity',
      config: { capacity: { poolSize: 1 } },
      context: {
        verify: async (input) => {
          if (scenario.mode === 'refuse') throw new Error('parity authority refused the invocation');
          return verifiedFrom(input);
        },
      },
      registration: { authorize: refused('cluster registration') },
      receipts: {
        append: async (receipt) => {
          attempts.count += 1;
          if (scenario.mode === 'receipt-fails') throw new Error('parity receipt port unavailable');
          recorded.push(receipt as Record<string, unknown>);
        },
      },
    });
    const feature = createRemoteFeatureModule({
      enabled: true,
      generationId: 'remote-mesh-parity',
      claims: ['/enrolment/v1'],
      unverifiedRefusals: { record: (refusal) => { unverifiedRefusals.push(refusal as unknown as Record<string, unknown>); } },
      createHandler: () => createRemoteNodeHandler(new Hono()
        .get('/enrolment/v1/start', (c) => { hits.count += 1; return c.json({ route: 'enrolment-start' }); })),
    });
    const composed = composeRemoteRoot({
      runtime: parityRuntime,
      binding: authorityBinding,
      enrolmentModule: feature,
      authRouter: new Hono(),
      uiRouter: new Hono(),
      upgradeAdapter: {
        handleTrunkUpgrade: async () => ({ ok: true as const, path: '/trunk/v1' as const, meshId: 'remote-preprod', tenantId: 'tenant-a' }),
        handleBrowserUpgrade: async () => ({ ok: false as const, status: 503 as const, code: 'not_accepting' }),
      },
      mounts: { '/apps': '/' },
    });
    // The production root is served through the Node listener, like a real
    // deployment: the feature dispatch reads the raw Node request there.
    const { port: productionPort } = await listen(t, composed.app);
    const meshApp = createClusterMeshPlugin({ runtime: parityRuntime, namespaces: [feature], mounts: { '/apps': '/' } });
    const { port: meshPort } = await listen(t, meshApp);

    const expected = scenario.mode === 'admit'
      ? { status: 200, body: { route: 'enrolment-start' }, reached: 1 }
      : scenario.mode === 'refuse'
        ? { status: 403, body: { error: 'authority_refused' }, reached: 0 }
        : { status: 503, body: { error: 'authority_unavailable' }, reached: 0 };
    for (const [side, port] of [['production root', productionPort], ['mesh plugin', meshPort]] as const) {
      const before = hits.count;
      const answer = await fetch(`http://127.0.0.1:${port}/enrolment/v1/start`);
      assert.equal(answer.status, expected.status, `${scenario.name} via ${side}: status`);
      assert.deepEqual(await answer.json(), expected.body, `${scenario.name} via ${side}: body`);
      assert.equal(hits.count - before, expected.reached, `${scenario.name} via ${side}: handler reached exactly as admitted`);
    }
    if (scenario.mode === 'refuse') {
      assert.equal(attempts.count, 0, 'authority refuses: zero verified receipts attempted');
      assert.equal(unverifiedRefusals.length, 2, 'authority refuses: both compositions recorded an unverified refusal');
    } else {
      assert.equal(attempts.count, 2, `${scenario.name}: both compositions attempted exactly one receipt`);
      if (scenario.mode === 'admit') {
        assert.equal(recorded.length, 2, `${scenario.name}: both compositions receipted their decision`);
      }
    }
  }
});
