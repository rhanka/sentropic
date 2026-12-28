import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { html, KiB, MiB, rawFixture, releaseId, sha256, tag, tagged } from './fixtures/counting-store.ts';

const damage = (bytes: Buffer) => { const copy = Buffer.from(bytes); copy[copy.length - 1] ^= 1; return copy; };
const settle = async (turns = 20) => { for (let i = 0; i < turns; i++) await new Promise(setImmediate); };

/** Reads an answer as a browser does and keeps only its size, its digest and how it ended. */
async function read(response: Response, onChunk?: (bytes: number) => void) {
  const hash = createHash('sha256');
  let length = 0;
  let complete = true;
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      hash.update(chunk);
      length += chunk.byteLength;
      onChunk?.(chunk.byteLength);
    }
  } catch { complete = false; }
  return { length, complete, digest: hash.digest('hex') };
}

test('memory and work of one event-loop turn stay bounded and equal for 1, 8 and 32 MiB', async (t) => {
  const rows = [];
  for (const size of [1, 8, 32]) {
    const file = html(size * MiB);
    const f = rawFixture([file]);
    let accepted = 0;
    let held = 0;
    f.hooks.onTake = () => { held = Math.max(held, f.counts.taken - accepted); };
    const received = await read(await f.get('/index.html'), (bytes) => { accepted += bytes; });
    assert.deepEqual([received.complete, received.digest], [true, tagged(file.bytes)]);
    rows.push({ size, heldKiB: held / KiB, turnKiB: f.counts.maxTurn / KiB, wholeReads: f.wholeReads() });
    assert.equal(f.counts.open, 0);
  }
  t.diagnostic(JSON.stringify(rows));
  for (const row of rows) {
    assert.ok(row.heldKiB <= 512 && row.turnKiB <= 128 && row.wholeReads === 0, JSON.stringify(rows));
    assert.deepEqual({ ...row, size: 1 }, rows[0]);
  }
});

test('the second opening of a release sends the same bytes', async () => {
  const file = html(MiB);
  const f = rawFixture([file]);
  for (let i = 0; i < 2; i++) assert.equal((await read(await f.get('/index.html'))).digest, tagged(file.bytes));
  assert.equal(f.wholeReads(), 0);
});

test('the v1 GET and HEAD keep the UTF-8 header even with a conflicting author charset', async () => {
  const start = '<!doctype html><html lang="fr"><head>';
  const policy = '<meta http-equiv="Content-Security-Policy" content="script-src \'none\'">';
  const meta = '<meta charset="iso-2022-jp">';
  const tail = policy.padEnd(1024 - start.length - meta.length) + meta + '</head><p>Café 🌍</p>';
  const path = '/index.html';
  const f = rawFixture([{ path: path.slice(1), mimeType: 'text/html', bytes: Buffer.from(start + tail) }], { commentsEnabled: true });
  const get = await f.get(path);
  const head = await f.get(path, { method: 'HEAD' });
  assert.equal(get.status, 200);
  assert.equal(head.status, 200);
  assert.equal(get.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(head.headers.get('content-type'), get.headers.get('content-type'));
  assert.deepEqual(Buffer.from(await get.arrayBuffer()), Buffer.from(start + tag + tail));
});

test('a reader who stops reading stops S3, and one who leaves closes it', async () => {
  const f = rawFixture([html(8 * MiB)]);
  const paused = await f.get('/index.html');
  await settle();
  assert.ok(f.counts.taken <= 512 * KiB, `${f.counts.taken} bytes taken for a reader who reads nothing`);
  await paused.body!.cancel();
  assert.equal(f.counts.open, 0, 'left before the first byte');
  for (let i = 0; i < 60; i++) {
    const reader = (await f.get('/index.html')).body!.getReader();
    if (i % 2) await reader.read();
    await reader.cancel();
  }
  await settle();
  assert.deepEqual([f.counts.opened, f.counts.open], [61, 0]);
});

test('a damaged object never gives a complete answer', async () => {
  const damages = {
    digest: damage,
    short: (bytes: Buffer) => bytes.subarray(0, bytes.length - 1),
    long: (bytes: Buffer) => Buffer.concat([bytes, Buffer.from('x')]),
  };
  for (const [name, change] of Object.entries(damages)) {
    const file = html(MiB, change);
    const f = rawFixture([file]);
    const response = await f.get('/index.html');
    assert.equal(response.status, 200, name);
    const received = await read(response);
    assert.equal(received.complete, false, name);
    assert.ok(received.length < file.bytes.length, `${name}: ${received.length} bytes sent`);
    assert.equal(f.counts.open, 0, name);
  }
});

test('a right withdrawn while S3 opens answers 404 and closes S3 unread', async () => {
  const f = rawFixture([html(MiB)]);
  f.hooks.onOpen = f.withdraw;
  assert.equal((await f.get('/index.html')).status, 404);
  assert.deepEqual([f.counts.opened, f.counts.open], [1, 0]);
  assert.ok(f.counts.taken <= 64 * KiB, `${f.counts.taken} bytes taken after a refusal`);
});

test('a right withdrawn during a download cuts it at the next check', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  for (const change of ['withdraw', 'unshare', 'takeDown'] as const) {
    const f = rawFixture([html(8 * MiB)]);
    let sent = 0;
    const received = await read(await f.get('/index.html'), (bytes) => {
      sent += bytes;
      if (sent === bytes) f[change]();
      // The clock reaches the next check once a mebibyte has left.
      if (sent >= MiB && sent - bytes < MiB) t.mock.timers.tick(30_000);
    });
    assert.equal(received.complete, false, change);
    assert.ok(received.length >= MiB && received.length <= MiB + 256 * KiB, `${change}: ${received.length} bytes sent`);
    assert.equal(f.counts.open, 0, change);
  }
});

