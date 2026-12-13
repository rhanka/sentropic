import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { test } from 'node:test';
import { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import { createClusterMeshPlugin, createClusterMeshRuntime } from '@sentropic/cluster-mesh';
import { BrokerAudit } from '../src/audit/broker.ts';
import { createRemoteFeatureModule } from '../src/server/feature.ts';
import { createRemoteNodeHandler } from '../src/server/mesh.ts';
import { createRemoteMeshUpgrade } from '../src/server/mesh-upgrade.ts';
import type { BrowserConnection } from '../src/server/remote.ts';

const origin = 'https://preprod.remote.sent-tech.ca';
const cookieName = '__Host-remote_session';
const refused = (what: string) => async (): Promise<never> => { throw new Error(`${what} refused`); };

const runtime = () => createClusterMeshRuntime({
  generationId: 'remote-mesh-protocol',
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

// A masked client frame. The browser is a raw socket on purpose: it never
// answers the server close frame, so the transport keeps the peer registered
// while admission is still in flight.
function clientFrame(opcode: number, payload: Buffer): Buffer {
  const mask = Buffer.from([0x37, 0xfa, 0x21, 0x3d]);
  const masked = Buffer.from(payload);
  for (let index = 0; index < masked.length; index += 1) masked[index] ^= mask[index % 4];
  assert.ok(payload.length < 126, 'the fixture only encodes short frames');
  return Buffer.concat([Buffer.from([0x80 | opcode, 0x80 | payload.length]), mask, masked]);
}

async function browserSocket(port: number, origin: string, cookieName: string): Promise<Socket> {
  const socket = connect(port, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });
  socket.write(
    'GET /ws/v1 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n' +
    'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
    `Origin: ${origin}\r\nCookie: ${cookieName}=valid-token\r\n\r\n`,
  );
  await new Promise<void>((resolve, reject) => {
    let answer = '';
    const onData = (chunk: Buffer) => {
      answer += chunk.toString('utf8');
      if (!answer.includes('\r\n\r\n')) return;
      socket.off('data', onData);
      if (!answer.startsWith('HTTP/1.1 101')) reject(new Error(`handshake refused: ${answer.split('\r\n')[0]}`));
      else resolve();
    };
    socket.on('data', onData);
    socket.once('error', reject);
  });
  return socket;
}

async function until(predicate: () => boolean, label: string, budgetMs = 5_000): Promise<void> {
  const deadline = Date.now() + budgetMs;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// Resolves once the transport starts closing the peer. The browser never
// answers, so the transport keeps the peer registered while admission is still
// in flight.
function closedByServer(socket: Socket): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      while (buffered.length >= 2) {
        const opcode = buffered[0] & 0x0f;
        const length = buffered[1] & 0x7f;
        if (buffered.length < 2 + length) return;
        buffered = buffered.subarray(2 + length);
        if (opcode !== 0x8) continue;
        socket.off('data', onData);
        resolve();
        return;
      }
    };
    socket.on('data', onData);
    socket.once('error', reject);
    socket.setTimeout(4_000, () => {
      socket.off('data', onData);
      reject(new Error('the transport never started closing the peer'));
    });
  });
}

test('a protocol failure during asynchronous admission is terminal and replays nothing', async (t) => {
  const seen: { received: unknown[]; disconnects: number } = { received: [], disconnects: 0 };
  let admit!: (connection: BrowserConnection | undefined) => void;
  const pending = new Promise<BrowserConnection | undefined>((resolve) => { admit = resolve; });
  const upgrade = createRemoteMeshUpgrade({ origin, cookieName, audit: audit(), trunk: { dial: () => undefined } });
  upgrade.browserPort.install('/ws/v1', () => pending);
  const app = createClusterMeshPlugin({
    runtime: runtime(),
    namespaces: [createRemoteFeatureModule({ enabled: true, generationId: 'remote-mesh-terminal', createHandler: () => createRemoteNodeHandler(new Hono()) })],
    mounts: { '/apps': '/' },
  });
  const { server, port } = await listen(t, app);
  attach(server, upgrade);
  t.after(() => { void upgrade.close(); });

  const browser = await browserSocket(port, origin, cookieName);
  t.after(() => browser.destroy());
  // One valid record is buffered while admission is in flight, then the peer
  // violates the protocol: the buffer can never be replayed.
  browser.write(Buffer.concat([
    clientFrame(0x1, Buffer.from(JSON.stringify({ v: 1, s: 1, ch: 0, t: 'early' }))),
    clientFrame(0x2, Buffer.from([0x01, 0x02, 0x03])),
  ]));
  await closedByServer(browser);

  // The protocol failure is terminal: late admission must disconnect without
  // replaying the record buffered before the failure.
  admit({
    connectionId: 'connection-late',
    receive: (record) => { seen.received.push(record); },
    disconnect: () => { seen.disconnects += 1; },
  });
  await until(() => seen.disconnects === 1, 'late admission disconnected');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(seen.received, [], 'no buffered record is replayed after a protocol failure');
  assert.equal(seen.disconnects, 1, 'the late admission is disconnected exactly once');
});
