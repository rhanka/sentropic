// Adapted from packages/pages/tests/stream-bridge.test.ts of rhanka/sentropic (3e678076ec). Its queue
// strategy has no equivalent here: `webBody` queues nothing. Its two stalled-side cases are those below.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Agent, createServer, request, type ClientRequest, type IncomingMessage, type RequestOptions } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { setImmediate as turn, setTimeout as wait } from 'node:timers/promises';
import { send } from '../server/app.ts';
import { StreamedResponse, webBody } from '../server/stream.ts';

const chunk = Buffer.alloc(16 * 1024, 7);

function counted(total: number) {
  const counts = { pulls: 0 };
  const body = webBody((async function* () {
    while (counts.pulls < total) { counts.pulls += 1; yield chunk; }
  })());
  return { counts, body };
}

async function listen(t: TestContext, answer: (req: IncomingMessage) => Response, idleMs?: number) {
  // As in the server, the answer comes after the turn that received the request.
  const server = createServer((req, res) => { setImmediate(() => { void send(req, res, answer(req), idleMs); }); });
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const { port } = server.address() as AddressInfo;
  return (options: RequestOptions = {}) => request({ host: '127.0.0.1', port, agent: false, ...options }).on('error', () => undefined);
}
const answered = async (req: ClientRequest) => (await once(req, 'response') as [IncomingMessage])[0];

test('a body nobody reads is not pulled, and one read pulls one chunk', async () => {
  const { counts, body } = counted(64);
  await turn();
  assert.equal(counts.pulls, 0);
  const reader = body.getReader();
  await reader.read();
  await turn();
  assert.equal(counts.pulls, 1);
  await reader.cancel();
});

test('a stalled client stops the pulls, then receives the 32 MiB intact', async (t) => {
  const { counts, body } = counted(2048);
  const res = await answered((await listen(t, () => new StreamedResponse(body)))().end());
  await wait(200);
  const from = counts.pulls;
  await wait(400);
  assert.ok(counts.pulls - from <= 2, `pulls kept growing while the client was stalled: ${from} -> ${counts.pulls}`);
  assert.ok(counts.pulls < 2048, `${counts.pulls} chunks pulled for a stalled client`);
  let length = 0;
  for await (const part of res) {
    assert.ok((part as Buffer).every((byte) => byte === 7));
    length += part.length;
  }
  assert.deepEqual([length, counts.pulls], [2048 * chunk.length, 2048]);
});

test('an answer to an unread request body or a 413 closes the connection', async (t) => {
  const call = await listen(t, (req) => new StreamedResponse(counted(1).body, { status: req.url === '/too-large' ? 413 : 200 }));
  const upload = call({ method: 'POST', headers: { 'Content-Length': 1024 * 1024 } });
  upload.write(chunk);
  const unread = await answered(upload);
  assert.equal(unread.headers.connection, 'close');
  upload.destroy();
  const refused = await answered(call({ path: '/too-large' }).end());
  assert.deepEqual([refused.statusCode, refused.headers.connection], [413, 'close']);
});

test('a complete answer leaves no guard on a connection kept alive', async (t) => {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  const call = await listen(t, () => new StreamedResponse(counted(2).body), 100);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const free = once(agent, 'free');
  assert.equal((await (await answered(call({ agent }).end())).toArray()).length > 0, true);
  await free;
  t.mock.timers.tick(300);
  const again = call({ agent }).end();
  assert.equal((await answered(again)).statusCode, 200);
  assert.equal(again.reusedSocket, true);
});
