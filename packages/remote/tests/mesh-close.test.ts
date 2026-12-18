import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { test } from 'node:test';
import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import { createClusterMeshPlugin, createClusterMeshRuntime } from '@sentropic/cluster-mesh';
import { WebSocket } from 'ws';
import { BrokerAudit } from '../src/audit/broker.ts';
import { createRemoteFeatureModule } from '../src/server/feature.ts';
import { createRemoteNodeHandler } from '../src/server/mesh.ts';
import { createRemoteMeshUpgrade } from '../src/server/mesh-upgrade.ts';

const origin = 'https://preprod.remote.sent-tech.ca';
const cookieName = '__Host-remote_session';
const refused = (what: string) => async (): Promise<never> => { throw new Error(`${what} refused`); };

const runtime = () => createClusterMeshRuntime({
  generationId: 'remote-mesh-close',
  config: { capacity: { poolSize: 1 } },
  context: { verify: refused('cluster invocation context') },
  registration: { authorize: refused('cluster registration') },
  receipts: { append: refused('cluster invocation receipt') },
});

const audit = () => new BrokerAudit({
  log: () => undefined,
  metric: () => undefined,
  audit: { isReady: () => true, append: async () => undefined },
});

const featurePlugin = () => createClusterMeshPlugin({
  runtime: runtime(),
  namespaces: [createRemoteFeatureModule({ enabled: true, generationId: 'remote-mesh-close', createHandler: () => createRemoteNodeHandler(new Hono()) })],
  mounts: { '/apps': '/' },
});

async function listen(
  t: { after: (fn: () => void) => void },
  app: { fetch(request: Request): Response | Promise<Response> },
): Promise<{ server: Server; port: number }> {
  const server = createServer(getRequestListener(app.fetch));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { server, port: (server.address() as { port: number }).port };
}

function attach(server: Server, upgrade: ReturnType<typeof createRemoteMeshUpgrade>): void {
  server.on('upgrade', (incoming: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = incoming.url ?? '/';
    const path = url.split('?', 1)[0];
    upgrade.upgrade.handle(
      { url, method: incoming.method ?? 'GET', path, route: path, headers: incoming.headers },
      { request: incoming, socket, head },
    );
  });
}

async function until(predicate: () => boolean, label: string, budgetMs = 5_000): Promise<void> {
  const deadline = Date.now() + budgetMs;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function opened(socket: WebSocket): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
    socket.once('unexpected-response', (_request, response) => reject(new Error(`status ${response.statusCode}`)));
  });
}

test('close reports closure only once the transport and the broker connection are down', async (t) => {
  const seen = { admitted: false, disconnects: 0 };
  const upgrade = createRemoteMeshUpgrade({ origin, cookieName, audit: audit(), trunk: { dial: () => undefined } });
  upgrade.browserPort.install('/ws/v1', async () => {
    seen.admitted = true;
    return {
      connectionId: 'connection-close',
      receive: () => undefined,
      disconnect: () => { seen.disconnects += 1; },
    };
  });
  const { server, port } = await listen(t, featurePlugin());
  attach(server, upgrade);
  const peer = new WebSocket(`ws://127.0.0.1:${port}/ws/v1`, { headers: { origin, cookie: `${cookieName}=valid-token` } });
  t.after(() => peer.terminate());
  await opened(peer);
  await until(() => seen.admitted, 'browser admission');

  await upgrade.close(1001);
  // The transport declares the peer gone and the broker connection is
  // disconnected before closure is reported: no accounting outlives it.
  assert.equal(seen.disconnects, 1, 'the broker connection is disconnected before close resolves');
  assert.equal(upgrade.bufferedBytes(), 0, 'no buffer accounting survives closure');
  await upgrade.close(1001);
  assert.equal(seen.disconnects, 1, 'a second close is idempotent');
});

// M1 (round 2): closure must also wait for browser admissions that are still
// in flight. A late admission is disconnected before close() resolves, never
// after it.
test('close awaits an outstanding browser admission and disconnects the late connection', async (t) => {
  const seen = { started: false, disconnects: 0 };
  let releaseAdmission: (connection: { connectionId: string; receive: () => void; disconnect: () => void }) => void = () => undefined;
  const upgrade = createRemoteMeshUpgrade({ origin, cookieName, audit: audit(), trunk: { dial: () => undefined } });
  upgrade.browserPort.install('/ws/v1', async () => {
    seen.started = true;
    return new Promise((resolve) => { releaseAdmission = resolve; });
  });
  const { server, port } = await listen(t, featurePlugin());
  attach(server, upgrade);
  const peer = new WebSocket(`ws://127.0.0.1:${port}/ws/v1`, { headers: { origin, cookie: `${cookieName}=valid-token` } });
  t.after(() => peer.terminate());
  await opened(peer);
  await until(() => seen.started, 'browser admission to start');

  let closed = false;
  const closing = upgrade.close(1001).then(() => { closed = true; });
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(closed, false, 'close must not resolve while an admission is outstanding');
  assert.equal(seen.disconnects, 0, 'nothing was admitted yet, so nothing is disconnected yet');

  releaseAdmission({
    connectionId: 'connection-late',
    receive: () => undefined,
    disconnect: () => { seen.disconnects += 1; },
  });
  await closing;
  assert.equal(seen.disconnects, 1, 'the late admission is disconnected before close resolves');
  assert.equal(upgrade.bufferedBytes(), 0, 'no buffer accounting survives closure');
});
