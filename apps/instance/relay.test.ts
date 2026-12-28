import assert from 'node:assert/strict';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import type { Socket } from 'node:net';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createServer, request, type ClientRequest, type RequestListener, type IncomingMessage, type RequestOptions } from 'node:http';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createRelay, probePath } from './relay.ts';
import { serveWorker } from './worker.ts';

async function setup(t: TestContext, handler: RequestListener, ready = async () => true) {
  const socketPath = '/tmp/' + randomUUID();
  const worker = await serveWorker({ socketPath, service: { handler, ready, stop() {}, async close() {} } });
  const relay = createRelay({ socketPath, connections: 1, bufferKiB: 16 });
  const host = createServer(relay.handler);
  const path = socketPath + '.host';
  await once(host.listen(path), 'listening');
  t.after(async () => {
    host.close();
    host.closeAllConnections();
    await relay.close();
    await worker.close();
  });
  function send(options: RequestOptions = {}) {
    const client = request({ socketPath: path, agent: false, ...options });
    const response = once(client, 'response').then(([res]) => res as IncomingMessage);
    client.on('error', () => {});
    return { client, response };
  }
  async function get(options?: RequestOptions) {
    const { client, response } = send(options);
    client.end();
    return response;
  }
  return { get, send, worker, relay };
}

// A fast worker answers and closes at once. Any later write fails and loses its answer.
test('a request without a body reaches the worker in one write', async t => {
  const { get, relay } = await setup(t, (_, res) => { res.end('ok'); });
  while (!relay.ready()) await delay(20);
  const writes: string[] = [];
  const watch = (message: unknown) => {
    const { socket } = message as { socket: Socket };
    const write = socket._write;
    socket._write = function (chunk, encoding, done) {
      writes.push(String(chunk));
      return write.call(this, chunk, encoding, done);
    };
  };
  subscribe('net.client.socket', watch);
  t.after(() => unsubscribe('net.client.socket', watch));
  for (const method of ['GET', 'HEAD', 'DELETE']) {
    writes.length = 0;
    const res = await get({ method, headers: { Host: 'x', 'X-Forwarded-For': 'client' } });
    res.resume();
    assert.equal(res.statusCode, 200);
    // Leave out the test's own client and the health probe.
    const sent = writes.filter(text => !text.includes('X-Forwarded-For') && !text.includes(probePath));
    assert.deepEqual(sent.map(text => text.split(' ')[0]), [method]);
  }
});

test('HEAD preserves raw fields and range and strips hop and forwarding fields', async t => {
  let seen: IncomingMessage | undefined;
  const { get } = await setup(t, (req, res) => {
    seen = req;
    res.writeHead(206, { 'Content-Length': '12', 'Set-Cookie': ['a=1', 'b=2'],
      Connection: 'secret', secret: 'removed', 'Content-Range': 'bytes 0-11/24' }).end();
  });
  const path = '/a%2fb/../c?q=+%20';
  const res = await get({ method: 'HEAD', path, headers: {
    Host: 'X.Example:8081', Range: 'bytes=0-11', 'X-Test': ['a', 'b'], Connection: 'omit',
    omit: 'x', Forwarded: 'for=evil', 'X-Forwarded-For': 'evil', 'X-Real-IP': 'evil'
  } });
  assert.equal(res.statusCode, 206);
  assert.deepEqual(res.headers['set-cookie'], ['a=1', 'b=2']);
  assert.equal(res.headers.secret, undefined);
  assert.equal(res.headers['content-range'], 'bytes 0-11/24');
  assert.equal(seen?.method, 'HEAD');
  assert.equal(seen.url, path);
  assert.equal(seen.headers.host, 'X.Example:8081');
  assert.equal(seen.headers.range, 'bytes=0-11');
  assert.deepEqual(seen.headersDistinct['x-test'], ['a', 'b']);
  for (const name of ['omit', 'forwarded', 'x-forwarded-for', 'x-real-ip']) assert.equal(seen.headers[name], undefined);
  for await (const _ of res) assert.fail('HEAD body');
});

