import assert from 'node:assert/strict';
import { createServer, request, type IncomingMessage } from 'node:http';
import { Readable, Writable } from 'node:stream';
import { test } from 'node:test';
import { byteCountedQueuingStrategy, nodeToWebStream, sendResponse, webToNodeStream } from '../server/stream-bridge.ts';

const settle = () => new Promise((resolve) => setTimeout(resolve, 120));
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('byte-counted strategy measures bytes, not chunks', () => {
  const strategy = byteCountedQueuingStrategy(64 * 1024);
  assert.equal(strategy.size(new Uint8Array(10)), 10);
  assert.equal(strategy.size(new Uint8Array(0)), 0);
  assert.equal(strategy.highWaterMark, 64 * 1024);
});

test('the web queue honours the byte high-water mark instead of the chunk count', async () => {
  const chunk = Buffer.alloc(16 * 1024, 3);
  const highWaterMark = 1024 * 1024;
  const total = 256;
  let pushed = 0;
  const source = new Readable({
    read() {
      if (pushed >= total) return this.push(null);
      pushed += 1;
      this.push(chunk);
    },
  });
  const web = nodeToWebStream(source, highWaterMark);
  // No reader is attached: the queue alone must accept the byte budget. A
  // chunk-counted strategy (Node's fallback highWaterMark: 1) stops after the
  // first chunk, so 64 chunks is only reachable when the strategy applies.
  const expected = highWaterMark / chunk.length;
  await settle();
  assert.ok(pushed >= expected, `queue accepted ${pushed} chunks, expected at least ${expected} (${highWaterMark} bytes)`);
  assert.ok(pushed < total, 'the queue must stay bounded by the high-water mark');
  await web.cancel();
  source.destroy();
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
  // 8 x 16 KiB chunks) and then fills the 32 KiB byte budget; the bound is
  // that read-ahead plus headroom, still far below the 1 MiB total.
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

test('sendResponse streams a multi-megabyte body with backpressure and delivers it intact', async () => {
  const chunk = Buffer.alloc(16 * 1024, 7);
  // 32 MiB: far beyond the Node pipeline buffers and the loopback kernel
  // buffers, so a stalled client must throttle the pull loop.
  const chunks = 2048;
  let pulls = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulls >= chunks) return controller.close();
      pulls += 1;
      controller.enqueue(chunk);
    },
  });
  const server = await listen(async (req, res) => {
    await sendResponse(req, res, new Response(body, { headers: { 'Content-Type': 'application/octet-stream' } }));
  });
  try {
    const port = (server.address() as { port: number }).port;
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const client = request({ host: '127.0.0.1', port, path: '/', agent: false }, resolve);
      client.on('error', reject);
      client.end();
    });
    // The client never reads: the socket buffers fill and the pull loop must
    // stop instead of materializing the whole body.
    await wait(200);
    const stalledFrom = pulls;
    await wait(400);
    const stalledTo = pulls;
    // Measured on this stack: the loop plateaus at ~275 chunks (4.3 MiB) in
    // kernel socket buffers, far below the 32 MiB body.
    assert.ok(stalledTo - stalledFrom <= 2, `pulls kept growing while the client was stalled: ${stalledFrom} -> ${stalledTo}`);
    assert.ok(stalledTo <= chunks / 4,
      `stalled client still pulled ${stalledTo} chunks (${stalledTo * chunk.length} bytes) out of ${chunks * chunk.length}`);
    const parts: Buffer[] = [];
    response.on('data', (part: Buffer) => parts.push(part));
    response.on('error', () => undefined);
    await new Promise<void>((resolve) => response.on('end', resolve));
    const received = Buffer.concat(parts);
    assert.equal(received.length, chunk.length * chunks);
    assert.ok(received.every((byte) => byte === 7), 'delivered bytes must match the streamed body');
    assert.ok(pulls >= chunks, `full delivery requires every chunk to be pulled (${pulls} < ${chunks})`);
  } finally {
    server.close();
  }
});

test('sendResponse closes the connection for unread request bodies and 413 responses', async () => {
  const server = await listen(async (req, res) => {
    if (req.url === '/too-large') {
      await sendResponse(req, res, new Response('too large', { status: 413 }));
      return;
    }
    // The handler answers without draining req: the body is still in flight.
    await sendResponse(req, res, new Response('ok'));
  });
  try {
    const port = (server.address() as { port: number }).port;
    const unread = await new Promise<{ connection?: string }>((resolve, reject) => {
      const client = request({ host: '127.0.0.1', port, path: '/upload', method: 'POST', agent: false,
        headers: { 'Content-Length': String(1024 * 1024) } }, (res) => {
        res.on('error', () => undefined);
        resolve({ connection: res.headers.connection });
        client.destroy();
      });
      client.on('error', () => undefined);
      client.on('close', () => reject(new Error('socket closed before the unread-body response headers')));
      client.write(Buffer.alloc(16 * 1024, 3));
    });
    assert.equal(unread.connection, 'close');

    const rejected = await new Promise<{ connection?: string; status?: number }>((resolve, reject) => {
      const client = request({ host: '127.0.0.1', port, path: '/too-large', agent: false }, (res) => {
        resolve({ connection: res.headers.connection, status: res.statusCode });
        client.destroy();
      });
      client.on('error', () => undefined);
      client.on('close', () => reject(new Error('socket closed before the 413 response headers')));
      client.end();
    });
    assert.equal(rejected.status, 413);
    assert.equal(rejected.connection, 'close');
  } finally {
    server.close();
  }
});
