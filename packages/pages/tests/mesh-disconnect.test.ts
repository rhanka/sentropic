import assert from 'node:assert/strict';
import { createServer, request, type IncomingMessage } from 'node:http';
import { test } from 'node:test';
import { createShell } from '../shell/svelte/host.ts';
import { createPagesRequestHandler, type PagesRouteHandler } from '../server/mesh.ts';
import { rawBase, site } from './fixtures/v0/server-http.ts';

async function until(predicate: () => boolean, label: string) {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function serve(t: { after: (fn: () => void) => void }, siteRoute: PagesRouteHandler) {
  const handler = createPagesRequestHandler({
    shell: createShell(site, rawBase, 'v0'), site, siteRoute,
    rawRoute: async () => new Response(null, { status: 404 }),
  });
  const server = createServer((req, res) => { void handler(req, res); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return (server.address() as { port: number }).port;
}

test('response disconnect cancels the upstream stream and aborts the request signal', async (t) => {
  const flags = { cancelled: false, aborted: false, chunks: 0 };
  const port = await serve(t, async (route) => {
    route.signal?.addEventListener('abort', () => { flags.aborted = true; });
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        flags.chunks += 1;
        controller.enqueue(new Uint8Array(16 * 1024));
      },
      cancel() { flags.cancelled = true; },
    });
    return new Response(body);
  });
  await new Promise<void>((resolve) => {
    const client = request({ host: '127.0.0.1', port, path: '/', agent: false,
      headers: { Host: new URL(site).host } }, (res) => {
      res.once('data', () => { client.destroy(); resolve(); });
      res.on('error', () => undefined);
    });
    client.on('error', () => undefined);
    client.end();
  });
  await until(() => flags.cancelled, 'web body cancellation');
  await until(() => flags.aborted, 'request signal abort');
  assert.equal(flags.cancelled, true, 'response disconnect must cancel the upstream web body');
  assert.equal(flags.aborted, true, 'response disconnect must abort the request signal');
  assert.ok(flags.chunks >= 1);
});

test('request disconnect aborts the signal and stops the upstream body read', async (t) => {
  const flags = { aborted: false, errored: false, completed: false, chunks: 0 };
  const port = await serve(t, async (route) => {
    route.signal?.addEventListener('abort', () => { flags.aborted = true; });
    try {
      for await (const chunk of route.req as IncomingMessage) {
        flags.chunks += 1;
        void chunk;
      }
      flags.completed = true;
    } catch {
      flags.errored = true;
    }
    return new Response(null, { status: 204 });
  });
  const client = request({ host: '127.0.0.1', port, path: '/upload', method: 'POST', agent: false,
    headers: { Host: new URL(site).host, 'Content-Length': String(1024 * 1024) } });
  client.on('error', () => undefined);
  client.write(Buffer.alloc(16 * 1024, 3));
  await new Promise((resolve) => setTimeout(resolve, 150));
  client.destroy();
  await until(() => flags.aborted, 'request signal abort');
  assert.equal(flags.aborted, true, 'request disconnect must abort the request signal');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(flags.completed, false);
});
