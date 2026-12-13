import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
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

const runtime = () => createClusterMeshRuntime({
  generationId: 'remote-mesh-disconnect',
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
  namespaces: [createRemoteFeatureModule({ enabled: true, generationId: 'remote-mesh-disconnect', createHandler: () => createRemoteNodeHandler(new Hono()) })],
  mounts: { '/apps': '/' },
});

function attach(server: import('node:http').Server, upgrade: ReturnType<typeof createRemoteMeshUpgrade>): void {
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

test('a browser peer that goes away disconnects its admitted connection through the mesh', async (t) => {
  const seen: { disconnects: number; admitted: boolean } = { disconnects: 0, admitted: false };
  const upgrade = createRemoteMeshUpgrade({ origin, cookieName, audit: audit(), trunk: { dial: () => undefined } });
  upgrade.browserPort.install('/ws/v1', async () => {
    seen.admitted = true;
    return { connectionId: 'connection-dc', receive: () => undefined, disconnect: () => { seen.disconnects += 1; } };
  });
  const app = featurePlugin();
  const server = createServer(getRequestListener(app.fetch));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  attach(server, upgrade);
  t.after(() => { void upgrade.close(); });
  const peer = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/ws/v1`, {
    headers: { origin, cookie: `${cookieName}=valid-token` },
  });
  await new Promise<void>((resolve, reject) => {
    peer.once('open', () => resolve());
    peer.once('error', reject);
  });
  await until(() => seen.admitted, 'browser admission');
  peer.terminate();
  await until(() => seen.disconnects === 1, 'connection disconnect');
  assert.equal(seen.disconnects, 1, 'exactly one disconnect for one peer');
});

test('a trunk peer that goes away closes the transport handed to the trunk dial', async (t) => {
  const seen: { closed: boolean; dialed: boolean } = { closed: false, dialed: false };
  const upgrade = createRemoteMeshUpgrade({
    origin, cookieName, audit: audit(),
    trunk: {
      dial(_request, transport) {
        seen.dialed = true;
        transport.onClose(() => { seen.closed = true; });
        return { attachment: undefined as never, socket: { write: () => true, flush: async () => undefined, close: () => undefined }, trunkId: 'trunk-dc' };
      },
    },
  });
  const app = featurePlugin();
  const server = createServer(getRequestListener(app.fetch));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  attach(server, upgrade);
  t.after(() => { void upgrade.close(); });
  const peer = new WebSocket(`ws://127.0.0.1:${(server.address() as { port: number }).port}/trunk/v1`);
  await new Promise<void>((resolve, reject) => {
    peer.once('open', () => resolve());
    peer.once('error', reject);
  });
  await until(() => seen.dialed, 'trunk dial');
  peer.terminate();
  await until(() => seen.closed, 'trunk transport close');
  assert.equal(seen.closed, true);
});

test('an http response disconnect cancels the upstream body and aborts the request signal', async (t) => {
  const flags = { cancelled: false, aborted: false, chunks: 0 };
  const handler = createRemoteNodeHandler(new Hono().get('/bulk', (c) => {
    c.req.raw.signal.addEventListener('abort', () => { flags.aborted = true; });
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        flags.chunks += 1;
        controller.enqueue(new Uint8Array(chunkBytes).fill(1));
      },
      cancel() { flags.cancelled = true; },
    });
    return new Response(body);
  }));
  const server = createServer((req, res) => { void handler(req, res); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise<void>((resolve) => {
    const call = httpRequest({ host: '127.0.0.1', port: (server.address() as { port: number }).port, path: '/bulk', agent: false }, (incoming) => {
      incoming.once('data', () => { call.destroy(); resolve(); });
      incoming.on('error', () => undefined);
    });
    call.on('error', () => undefined);
    call.end();
  });
  await until(() => flags.cancelled, 'upstream body cancellation');
  await until(() => flags.aborted, 'request signal abort');
  assert.equal(flags.cancelled, true, 'the upstream web body must be cancelled');
  assert.equal(flags.aborted, true, 'the request signal must abort');
  assert.ok(flags.chunks >= 1);
});

test('an http request disconnect aborts the signal and stops the body read', async (t) => {
  const flags = { aborted: false, completed: false, chunks: 0 };
  const handler = createRemoteNodeHandler(new Hono().post('/upload', async (c) => {
    c.req.raw.signal.addEventListener('abort', () => { flags.aborted = true; });
    try {
      const reader = c.req.raw.body?.getReader();
      for (;;) {
        const next = await reader!.read();
        if (next.done) break;
        flags.chunks += 1;
      }
      flags.completed = true;
    } catch {
      flags.completed = false;
    }
    return new Response(null, { status: 204 });
  }));
  const server = createServer((req, res) => { void handler(req, res); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const call = httpRequest({
    host: '127.0.0.1', port: (server.address() as { port: number }).port, path: '/upload', method: 'POST', agent: false,
    headers: { 'content-length': String(1024 * 1024) },
  });
  call.on('error', () => undefined);
  call.write(Buffer.alloc(chunkBytes, 3));
  await new Promise((resolve) => setTimeout(resolve, 150));
  call.destroy();
  await until(() => flags.aborted, 'request signal abort');
  assert.equal(flags.aborted, true, 'a request disconnect must abort the request signal');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(flags.completed, false, 'the body read must not complete after the client is gone');
});