test('a download outlives its grant, the session and a new release, as before', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_800_000_000_000 });
  const file = html(8 * MiB);
  const f = rawFixture([file]);
  const response = await f.get('/index.html');
  f.republish();
  // The clock passes the 55 s of the grant, then 128 times 31 s.
  const received = await read(response, () => t.mock.timers.tick(31_000));
  assert.deepEqual([received.complete, received.digest], [true, tagged(file.bytes)]);
  // The raw host has no session: none is looked up, at the opening or later.
  assert.ok(f.queries.length > 10 && !f.queries.some((sql) => sql.includes('reader_sessions')));
  f.republish(releaseId);
  assert.equal((await f.get('/index.html')).status, 404, 'the expired grant opens nothing');
});

test('an S3 failure answers 503, a missing object 404, and neither leaves a body open', async () => {
  const file = html(MiB);
  const f = rawFixture([file]);
  f.hooks.fail = Object.assign(new Error('storage detail'), { name: 'TimeoutError' });
  const failed = await f.get('/index.html');
  assert.deepEqual([failed.status, await failed.json()], [503, { code: 'storage_unavailable' }]);
  f.hooks.fail = Object.assign(new Error('missing'), { name: 'NoSuchKey' });
  assert.equal((await f.get('/index.html')).status, 404);
  assert.equal((await f.get('/absent.html')).status, 404);
  assert.equal(f.counts.open, 0);
});

test('a failure before the first byte still has a status, and the next opening works', async () => {
  const file = html(MiB);
  const f = rawFixture([file], { sourceMs: 300 });
  f.hooks.failRead = new Error('storage detail');
  assert.equal((await f.get('/index.html')).status, 503);
  f.hooks.failRead = undefined;
  f.hooks.stall = true;
  assert.equal((await f.get('/index.html')).status, 503, 'S3 sends nothing');
  f.hooks.stall = false;
  assert.equal(f.counts.open, 0);
  assert.equal((await read(await f.get('/index.html'))).digest, tagged(file.bytes));
  // A small damaged file is known as such before the first byte: an error, as when it was read whole.
  const small = rawFixture([html(32 * KiB, damage)]);
  assert.deepEqual([(await small.get('/index.html')).status, small.counts.open], [500, 0]);
});

