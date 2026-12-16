import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { test } from 'node:test';
import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import { createClusterMeshPlugin, createClusterMeshRuntime } from '@sentropic/cluster-mesh';
import { WebSocket } from 'ws';
import { BrokerAudit } from '../src/audit/broker.ts';
import { createRemoteFeatureModule } from '../src/server/feature.ts';
import { createRemoteNodeHandler } from '../src/server/mesh.ts';
import { createRemoteMeshUpgrade, type BrowserSocket } from '../src/server/mesh-upgrade.ts';
// B6 (round 2): the REAL `createClusterMeshUpgradeBridge` from the workspace
// cluster-mesh sources, driving the registered remote feature and its real
// `createRemoteMeshUpgrade` protocol over actual loopback sockets. Nothing
// in this chain is mocked: bridge, feature, authority runtime and both WS
// protocols are the production implementations, and the authority is the
// real `createClusterMeshRuntime`. The package Makefile copies the bridge
// closure (upgrade-bridge, mounts, namespace-registry) from the sibling
// cluster-mesh sources into `.cm/` with `.js` specifiers rewritten to `.ts`
// for Node's type stripping; the bytes are otherwise verbatim.
import { createClusterMeshUpgradeBridge } from '../.cm/hono/upgrade-bridge.ts';

const origin = 'https://preprod.remote.sent-tech.ca';
const cookieName = '__Host-remote_session';
const refused = (what: string) => async (): Promise<never> => { throw new Error(`${what} refused`); };

interface LoopbackSeen {
  browserAdmissions: number;
  browserSocket?: BrowserSocket;
  browserRecords: unknown[];
  browserDisconnects: number;
  trunkDials: number;
  trunkTransport?: { write(bytes: Uint8Array): boolean };
  trunkReceived: number[];
  trunkClosed: boolean;
  receipts: Record<string, unknown>[];
}

