import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { connect } from 'node:net';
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
  generationId: 'remote-mesh-admission',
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
  namespaces: [createRemoteFeatureModule({ enabled: true, generationId: 'remote-mesh-admission', createHandler: () => createRemoteNodeHandler(new Hono()) })],
  mounts: { '/apps': '/' },
});

const trunkConnection = () => ({
  attachment: undefined as never,
  socket: { write: () => true, flush: async () => undefined, close: () => undefined },
  trunkId: 'trunk-admission',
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

// A handshake the WebSocket protocol aborts: `ws` refuses the key and closes
// the socket without ever calling the upgraded-peer callback.
function abortedHandshake(port: number, path: string, key: string): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write(
        `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
        `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${key}\r\n\r\n`,
      );
    });
    let answer = '';
    socket.on('data', (chunk) => { answer += chunk.toString('utf8'); });
    socket.on('end', () => { resolve(answer); });
    socket.on('error', reject);
    socket.setTimeout(4_000, () => { socket.destroy(); resolve(answer); });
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

test('a trunk handshake aborted by the protocol releases its admission reservation', async (t) => {
  const seen = { dialed: 0 };
  const upgrade = createRemoteMeshUpgrade({
    origin,
    cookieName,
    audit: audit(),
    preAuthSockets: 1,
    trunk: {
      dial() {
        seen.dialed += 1;
        return trunkConnection();
      },
    },
  });
  const { server, port } = await listen(t, featurePlugin());
  attach(server, upgrade);
  t.after(() => { void upgrade.close(); });

  const aborted = await abortedHandshake(port, '/trunk/v1', 'too-short');
  assert.match(aborted.split('\r\n')[0], /^HTTP\/1\.1 400/, 'the protocol refuses a handshake it cannot complete');
  assert.equal(seen.dialed, 0, 'an aborted handshake never reaches the trunk adapter');

  // The refused handshake must not keep its reservation: the single configured
  // pre-auth slot is free again, and stays free after a successful handshake.
  const first = new WebSocket(`ws://127.0.0.1:${port}/trunk/v1`);
  t.after(() => first.terminate());
  await opened(first);
  await until(() => seen.dialed === 1, 'trunk dial after an aborted handshake');
  const second = new WebSocket(`ws://127.0.0.1:${port}/trunk/v1`);
  t.after(() => second.terminate());
  await opened(second);
  await until(() => seen.dialed === 2, 'trunk dial after a completed handshake');
});