test('a failure of the router after S3 opened closes it once', async () => {
  const f = rawFixture([html(MiB)]);
  const { raw } = f.reader;
  f.reader.raw = async (...input) => {
    const result = await raw(...input);
    return result && { ...result, headers: { 'not a header': '' } };
  };
  assert.equal((await f.get('/index.html')).status, 500);
  assert.deepEqual([f.counts.opened, f.counts.open], [1, 0]);
});

test('HEAD reads no byte and keeps the headers of the page', async () => {
  const f = rawFixture([html(MiB)]);
  const head = await f.get('/index.html', { method: 'HEAD' });
  const page = await f.get('/index.html');
  assert.deepEqual([head.status, [...head.headers]], [200, [...page.headers]]);
  assert.equal(head.headers.get('content-length'), null);
  await page.body!.cancel();
  const before = f.counts.taken;
  assert.equal((await f.get('/index.html', { method: 'HEAD' })).body, null);
  assert.equal((await f.get('/index.html', { method: 'HEAD', range: 'bytes=0-99' })).body, null);
  await settle();
  assert.deepEqual([f.counts.open, f.counts.taken], [0, before]);
});

test('a range of a page goes to S3 as a range and carries no tag', async () => {
  const file = html(8 * MiB);
  const f = rawFixture([file]);
  const response = await f.get('/index.html', { range: 'bytes=100-300' });
  assert.deepEqual([response.status, response.headers.get('content-range')], [206, `bytes 100-300/${8 * MiB}`]);
  assert.equal((await read(response)).digest, sha256(file.bytes.subarray(100, 301)));
  assert.deepEqual([f.counts.ranges, f.counts.taken], [['bytes=100-300'], 201]);
});

test('a range is checked by its length, not by the digest of the whole file', async () => {
  const range = `bytes=${MiB - 100}-${MiB - 1}`;
  const altered = rawFixture([html(MiB, damage)]);
  assert.deepEqual(await read(await altered.get('/index.html', { range })).then(({ length, complete }) => [length, complete]), [100, true]);
  const short = rawFixture([html(MiB, (bytes) => bytes.subarray(0, MiB - 50))]);
  const received = await short.get('/index.html', { range });
  assert.equal(received.status === 206 ? (await read(received)).complete : false, false);
  assert.equal(short.counts.open, 0);
});

test('a file that is not a page keeps its bytes and its length', async () => {
  const f = rawFixture([{ path: 'data.json', mimeType: 'application/json', bytes: Buffer.alloc(2 * MiB, '[]') }]);
  const response = await f.get('/data.json');
  assert.equal(response.headers.get('content-length'), String(2 * MiB));
  assert.equal((await read(response)).digest, sha256(Buffer.alloc(2 * MiB, '[]')));
  assert.equal(f.wholeReads(), 0);
});

test('a right withdrawn while the first chunk of S3 is awaited answers 404 and sends nothing', async () => {
  for (const change of ['withdraw', 'unshare', 'takeDown', 'republish'] as const) {
    const f = rawFixture([html(MiB)]);
    let send!: () => void;
    f.hooks.gateRead = new Promise((resolve) => { send = resolve; });
    const answer = f.get('/index.html');
    await settle(100);
    assert.deepEqual([f.counts.open, f.counts.taken], [1, 0], change);
    f[change]();
    send();
    const refused = await answer;
    assert.deepEqual([refused.status, await refused.json(), f.counts.open], [404, { code: 'not_found' }, 0], change);
  }
});

test('an empty page is its tag alone, and another empty file is empty', async () => {
  const empty = Buffer.alloc(0);
  const f = rawFixture([{ path: 'index.html', mimeType: 'text/html', bytes: empty }, { path: 'empty.txt', mimeType: 'text/plain', bytes: empty }]);
  const page = await f.get('/index.html');
  assert.deepEqual([page.status, page.headers.get('content-length'), await page.text()], [200, null, tag]);
  const file = await f.get('/empty.txt');
  assert.deepEqual([file.status, file.headers.get('content-length'), await file.text()], [200, '0', '']);
  assert.equal(f.counts.open, 0);
});