async function loopbackStack(
  t: { after: (fn: () => void) => void },
  flags: {
    receiptFails: boolean;
    receiptGate?: Promise<void>;
    verifyGate?: Promise<void>;
    onVerify?: () => void;
    maxPendingUpgradeAdmissions?: number;
    upgradeAdmissionTimeoutMs?: number;
  },
): Promise<{ port: number; seen: LoopbackSeen }> {
  const seen: LoopbackSeen = {
    browserAdmissions: 0,
    browserRecords: [],
    browserDisconnects: 0,
    trunkDials: 0,
    trunkReceived: [],
    trunkClosed: false,
    receipts: [],
  };
  // The real runtime: one account authority (deriving verifier) and one
  // receipts port shared by the HTTP plugin and the upgrade bridge alike.
  const runtime = createClusterMeshRuntime({
    generationId: 'remote-mesh-loopback',
    config: { capacity: { poolSize: 1 } },
    context: {
      verify: async (input) => {
        flags.onVerify?.();
        if (flags.verifyGate) await flags.verifyGate;
        return {
          invocationId: input.invocationId,
          correlationId: input.correlationId,
          generationId: 'remote-mesh-loopback',
          principal: { principalId: 'owner-sub', kind: 'human' as const, verifierId: 'auth-hono' },
          workspace: { bindingId: 'binding-1', workspaceId: 'workspace-1', revision: '1' },
          scopes: ['remote.control'],
          policyRevision: 'policy-1',
          issuedAt: '2026-01-01T00:00:00.000Z',
        };
      },
    },
    registration: { authorize: refused('cluster registration') },
    receipts: {
      append: async (receipt) => {
        if (flags.receiptFails) throw new Error('loopback receipt port unavailable');
        if (flags.receiptGate) await flags.receiptGate;
        seen.receipts.push(receipt as Record<string, unknown>);
      },
    },
  });
  const upgrade = createRemoteMeshUpgrade({
    origin,
    cookieName,
    audit: new BrokerAudit({ log: () => undefined, metric: () => undefined, audit: { isReady: () => true, append: async () => undefined } }),
    trunk: {
      dial(_request, transport) {
        seen.trunkDials += 1;
        seen.trunkTransport = transport;
        transport.onMessage((bytes) => { seen.trunkReceived.push(...bytes); });
        transport.onClose(() => { seen.trunkClosed = true; });
        return {
          attachment: undefined as never,
          socket: { write: (bytes: Uint8Array) => transport.write(bytes), flush: () => transport.flush(), close: () => transport.close() },
          trunkId: 'trunk-loopback',
        };
      },
    },
  });
  upgrade.browserPort.install('/ws/v1', async (_request, socket) => {
    seen.browserAdmissions += 1;
    seen.browserSocket = socket;
    return {
      connectionId: 'connection-loopback',
      receive: (record) => { seen.browserRecords.push(record); },
      disconnect: () => { seen.browserDisconnects += 1; },
    };
  });
  const feature = createRemoteFeatureModule({
    enabled: true,
    generationId: runtime.generation.generationId,
    maxPendingUpgradeAdmissions: flags.maxPendingUpgradeAdmissions,
    upgradeAdmissionTimeoutMs: flags.upgradeAdmissionTimeoutMs,
    claims: ['/enrolment/v1'],
    createHandler: () => createRemoteNodeHandler(new Hono()
      .get('/enrolment/v1/start', (c) => c.json({ route: 'enrolment-start' }))),
    createUpgrade: () => upgrade.upgrade,
  });
  const plugin = createClusterMeshPlugin({ runtime, namespaces: [feature], mounts: { '/apps': '/' } });
  const bridge = createClusterMeshUpgradeBridge({
    namespaces: [feature],
    mounts: { '/apps': '/' },
    context: runtime.context,
    receipts: runtime.receiptPort,
    generationId: runtime.generation.generationId,
  });
  const server: Server = createServer(getRequestListener(plugin.fetch));
  server.on('upgrade', bridge.handle);
  t.after(() => { void upgrade.close(); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { port: (server.address() as { port: number }).port, seen };
}

function wsOpened(socket: WebSocket): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
    socket.once('unexpected-response', (_request, response) => reject(new Error(`status ${response.statusCode}`)));
  });
}

function wsFirstFrame(socket: WebSocket): Promise<{ text: string; binary: boolean }> {
  return new Promise((resolve) => {
    socket.once('message', (data, isBinary) => resolve({ text: Buffer.from(data as Buffer).toString('utf8'), binary: isBinary }));
  });
}

