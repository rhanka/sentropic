import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request, type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { noteRead, readLog, type ReadStart } from './read-log.ts';

const page = randomUUID();
const start: ReadStart = { method: 'GET', page, visitor: null, document: true };

function memory() {
  const lines: Record<string, unknown>[] = [];
  const sink = new Writable({ write(chunk, _, done) { lines.push(JSON.parse(String(chunk))); done(); } });
  return { lines, sink };
}

async function listen(t: TestContext, handler: RequestListener) {
  const server = createServer(handler);
  await once(server.listen(0, '127.0.0.1'), 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const { port } = server.address() as AddressInfo;
  async function get(method = 'GET') {
    const client = request({ port, method, agent: false, headers: { 'User-Agent': 'secret-agent' } }).end();
    const [res] = await once(client, 'response') as [IncomingMessage];
    await res.resume().toArray();
    return res;
  }
  return { port, get };
}

test('one line has the exact fields, and nothing of the request that is not in the schema', async t => {
  const { lines, sink } = memory();
  const mono = [1000, 1018.4];
  const log = readLog(sink, () => 1798671000125, () => mono.shift()!);
  const { get } = await listen(t, (_, res) => {
    log.begin(res, { ...start, visitor: '203.0.113.7' }).refuse('visitor_rate');
    noteRead(res, { bytes: 4 });
    res.writeHead(429, { 'Retry-After': '1' }).end('trop');
  });
  assert.equal((await get()).statusCode, 429);
  assert.deepEqual(lines, [{ event: 'pages.read', v: 1, route: 'pages-public-content', source: 'instance', ts: 1798671000.125,
    method: 'GET', page, release: null, visitor: null, status: 429, bytes: 4, seconds: 0.018, complete: true,
    reason: 'visitor_rate', document: false }]);
});

test('the reason follows the status, HEAD has no bytes, and unknown values become null or OTHER', async t => {
  const { lines, sink } = memory();
  const log = readLog(sink);
  let status = 200;
  const visitor = 'ab'.repeat(16);
  const { get } = await listen(t, (req, res) => {
    log.begin(res, { method: req.method, page: 'not/a/page', visitor, document: true });
    res.writeHead(status).end('body');
  });
  for (const [code, reason] of [[200, 'ok'], [302, 'redirect'], [404, 'unavailable_page'], [416, 'refused'], [503, 'unavailable']] as const) {
    status = code;
    await get();
    const { status: seen, reason: why, page, visitor: who, document } = lines.at(-1)!;
    assert.deepEqual([seen, why, page, who, document], [code, reason, null, visitor, false]);
  }
  status = 200;
  await get('HEAD');
  assert.deepEqual([lines.at(-1)!.method, lines.at(-1)!.bytes], ['HEAD', 0]);
  await get('DELETE');
  assert.equal(lines.at(-1)!.method, 'OTHER');
  assert.equal(lines.length, 7);
});

test('a visitor who leaves gives one aborted line for each request, even one still in the queue', async t => {
  const { lines, sink } = memory();
  const log = readLog(sink);
  const both = Promise.withResolvers<void>();
  let calls = 0;
  const { port } = await listen(t, (_, res) => {
    const entry = log.begin(res, start);
    if (++calls === 1) return;
    entry.refuse('busy');
    both.resolve();
  });
  const client = connect(port, '127.0.0.1');
  const call = 'GET / HTTP/1.1\r\nHost: x\r\n\r\n';
  client.write(call + call);
  await both.promise;
  client.destroy();
  while (lines.length < 2) await new Promise(setImmediate);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(lines.map(({ status, complete, reason }) => [status, complete, reason]).sort(),
    [[0, false, 'aborted'], [0, false, 'busy']]);
});

test('a blocked sink keeps a bounded queue with one listener, then reports the exact loss', async t => {
  const written: string[] = [];
  let release: (() => void) | undefined;
  const sink = new Writable({ highWaterMark: 1, write(chunk, _, done) { written.push(String(chunk)); release = done; } });
  const log = readLog(sink);
  const { get } = await listen(t, (_, res: ServerResponse) => { log.begin(res, start); res.end(); });
  for (let i = 0; i < 1030; i++) await get();
  assert.equal(written.length, 1);
  assert.equal(sink.listenerCount('drain'), 1);
  while (release) {
    const next = release;
    release = undefined;
    next();
    await new Promise(setImmediate);
  }
  const lines = written.map(line => JSON.parse(line));
  assert.equal(lines.filter(({ event }) => event === 'pages.read').length, 1025);
  const { ts, ...loss } = lines.at(-1);
  assert.equal(typeof ts, 'number');
  assert.deepEqual(loss, { event: 'pages.read.lost', v: 1, source: 'instance', lost: 5 });
});

test('a sink that fails ends the log and nothing else', async t => {
  const told = t.mock.method(console, 'error', () => {});
  let writes = 0;
  const sink = new Writable({ write(_, __, done) { writes += 1; done(Error('closed')); } });
  const log = readLog(sink);
  const { get } = await listen(t, (_, res) => { log.begin(res, start); res.end(); });
  for (let i = 0; i < 3; i++) assert.equal((await get()).statusCode, 200);
  assert.equal(writes, 1);
  assert.deepEqual(told.mock.calls.map(call => call.arguments), [['instance: access log closed']]);
});
