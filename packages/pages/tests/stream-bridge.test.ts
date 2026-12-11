import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';
import { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { byteCountedQueuingStrategy, nodeToWebStream, sendResponse, webToNodeStream } from '../server/stream-bridge.ts';

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const settle = () => new Promise((resolve) => setTimeout(resolve, 120));

test('byte-counted strategy measures bytes, not chunks', () => {
  const strategy = byteCountedQueuingStrategy(64 * 1024);
  assert.equal(strategy.size(new Uint8Array(10)), 10);
  assert.equal(strategy.size(new Uint8Array(0)), 0);
  assert.equal(strategy.highWaterMark, 64 * 1024);
});

test('stalled web reader stops upstream node consumption within the buffer allowance', async () => {
  const chunk = Buffer.alloc(16 * 1024, 1);
  let pushed = 0;
  const total = 64;
  const source = new Readable({
    read() {
      // Each _read produces at most one chunk, like a socket or S3 body.
      if (pushed >= total) return this.push(null);
      pushed += 1;
      this.push(chunk);
    },
  });
  const web = nodeToWebStream(source, 32 * 1024);
  const reader = web.getReader();
  const first = await reader.read();
  assert.equal(first.done, false);
  await settle();
  // Node 22 stream conversion prefetches ahead of the strategy (measured
  // 9 x 16 KiB chunks at any strategy size); the bound is that read-ahead
  // plus headroom, still far below the 1 MiB total.
  const allowance = 192 * 1024;
  assert.ok(pushed * chunk.length <= allowance, `pushed ${pushed * chunk.length} > allowance ${allowance}`);
  assert.ok(pushed < total, 'upstream must not drain while the reader is stalled');
  await reader.cancel();
  source.destroy();
});

test('stalled node writer stops upstream web consumption within the buffer allowance', async () => {
  const chunk = new Uint8Array(16 * 1024);
  let pulled = 0;
  const total = 64;
  const web = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= total) return controller.close();
      pulled += 1;
      controller.enqueue(chunk);
    },
  });
  const node = webToNodeStream(web, 32 * 1024);
  let written = 0;
  const sink = new Writable({
    write(_chunk, _encoding, callback) {
      written += 1;
      // Never call back: the downstream is stalled.
    },
  });
  node.on('error', () => undefined);
  node.pipe(sink);
  await settle();
  // Node 22 fromWeb conversion reads ahead of the readable/writable
  // buffers (measured 7 x 16 KiB chunks at a 32 KiB high-water mark).
  const allowance = 160 * 1024;
  assert.ok(pulled * chunk.length <= allowance, `pulled ${pulled * chunk.length} > allowance ${allowance}`);
  assert.ok(pulled < total, 'web source must not drain into a stalled writer');
  assert.equal(written, 1);
  node.destroy();
  sink.destroy();
});

async function listen(handler: (req: Parameters<typeof sendResponse>[0], res: Parameters<typeof sendResponse>[1]) => void) {
  const server = createServer((req, res) => { void handler(req, res); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

test('sendResponse streams a web body with backpressure and delivers it intact', async () => {
  const chunk = Buffer.alloc(16 * 1024, 7);
  const chunks = 8;
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (pulls > chunks) return controller.close();
      controller.enqueue(chunk);
    },
  });
  const server = await listen(async (req, res) => {
    await sendResponse(req, res, new Response(body, { headers: { 'Content-Type': 'application/octet-stream' } }));
  });
  try {
    const port = (server.address() as { port: number }).port;
    const received = await new Promise<Buffer>((resolve, reject) => {
      const client = request({ host: '127.0.0.1', port, path: '/', agent: false }, (res) => {
        const parts: Buffer[] = [];
        res.on('data', (part: Buffer) => {
          parts.push(part);
          res.pause();
          setTimeout(() => res.resume(), 30);
        });
        res.on('end', () => resolve(Buffer.concat(parts)));
        res.on('error', reject);
      });
      client.on('error', reject);
      client.end();
    });
    assert.equal(received.length, chunk.length * chunks);
    assert.ok(received.every((byte) => byte === 7));
  } finally {
    server.close();
  }
});

test('sendResponse honours the connection-close contract for unread bodies', async () => {
  const server = await listen(async (req, res) => {
    await sendResponse(req, res, new Response('ok'));
  });
  try {
    const port = (server.address() as { port: number }).port;
    const headers = await new Promise<Record<string, string | string[] | undefined>>((resolve, reject) => {
      const client = request({ host: '127.0.0.1', port, path: '/', agent: false }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.headers));
      });
      client.on('error', reject);
      client.end();
    });
    assert.equal(headers['content-length'], undefined);
  } finally {
    server.close();
  }
  await tick();
});