test('a slow upload streams, excess requests fail immediately and abort reaches worker', async t => {
  const started = Promise.withResolvers<string>();
  const aborted = Promise.withResolvers<void>();
  const { send, get } = await setup(t, req => {
    req.once('data', chunk => started.resolve(chunk.toString()));
    req.once('aborted', () => aborted.resolve());
  });
  const { client, response } = send({ method: 'PUT' });
  client.write('partial');
  assert.equal(await started.promise, 'partial');
  assert.equal((await get()).statusCode, 503);
  client.destroy();
  await assert.rejects(response);
  await aborted.promise;
});

for (const status of [413, 503]) test('early ' + status + ' during upload', async t => {
  const { send } = await setup(t, (req, res) => {
    req.once('data', () => res.writeHead(status).end('refused'));
  });
  const { client, response } = send({ method: 'POST', headers: { 'Content-Length': '1000000', Connection: 'keep-alive' } });
  client.write('first');
  const res = await response;
  assert.equal(res.statusCode, status);
  assert.equal(res.headers.connection, 'close');
  let body = '';
  for await (const part of res) body += part;
  assert.equal(body, 'refused');
  client.destroy();
});

for (const status of [413, 429, 503, 401]) test('late upload write preserves the worker’s ' + status, async t => {
  const sent = Promise.withResolvers<void>();
  let calls = 0;
  const body = status === 503 ? '{"code":"upload_busy"}' : 'refused';
  const { send } = await setup(t, (req, res) => {
    calls++;
    req.once('data', () => {
      req.pause();
      res.once('close', () => sent.resolve());
      res.setHeader('Connection', 'close');
      if (status === 503) res.setHeader('Retry-After', '5');
      res.writeHead(status).end(body);
    });
  });
  const chunked = status === 503 || status === 429;
  const { client, response } = send({ method: 'POST', headers: chunked ? {} : { 'Content-Length': 9 } });
  // Hold the relay's read side until its last write, after the worker has sent the reply.
  const pause = (message: unknown) => {
    const { request: out } = message as { request: ClientRequest };
    if (out.method !== 'POST') return;
    out.once('socket', socket => socket.pause());
    out.once('finish', () => out.socket!.resume());
  };
  subscribe('http.client.request.created', pause);
  t.after(() => unsubscribe('http.client.request.created', pause));
  client.write('first');
  await sent.promise;
  client.end('last');
  const res = await response;
  let received = '';
  for await (const part of res) received += part;
  assert.equal(res.statusCode, status);
  assert.equal(received, body);
  if (status === 503) assert.equal(res.headers['retry-after'], '5');
  assert.equal(calls, 1);
});

for (const reply of [true, false]) test('a trailing empty write after the worker closes ' +
    (reply ? 'preserves its reply' : 'still fails without a reply'), async t => {
  const started = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const { send, get } = await setup(t, (req, res) => {
    if (req.method === 'GET') return res.end();
    started.resolve();
    req.socket.once('close', () => closed.resolve());
    req.resume().once('end', () => {
      if (!reply) return req.socket.destroy();
      res.writeHead(201, { Connection: 'close', Location: '/item' }).end('stored');
    });
  });
  const { client, response } = send({ method: 'POST', headers: { 'Content-Length': 4 } });
  // Hold completion of the body write so end() queues its empty buffer behind it.
  const delayEnd = (message: unknown) => {
    const { request: out } = message as { request: ClientRequest };
    if (out.method !== 'POST') return;
    out.once('socket', socket => {
      socket.pause();
      const write = socket._write;
      socket._write = function (chunk, encoding, done) {
        if (chunk.length !== 4) return write.call(this, chunk, encoding, done);
        write.call(this, chunk, encoding, error => void closed.promise.then(() => done(error)));
      };
    });
    out.once('finish', () => out.socket!.resume());
  };
  subscribe('http.client.request.created', delayEnd);
  t.after(() => unsubscribe('http.client.request.created', delayEnd));
  client.flushHeaders();
  await started.promise;
  client.end('data');
  const res = await response;
  let body = '';
  for await (const part of res) body += part;
  assert.equal(res.statusCode, reply ? 201 : 503);
  assert.equal(res.headers.location, reply ? '/item' : undefined);
  assert.equal(body, reply ? 'stored' : '');
  assert.equal((await get()).statusCode, 200);
});