async function until(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('browser protocol traverses bridge, feature and mesh upgrade over a real socket', async (t) => {
  const { port, seen } = await loopbackStack(t, { receiptFails: false });
  const peer = new WebSocket(`ws://127.0.0.1:${port}/ws/v1?previousConnectionId=connection-0`, {
    headers: {
      origin,
      cookie: `${cookieName}=valid-token`,
      'x-invocation-id': 'inv-browser-1',
      'x-correlation-id': 'corr-browser-1',
      'x-generation-id': 'claimed-generation',
    },
  });
  t.after(() => peer.terminate());
  const welcome = wsFirstFrame(peer);
  await wsOpened(peer);
  await until(() => seen.browserSocket !== undefined, 'browser admission through the bridge');
  assert.equal(seen.browserAdmissions, 1);
  assert.equal(seen.browserSocket!.write({ v: 1, s: 1, t: 'welcome' } as never), true);
  assert.deepEqual(JSON.parse((await welcome).text), { v: 1, s: 1, t: 'welcome' }, 'server frame reaches the browser client');
  peer.send(JSON.stringify({ v: 1, s: 1, ch: 0, t: 'hello' }));
  await until(() => seen.browserRecords.length === 1, 'browser record through the bridge');
  assert.deepEqual(seen.browserRecords[0], { v: 1, s: 1, ch: 0, t: 'hello' }, 'client record reaches the broker connection');
  assert.equal(seen.receipts.length, 1, 'the bridge admission is receipted by the shared authority');
  assert.equal(seen.receipts[0].invocationId, 'inv-browser-1');
  assert.equal(seen.receipts[0].generationId, 'remote-mesh-loopback', 'receipt binds to the runtime generation, not the claimed one');
  peer.terminate();
  await until(() => seen.browserDisconnects === 1, 'browser disconnect propagation');
});

test('trunk protocol traverses bridge, feature and mesh upgrade over a real socket', async (t) => {
  const { port, seen } = await loopbackStack(t, { receiptFails: false });
  const peer = new WebSocket(`ws://127.0.0.1:${port}/trunk/v1`, {
    headers: { 'x-invocation-id': 'inv-trunk-1', 'x-correlation-id': 'corr-trunk-1' },
  });
  t.after(() => peer.terminate());
  const frame = wsFirstFrame(peer);
  await wsOpened(peer);
  await until(() => seen.trunkDials === 1, 'trunk dial through the bridge');
  assert.equal(seen.trunkTransport!.write(new Uint8Array([1, 2, 3])), true);
  const received = await frame;
  assert.equal(received.binary, true, 'trunk frames are binary');
  assert.deepEqual([...Buffer.from(received.text)], [1, 2, 3], 'server binary reaches the trunk client');
  peer.send(new Uint8Array([9, 8, 7]));
  await until(() => seen.trunkReceived.length === 3, 'trunk bytes from client to dial');
  assert.deepEqual(seen.trunkReceived, [9, 8, 7], 'client binary reaches the trunk dial');
  assert.equal(seen.receipts.length, 1, 'the trunk admission is receipted');
  assert.equal(seen.receipts[0].invocationId, 'inv-trunk-1');
  peer.close();
  await until(() => seen.trunkClosed, 'trunk disconnect propagation');
});

test('refusals traverse the bridge: wrong origin, tainted trunk, unavailable receipts', async (t) => {
  const flags = { receiptFails: false };
  const { port, seen } = await loopbackStack(t, flags);

  const wrongOrigin = new WebSocket(`ws://127.0.0.1:${port}/ws/v1`, {
    headers: { origin: 'https://evil.sent-tech.ca', cookie: `${cookieName}=valid-token` },
  });
  t.after(() => wrongOrigin.terminate());
  await assert.rejects(wsOpened(wrongOrigin), /status 400/, 'a browser upgrade from a foreign origin is refused');
  assert.equal(seen.browserAdmissions, 0);

  const taintedTrunk = new WebSocket(`ws://127.0.0.1:${port}/trunk/v1`, {
    headers: { cookie: `${cookieName}=valid-token` },
  });
  t.after(() => taintedTrunk.terminate());
  await assert.rejects(wsOpened(taintedTrunk), /status 400/, 'a trunk upgrade carrying browser credentials is refused');
  assert.equal(seen.trunkDials, 0);

  // HTTP through the same server and authority still admits.
  const httpOk = await fetch(`http://127.0.0.1:${port}/enrolment/v1/start`, {
    headers: { 'x-invocation-id': 'inv-http-1', 'x-correlation-id': 'corr-http-1' },
  });
  assert.equal(httpOk.status, 200);
  assert.deepEqual(await httpOk.json(), { route: 'enrolment-start' });

  flags.receiptFails = true;
  const browser = new WebSocket(`ws://127.0.0.1:${port}/ws/v1`, {
    headers: { origin, cookie: `${cookieName}=valid-token`, 'x-invocation-id': 'inv-browser-2' },
  });
  t.after(() => browser.terminate());
  await assert.rejects(wsOpened(browser), /status 503/, 'browser upgrade refused when its receipt cannot be recorded');
  const trunk = new WebSocket(`ws://127.0.0.1:${port}/trunk/v1`, { headers: { 'x-invocation-id': 'inv-trunk-2' } });
  t.after(() => trunk.terminate());
  await assert.rejects(wsOpened(trunk), /status 503/, 'trunk upgrade refused when its receipt cannot be recorded');
  const httpDown = await fetch(`http://127.0.0.1:${port}/enrolment/v1/start`, {
    headers: { 'x-invocation-id': 'inv-http-2' },
  });
  assert.equal(httpDown.status, 503, 'HTTP refuses too when the shared receipts port is unavailable');
  assert.equal(seen.browserAdmissions, 0, 'no browser admission without a receipt');
  assert.equal(seen.trunkDials, 0, 'no trunk dial without a receipt');
});

test('concurrent stalled authority verifications hit the bounded reservation and recover after timeout', async (t) => {
  let releaseGate!: () => void;
  const verifyGate = new Promise<void>((resolve) => { releaseGate = resolve; });
  let verifyCalls = 0;
  const flags = {
    receiptFails: false,
    verifyGate,
    onVerify: () => { verifyCalls += 1; },
    maxPendingUpgradeAdmissions: 2,
    upgradeAdmissionTimeoutMs: 120,
  };
  const { port, seen } = await loopbackStack(t, flags);

  const stalled1 = new WebSocket(`ws://127.0.0.1:${port}/ws/v1`, {
    handshakeTimeout: 1_000,
    headers: { origin, cookie: `${cookieName}=valid-token`, 'x-invocation-id': 'inv-stall-1' },
  });
  const stalled2 = new WebSocket(`ws://127.0.0.1:${port}/trunk/v1`, {
    handshakeTimeout: 1_000,
    headers: { 'x-invocation-id': 'inv-stall-2' },
  });
  t.after(() => { stalled1.terminate(); stalled2.terminate(); });
  const stalled1Result = wsOpened(stalled1);
  const stalled2Result = wsOpened(stalled2);
  stalled1Result.catch(() => undefined);
  stalled2Result.catch(() => undefined);

  await until(() => verifyCalls === 2, 'two concurrent stalled authority verifications');
  assert.equal(seen.browserAdmissions, 0, 'no browser admission before authority verification');
  assert.equal(seen.trunkDials, 0, 'no trunk dial before authority verification');

  // A third valid upgrade arriving while the bound is saturated must be
  // refused immediately with 503 without calling the authority.
  const overflow = new WebSocket(`ws://127.0.0.1:${port}/ws/v1`, {
    handshakeTimeout: 1_000,
    headers: { origin, cookie: `${cookieName}=valid-token`, 'x-invocation-id': 'inv-overflow' },
  });
  t.after(() => overflow.terminate());
  await assert.rejects(wsOpened(overflow), /status 503/, 'upgrade beyond pending admission bound is refused 503');
  assert.equal(verifyCalls, 2, 'overflow upgrade never reaches the authority');

  // Invalid-origin and tainted-trunk requests are also rejected at preflight
  // without reaching the authority or consuming a reservation.
  const wrongOrigin = new WebSocket(`ws://127.0.0.1:${port}/ws/v1`, {
    headers: { origin: 'https://evil.sent-tech.ca', cookie: `${cookieName}=valid-token` },
  });
  t.after(() => wrongOrigin.terminate());
  await assert.rejects(wsOpened(wrongOrigin), /status 400/);
  const taintedTrunk = new WebSocket(`ws://127.0.0.1:${port}/trunk/v1`, {
    headers: { cookie: `${cookieName}=valid-token` },
  });
  t.after(() => taintedTrunk.terminate());
  await assert.rejects(wsOpened(taintedTrunk), /status 400/);
  assert.equal(verifyCalls, 2, 'invalid-origin and tainted-trunk upgrades never reach the authority');

  // Both stalled verifications time out with 503 and release their slots.
  await assert.rejects(stalled1Result, /status 503/, 'stalled browser verification times out with 503');
  await assert.rejects(stalled2Result, /status 503/, 'stalled trunk verification times out with 503');
  assert.equal(seen.browserAdmissions, 0, 'timed-out browser upgrade never reaches browser admission');
  assert.equal(seen.trunkDials, 0, 'timed-out trunk upgrade never dials trunk');
  assert.equal(seen.receipts.length, 0);

  // Release the authority gate and verify subsequent upgrades recover cleanly.
  flags.verifyGate = undefined;
  releaseGate();
  const recovered = new WebSocket(`ws://127.0.0.1:${port}/ws/v1`, {
    headers: { origin, cookie: `${cookieName}=valid-token`, 'x-invocation-id': 'inv-recovered' },
  });
  t.after(() => recovered.terminate());
  await wsOpened(recovered);
  await until(() => seen.browserAdmissions === 1, 'recovered browser admission');
  assert.equal(seen.receipts.length, 1);
  assert.equal(seen.receipts[0].invocationId, 'inv-recovered');

  // Receipt-unavailable refusal also releases its admission slot so the next
  // valid upgrade still succeeds.
  flags.receiptFails = true;
  const unreceiptable1 = new WebSocket(`ws://127.0.0.1:${port}/trunk/v1`, { headers: { 'x-invocation-id': 'inv-unrec-1' } });
  const unreceiptable2 = new WebSocket(`ws://127.0.0.1:${port}/trunk/v1`, { headers: { 'x-invocation-id': 'inv-unrec-2' } });
  t.after(() => { unreceiptable1.terminate(); unreceiptable2.terminate(); });
  await assert.rejects(wsOpened(unreceiptable1), /status 503/);
  await assert.rejects(wsOpened(unreceiptable2), /status 503/);
  flags.receiptFails = false;
  const afterRefusals = new WebSocket(`ws://127.0.0.1:${port}/trunk/v1`, { headers: { 'x-invocation-id': 'inv-after-refusals' } });
  t.after(() => afterRefusals.terminate());
  await wsOpened(afterRefusals);
  await until(() => seen.trunkDials === 1, 'trunk dial after released refusal slots');
});

// R4-2 (round 4): the admission timer bounds socket service, not authority
// work. The abort is checked before the accepted receipt append but the append
// itself is awaited, so a timeout that fires while it is pending refuses the
// upgrade (503) without recalling the append: the receipt is still written when
// the port settles, and an accepted receipt can therefore exist for an upgrade
// that was never served. No handshake, browser admission or trunk dial happens
// first, so the drift is audit-only. This test documents that behaviour; the
// authority-side bound stays a deployment item.
test('a timeout during the accepted receipt append refuses the upgrade and still records the receipt', async (t) => {
  let releaseReceipt!: () => void;
  const receiptGate = new Promise<void>((resolve) => { releaseReceipt = resolve; });
  const flags = { receiptFails: false, receiptGate, upgradeAdmissionTimeoutMs: 120 };
  const { port, seen } = await loopbackStack(t, flags);

  const stalled = new WebSocket(`ws://127.0.0.1:${port}/ws/v1`, {
    handshakeTimeout: 1_000,
    headers: { origin, cookie: `${cookieName}=valid-token`, 'x-invocation-id': 'inv-slow-append' },
  });
  t.after(() => stalled.terminate());
  await assert.rejects(wsOpened(stalled), /status 503/, 'the timed-out admission refuses the upgrade');
  assert.equal(seen.receipts.length, 0, 'the accepted receipt is still pending when the upgrade is refused');
  assert.equal(seen.browserAdmissions, 0, 'the refused upgrade is never admitted');

  // The append was entered before the abort signalled; settling it now shows the
  // accepted receipt the refused upgrade leaves behind.
  releaseReceipt();
  await until(() => seen.receipts.length === 1, 'the stalled accepted receipt append');
  assert.equal(seen.receipts[0].invocationId, 'inv-slow-append');
  assert.equal(seen.receipts[0].decision, 'accepted', 'an accepted receipt exists for an upgrade that was never served');
  assert.equal(seen.browserAdmissions, 0, 'the receipt never turns into a served upgrade');
});
