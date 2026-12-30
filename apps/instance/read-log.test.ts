import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request, type IncomingMessage, type RequestListener } from 'node:http';
import { type AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { readLog, type ReadStart } from './read-log.ts';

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
    res.writeHead(429, { 'Retry-After': '1' }).end('trop');
  });
  assert.equal((await get()).statusCode, 429);
  assert.deepEqual(lines, [{ event: 'pages.read', v: 1, route: 'pages-public-content', source: 'instance', ts: 1798671000.125,
    method: 'GET', page, release: null, visitor: null, status: 429, bytes: 4, seconds: 0.018, complete: true,
    reason: 'visitor_rate', document: false }]);
});