test('a stalled probe cannot delay traffic or be reached by the public path', async t => {
  const check = Promise.withResolvers<boolean>();
  let checks = 0;
  const { get, relay, worker } = await setup(t, (_, res) => res.end(), () => ++checks === 1 ? Promise.resolve(true) : check.promise);
  for (let i = 0; i < 80 && checks < 2; i++) await delay(25);
  assert.equal(checks, 2);
  assert.equal(relay.ready(), true);
  assert.equal((await get({ path: probePath })).statusCode, 404);
  assert.equal((await get()).statusCode, 200);
  for (let i = 0; i < 80 && relay.ready(); i++) await delay(25);
  assert.equal(relay.ready(), false);
  check.resolve(true);
  for (let i = 0; i < 80 && !relay.ready(); i++) await delay(25);
  assert.equal(relay.ready(), true);
  await worker.close();
  assert.equal((await get()).statusCode, 503);
  for (let i = 0; i < 80 && relay.ready(); i++) await delay(25);
  assert.equal(relay.ready(), false);
});

test('paused download backpressures the writer and streams 128 MiB with bounded buffers', async t => {
  // Compare retained buffers at fixed checkpoints, independent of V8's GC schedule.
  if (!global.gc) {
    execFileSync(process.execPath, ['--expose-gc', '--test-name-pattern=^paused download', fileURLToPath(import.meta.url)],
      { timeout: 5000, env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
    return;
  }
  global.gc();
  const block = Buffer.alloc(64 * 1024, 7);
  let sent = 0;
  const total = 128 * 1024 * 1024;
  const { get } = await setup(t, async (_, res) => {
    while (sent < total) {
      sent += block.length;
      if (!res.write(block)) await once(res, 'drain');
    }
    res.end();
  });
  const baseline = process.memoryUsage().arrayBuffers;
  const res = await get();
  await delay(80);
  assert.ok(sent < total / 4);
  let bytes = 0, peak = 0, checkpoint = 0;
  for await (const chunk of res) {
    bytes += chunk.length;
    if (bytes < checkpoint) continue;
    checkpoint += 8 * 1024 * 1024;
    global.gc();
    for (let i = 0; i < 10 && process.memoryUsage().arrayBuffers - baseline >= 8 * 1024 * 1024; i++) await delay(10);
    peak = Math.max(peak, process.memoryUsage().arrayBuffers - baseline);
  }
  assert.equal(bytes, total);
  assert.ok(peak < 8 * 1024 * 1024, String(peak));
});

test('chunked upload delivers the first part before the last is sent', async t => {
  const first = Promise.withResolvers<void>();
  const { send } = await setup(t, async (req, res) => {
    let body = '';
    for await (const part of req) {
      body += part;
      first.resolve();
    }
    res.end(body);
  });
  const { client, response } = send({ method: 'PATCH' });
  client.write('first');
  await first.promise;
  await delay(30);
  client.end('last');
  let body = '';
  for await (const part of await response) body += part;
  assert.equal(body, 'firstlast');
});

test('a disconnected reader cancels the worker response after upload completion', async t => {
  const closed = Promise.withResolvers<void>();
  const { get } = await setup(t, (_, res) => {
    res.once('close', () => closed.resolve());
    res.write('begin');
  });
  const reader = await get();
  reader.destroy();
  await closed.promise;
});

test('invalid budgets and ambiguous connection fields are refused', async t => {
  for (const [connections, bufferKiB] of [[0, 1], [97, 1], [1, 0], [1, 65]]) {
    assert.throws(() => createRelay({ socketPath: '/unused', connections, bufferKiB }));
  }
  const { get } = await setup(t, (_, res) => res.end());
  assert.equal((await get({ headers: { Connection: 'Host' } })).statusCode, 400);
});
