import assert from 'node:assert/strict';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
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
const chunkBytes = 16 * 1024;
const chunkCount = 2048;
const pressureBytes = 64 * 1024;
const maxBufferedBytes = 512 * 1024;

const runtime = () => createClusterMeshRuntime({
  generationId: 'remote-mesh-backpressure',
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
  namespaces: [createRemoteFeatureModule({ enabled: true, generationId: 'remote-mesh-backpressure', createHandler: () => createRemoteNodeHandler(new Hono()) })],
  mounts: { '/apps': '/' },
});

async function listen(t: { after: (fn: () => void) => void }, app: { fetch(request: Request): Response | Promise<Response> }): Promise<{ server: Server; port: number }> {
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

async function until(predicate: () => boolean, label: string, budgetMs = 10_000): Promise<void> {
  const deadline = Date.now() + budgetMs;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function pauseReader(peer: WebSocket): void {
  (peer as unknown as { _socket: { pause(): void; resume(): void } })._socket.pause();
}

function resumeReader(peer: WebSocket): void {
  (peer as unknown as { _socket: { pause(): void; resume(): void } })._socket.resume();
}

test('a stalled browser peer exposes its queue and is refused at the bound instead of growing without limit', async (t) => {
  const seen: { socket?: { write(frame: unknown): boolean } } = {};
  const upgrade = createRemoteMeshUpgrade({ origin, cookieName, audit: audit(), maxBufferedBytes, trunk: { dial: () => undefined } });
  upgrade.browserPort.install('/ws/v1', async (_request, socket) => {
    seen.socket = socket;
    return { connectionId: 'connection-bp', receive: () => undefined, disconnect: () => undefined };
  });
  const { server, port } = await listen(t, featurePlugin());
  attach(server, upgrade);
  t.after(() => { void upgrade.close(); });
  const peer = new WebSocket(`ws://127.0.0.1:${port}/ws/v1`, { headers: { origin, cookie: `${cookieName}=valid-token` } });
  t.after(() => peer.terminate());
  await new Promise<void>((resolve, reject) => {
    peer.once('open', () => resolve());
    peer.once('error', reject);
  });
  await until(() => seen.socket !== undefined, 'browser admission');
  pauseReader(peer);
  const payload = 'x'.repeat(chunkBytes);
  let accepted = 0;
  let refused = 0;
  let pressureSeen = false;
  for (let index = 0; index < chunkCount; index += 1) {
    if (!seen.socket!.write({ v: 1, s: index + 1, t: payload })) { refused += 1; break; }
    accepted += 1;
    if (upgrade.bufferedBytes() >= pressureBytes) pressureSeen = true;
  }
  assert.equal(pressureSeen, true, 'the transport must report its queue before the hard cap refuses a write');
  assert.ok(accepted > 0, 'frames below the bound are accepted, never dropped');
  assert.equal(refused, 1, 'the transport must refuse beyond the hard cap instead of buffering without bound');
  // Bounded, not merely refused once: the queue never exceeds the cap plus the
  // one frame the transport was asked for when it tripped the bound.
  assert.ok(upgrade.bufferedBytes() <= maxBufferedBytes + chunkBytes, 'the queue stays bounded by the declared cap');
});

test('trunk frames written while the peer is stalled arrive in order after it drains', async (t) => {
  const seen: { transport?: Parameters<Parameters<typeof createRemoteMeshUpgrade>[0]['trunk']['dial']>[1] } = {};
  const upgrade = createRemoteMeshUpgrade({
    origin, cookieName, audit: audit(), maxBufferedBytes,
    trunk: {
      dial(_request, transport) {
        seen.transport = transport;
        return { attachment: undefined as never, socket: { write: () => true, flush: async () => undefined, close: () => undefined }, trunkId: 'trunk-bp' };
      },
    },
  });
  const { server, port } = await listen(t, featurePlugin());
  attach(server, upgrade);
  t.after(() => { void upgrade.close(); });
  // Every frame carries its own sequence number as a big-endian prefix, so a
  // reordered, duplicated or dropped frame is visible in the received order.
  const frames: number[] = [];
  const peer = new WebSocket(`ws://127.0.0.1:${port}/trunk/v1`);
  t.after(() => peer.terminate());
  peer.on('message', (data) => { frames.push(Buffer.from(data as Buffer).readUInt32BE(0)); });
  // The server dials before the client has read the 101: pause only an open peer.
  await until(() => seen.transport !== undefined && peer.readyState === WebSocket.OPEN, 'trunk dial');
  pauseReader(peer);
  const frameFor = (sequence: number): Uint8Array => {
    const frame = new Uint8Array(chunkBytes).fill(7);
    new DataView(frame.buffer).setUint32(0, sequence, false);
    return frame;
  };
  let accepted = 0;
  while (!(upgrade.bufferedBytes() >= pressureBytes) && accepted < chunkCount) {
    assert.equal(seen.transport!.write(frameFor(accepted)), true, `frame ${accepted} is accepted under the bound`);
    accepted += 1;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  assert.ok(accepted > 0, 'frames below the bound are accepted, never dropped');
  assert.ok(upgrade.bufferedBytes() >= pressureBytes, 'the stalled peer shows real pressure');
  resumeReader(peer);
  // M4 (round 3): deterministic transport-quiescence barrier — flush the
  // server-side writer, confirm the send buffer drained to zero, and close the
  // server cleanly so the WebSocket close handshake drains every in-flight
  // frame before asserting exact cardinality and order (no arbitrary sleep).
  await seen.transport!.flush();
  await until(() => upgrade.bufferedBytes() === 0, 'server transport buffer drained');
  const peerClosed = new Promise<void>((resolve, reject) => {
    peer.once('close', () => resolve());
    peer.once('error', reject);
  });
  await Promise.all([upgrade.close(1000), peerClosed]);
  assert.equal(frames.length, accepted, 'exactly the accepted frames arrive, with no surplus');
  assert.deepEqual(frames, Array.from({ length: accepted }, (_unused, index) => index));
});

test('an http response body stops pulling while the client is stalled and completes after resume', async (t) => {
  let pulls = 0;
  const handler = createRemoteNodeHandler(new Hono().get('/bulk', () => new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      controller.enqueue(new Uint8Array(chunkBytes).fill(3));
      if (pulls === chunkCount) controller.close();
    },
  }), { headers: { 'content-type': 'application/octet-stream' } })));
  const server = createServer((req, res) => { void handler(req, res); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as { port: number }).port;
  let received = 0;
  let firstChunk = false;
  let response: import('node:http').IncomingMessage | undefined;
  const finished = new Promise<void>((resolve, reject) => {
    const call = httpRequest({ host: '127.0.0.1', port, path: '/bulk', agent: false }, (incoming) => {
      response = incoming;
      incoming.on('data', (chunk: Buffer) => {
        received += chunk.byteLength;
        if (!firstChunk) {
          firstChunk = true;
          incoming.pause();
        }
      });
      incoming.on('end', resolve);
      incoming.on('error', reject);
    });
    call.on('error', reject);
    call.end();
    t.after(() => call.destroy());
  });
  await until(() => firstChunk, 'first response chunk');
  // The source still fills the socket buffers when the client reads its first chunk:
  // the plateau starts when it has stopped. A source that never stops ends at
  // chunkCount, above the bound below.
  let stalledAt = -1;
  while (stalledAt !== pulls) {
    stalledAt = pulls;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(pulls, stalledAt, 'the source must not keep pulling while the client is stalled');
  assert.ok(pulls <= chunkCount / 4, `stalled plateau ${pulls} chunks must stay under the ${chunkCount / 4} bound`);
  assert.ok(received < chunkCount * chunkBytes, 'the stalled client cannot have the whole body yet');
  response?.resume();
  await finished;
  assert.equal(received, chunkCount * chunkBytes, 'every byte arrives after resume');
  assert.equal(pulls, chunkCount, 'the source is pulled exactly once per chunk');
});

// Every option the upgrade surface advertises must act. An option the module
// never reads is a limit the host believes it configured.
test('the upgrade surface reads every option it advertises', () => {
  const source = readFileSync(new URL('../src/server/mesh-upgrade.ts', import.meta.url), 'utf8');
  const declaration = source.match(/export interface RemoteMeshUpgradeOptions \{\n([\s\S]*?)\n\}/);
  assert.ok(declaration, 'the options are declared in mesh-upgrade.ts');
  const declared = [...declaration[1].matchAll(/^ {2}readonly (\w+)\??:/gm)].map((match) => match[1]);
  assert.ok(declared.includes('maxBufferedBytes'), 'the declaration is parsed');
  const inert = declared.filter((name) => !new RegExp(`\\boptions\\.${name}\\b`).test(source));
  assert.deepEqual(inert, [], 'no advertised option may be inert');
});
