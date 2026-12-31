import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer, request, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { S3Client } from '@aws-sdk/client-s3';
import { createS3BlobStore } from '@sentropic/artifacts/adapters/s3';
import { failureLine, send } from '../server/app.ts';
import { readerRequestHandler } from '../server/v1/artifacts.ts';
import { html, KiB, manyFiles, MiB, rawFixture, served, sha256, tagged, type StoredFile } from './fixtures/counting-store.ts';

type Fixture = ReturnType<typeof rawFixture>;

/** The reader behind a real HTTP server and the server's own `send`. */
async function listen(t: TestContext, f: Fixture, { idleMs, sourceMs }: { idleMs?: number; sourceMs?: number } = {}) {
  const lines: string[] = [];
  let left = 0;
  const server = createServer((req, res) => {
    res.once('close', () => { if (!res.writableFinished) left += 1; });
    f.route(req, req.url!).then((response) => send(req, res, response, idleMs, sourceMs))
      .catch((error) => { lines.push(failureLine(error, 'Pages response failed')); res.destroy(); });
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const { port } = server.address() as AddressInfo;
  const call = (path = '/index.html', headers: Record<string, string> = {}, method = 'GET') => {
    const req = request({ port, path, method, agent: false, headers: { cookie: f.cookie, 'sec-fetch-dest': 'iframe', ...headers } });
    req.on('error', () => undefined).end();
    return req;
  };
  const open = async (path?: string, headers?: Record<string, string>, method?: string) => {
    const [res] = await once(call(path, headers, method), 'response') as [IncomingMessage];
    return res.on('error', () => undefined);
  };
  return { call, open, lines, left: () => left };
}

/** The production connections of the reader client against a local S3 that sends `files` at the speed it is read. */
async function httpS3(t: TestContext, files: StoredFile[], requestTimeout: number) {
  const hooks: { silent?: boolean; stopAt?: number; gate?: Promise<void> } = {};
  const counts = { opened: 0, open: 0, peak: 0 };
  const server = createServer(async (req, res) => {
    if (hooks.silent) return;
    const file = files.find(({ bytes }) => req.url!.includes(sha256(bytes)))!;
    counts.opened += 1;
    counts.open += 1;
    counts.peak = Math.max(counts.peak, counts.open);
    res.once('close', () => { counts.open -= 1; });
    await hooks.gate;
    res.writeHead(200, { 'Content-Length': file.bytes.length });
    let at = 0;
    new Readable({ read() {
      if (at === hooks.stopAt) return;
      const part = file.bytes.subarray(at, at + 64 * KiB);
      at += part.length;
      this.push(part.length ? part : null);
    } }).pipe(res);
  });
  t.after(() => { server.close(); server.closeAllConnections(); });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const client = new S3Client({ endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, region: 'test',
    forcePathStyle: true, credentials: { accessKeyId: 'reader', secretAccessKey: 'reader' },
    requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED',
    requestHandler: readerRequestHandler(requestTimeout) });
  t.after(() => client.destroy());
  return { hooks, counts, blobs: createS3BlobStore({ client, bucket: 'pages' }) };
}

async function until(done: () => boolean, what: string) {
  for (let i = 0; i < 1000 && !done(); i++) await wait(5);
  assert.ok(done(), what);
}

test('over HTTP the page is whole and chunked; a reader who stops or leaves stops or closes S3', async (t) => {
  const page = html(32 * MiB);
  const data: StoredFile = { path: 'data.json', mimeType: 'application/json', bytes: Buffer.alloc(MiB, '[]') };
  const f = rawFixture([page, data]);
  const server = await listen(t, f);
  const whole = await server.open();
  assert.deepEqual([whole.headers['content-length'], whole.headers['transfer-encoding']], [undefined, 'chunked']);
  const hash = createHash('sha256');
  for await (const chunk of whole) hash.update(chunk);
  assert.deepEqual([whole.complete, hash.digest('hex')], [true, tagged(page.bytes)]);
  const other = await server.open('/data.json');
  assert.equal(other.headers['content-length'], String(MiB));
  assert.equal(sha256(...await other.toArray()), sha256(data.bytes));

  const before = f.counts.taken;
  const paused = await server.open();
  let last = -1;
  let same = 0;
  // Nobody reads: the socket buffers of the system fill, then S3 is no longer read.
  await until(() => {
    same = f.counts.taken === last ? same + 1 : 0;
    last = f.counts.taken;
    return same >= 40;
  }, 'S3 is still read for a reader who reads nothing');
  t.diagnostic(`${(last - before) / KiB} KiB taken for a reader who reads nothing`);
  assert.ok(last - before < 24 * MiB, `${last - before} bytes taken for a reader who reads nothing`);
  assert.equal(f.counts.open, 1);
  paused.destroy();
  await until(() => f.counts.open === 0, 'S3 stays open after the reader left');

  for (let i = 0; i < 60; i++) {
    const aborted = await server.open();
    if (i % 2) await once(aborted, 'readable');
    aborted.destroy();
  }
  await until(() => server.left() === 61 && f.counts.open === 0, `${f.counts.open} S3 bodies open after 60 aborted downloads`);
  assert.deepEqual(server.lines, []);
});

test('a reader who leaves while S3 opens closes it', async (t) => {
  const f = rawFixture([html(MiB)]);
  const server = await listen(t, f);
  let release!: () => void;
  f.hooks.gate = new Promise((resolve) => { release = resolve; });
  const req = server.call();
  await until(() => f.counts.ranges.length === 1, 'S3 was not asked');
  req.destroy();
  await until(() => server.left() === 1, 'the server did not see the reader leave');
  release();
  await until(() => f.counts.opened === 1 && f.counts.open === 0, 'S3 stays open for a reader who left');
  assert.ok(f.counts.taken <= 256 * KiB, `${f.counts.taken} bytes taken for a reader who left`);
  assert.deepEqual(server.lines, []);
});

test('a damaged file cuts the connection and leaves one line, without address or user', async (t) => {
  const server = await listen(t, rawFixture([html(MiB, (bytes) => Buffer.concat([bytes.subarray(1), bytes.subarray(0, 1)]))]));
  const res = await server.open();
  const closed = new Promise((resolve) => { res.once('close', resolve); });
  res.resume();
  await closed;
  assert.equal(res.complete, false);
  assert.deepEqual(server.lines, ['Pages download cut: a stored file does not match its digest']);
});

test('a digest mismatch cuts gzip before the trailer', async (t) => {
  const page = html(MiB, bytes => Buffer.concat([bytes.subarray(1), bytes.subarray(0, 1)]));
  const server = await listen(t, rawFixture([page]));
  const res = await server.open('/index.html', { 'Accept-Encoding': 'gzip' });
  assert.equal(res.headers['content-encoding'], 'gzip');
  const received: Buffer[] = [];
  res.on('data', chunk => received.push(chunk));
  await new Promise(resolve => res.once('close', resolve));
  assert.equal(res.complete, false);
  assert.throws(() => gunzipSync(Buffer.concat(received)));
  assert.deepEqual(server.lines, ['Pages download cut: a stored file does not match its digest']);
});

test('the inactivity guard cuts a reader who takes nothing, closes S3 and logs nothing', async (t) => {
  const f = rawFixture([html(32 * MiB)]);
  const server = await listen(t, f, { idleMs: 300 });
  const res = await server.open();
  await until(() => server.left() === 1 && f.counts.open === 0, 'S3 stays open for a reader who takes nothing');
  assert.deepEqual(server.lines, []);
  res.destroy();
});

test('with the production S3 connections, a slow reader gets the whole page', async (t) => {
  const page = html(32 * MiB);
  const s3 = await httpS3(t, [page], 300);
  const server = await listen(t, rawFixture([page], { blobs: s3.blobs }), { idleMs: 1500, sourceMs: 300 });
  const res = await server.open();
  // Three times the requestTimeout of the client, and the limit of a silent S3, without reading S3.
  await wait(900);
  assert.equal(s3.counts.open, 1);
  const hash = createHash('sha256');
  let length = 0;
  for await (const chunk of res) {
    hash.update(chunk);
    // One mebibyte each 60 ms: steady progress for longer than the guard.
    if (Math.floor((length + chunk.length) / MiB) > Math.floor(length / MiB)) await wait(60);
    length += chunk.length;
  }
  assert.deepEqual([res.complete, hash.digest('hex')], [true, tagged(page.bytes)]);
  await until(() => s3.counts.open === 0, 'S3 stays open after a complete download');
});

test('with the production S3 connections, a silent S3 is cut and its connection freed', async (t) => {
  const page = html(8 * MiB);
  const s3 = await httpS3(t, [page], 300);
  const server = await listen(t, rawFixture([page], { blobs: s3.blobs }), { sourceMs: 300 });
  s3.hooks.stopAt = MiB;
  const res = await server.open();
  const closed = new Promise((resolve) => { res.once('close', resolve); });
  res.resume();
  await until(() => server.left() === 1, 'a silent S3 is not cut');
  await closed;
  assert.equal(res.complete, false);
  await until(() => s3.counts.open === 0, 'the connection of a silent S3 stays open');
  assert.deepEqual(server.lines, ['Pages download cut: S3 sent nothing for too long']);
  s3.hooks.silent = true;
  assert.equal((await server.open()).statusCode, 503, 'S3 never answers');
});

test('with the production S3 connections, a page of 120 files opened twice at once gets every file', async (t) => {
  const files = manyFiles();
  const s3 = await httpS3(t, files, 5000);
  let answer!: () => void;
  s3.hooks.gate = new Promise((resolve) => { answer = resolve; });
  const server = await listen(t, rawFixture(files, { blobs: s3.blobs, commentsEnabled: false, downloads: { perAccount: 40 } }));
  const answers = [...files, ...files].map(async (file) => {
    const res = await server.open(`/${file.path}`);
    return res.statusCode === 200 && served(file).equals(Buffer.concat(await res.toArray()));
  });
  // S3 answers nobody until the places are taken and the other requests have come.
  await until(() => s3.counts.open === 40, 'fewer than 40 files are asked from S3 at once');
  await wait(200);
  answer();
  const whole = await Promise.all(answers);
  t.diagnostic(`${whole.filter((ok) => !ok).length} of 240 files missing, ${s3.counts.peak} S3 connections in use at most`);
  assert.ok(whole.every(Boolean));
  assert.equal(s3.counts.peak, 40, 'the places, not the pool of 50, are the limit');
});

test('over HTTP, a client who leaves the queue frees it', async (t) => {
  const f = rawFixture([html(32 * MiB)], { downloads: { max: 1, queue: 1 } });
  const server = await listen(t, f);
  const held = await server.open();
  const gone = server.call();
  await until(() => f.queries.length >= 3, 'the second request did not arrive');
  await wait(50);
  gone.destroy();
  await until(() => server.left() === 1, 'the server did not see the client leave');
  const next = once(server.call(), 'response') as Promise<[IncomingMessage]>;
  await wait(50);
  held.destroy();
  const [served] = await next;
  assert.deepEqual([served.statusCode, f.counts.opened], [200, 2]);
  served.on('error', () => undefined).destroy();
  await until(() => f.counts.open === 0, 'S3 stays open');
});

test('a client who leaves while the first chunk of S3 is awaited closes S3 at once', async (t) => {
  for (const size of [MiB, 64 * KiB]) {
    const f = rawFixture([html(size)]);
    f.hooks.stall = true;
    const server = await listen(t, f);
    const req = server.call();
    await until(() => f.counts.open === 1, 'S3 was not opened');
    req.destroy();
    await until(() => server.left() === 1 && f.counts.open === 0, `${size}: S3 stays open for a client who left`);
    assert.deepEqual(server.lines, []);
  }
});

test('a database failure during a download cuts it, frees S3 and leaves the server up', async (t) => {
  const page = html(32 * MiB);
  const f = rawFixture([page]);
  const server = await listen(t, f);
  const res = await server.open();
  const closed = new Promise((resolve) => { res.once('close', resolve); });
  await wait(100);
  f.hooks.failQuery = Object.assign(new Error('terminating connection'), { code: '57P01' });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 31_000 });
  res.resume();
  await closed;
  t.mock.timers.reset();
  assert.equal(res.complete, false);
  assert.equal(f.hooks.failQuery, undefined, 'the rights were not checked');
  await until(() => f.counts.open === 0, 'S3 stays open after a database failure');
  assert.deepEqual(server.lines, ['Pages response failed']);
  const next = await server.open();
  assert.equal(next.statusCode, 200);
  next.destroy();
});

test('30 pictures of 1 MiB for one account are served although nobody reads them', async (t) => {
  // More than the 10 places of an account: a file leaves S3 as soon as the system has buffered it.
  const files = Array.from({ length: 30 }, (_, i): StoredFile =>
    ({ path: `${i}.png`, mimeType: 'image/png', bytes: Buffer.alloc(MiB, `picture ${i} `) }));
  const f = rawFixture(files);
  const server = await listen(t, f);
  const answers = await Promise.all(files.map(({ path }) => server.open(`/${path}`)));
  t.diagnostic(`${answers.filter(({ statusCode }) => statusCode !== 200).length} of 30 pictures refused, ${f.counts.peak} S3 bodies open at most`);
  assert.ok(answers.every(({ statusCode }) => statusCode === 200));
  answers.forEach((res) => res.destroy());
  await until(() => f.counts.open === 0, 'S3 stays open');
});

test('gzip follows insertion and keeps HEAD, ranges and q=0 consistent', async (t) => {
  const page = html(64 * KiB);
  const json: StoredFile = { path: 'data.json', mimeType: 'application/json', bytes: Buffer.alloc(64 * KiB, '[]') };
  const server = await listen(t, rawFixture([page, json]));
  const encoding = { 'Accept-Encoding': 'gzip' };
  const res = await server.open('/index.html', encoding);
  assert.equal(res.headers['content-encoding'], 'gzip');
  assert.equal(res.headers['content-length'], undefined);
  assert.equal(res.headers.vary, 'Service-Worker, Sec-Fetch-Dest, Accept-Encoding');
  assert.equal(sha256(gunzipSync(Buffer.concat(await res.toArray()))), tagged(page.bytes));

  const head = await server.open('/data.json', encoding, 'HEAD');
  assert.deepEqual([head.headers['content-encoding'], head.headers['content-length'], await head.toArray()], ['gzip', undefined, []]);
  assert.equal(head.headers.vary, res.headers.vary);
  const range = await server.open('/data.json', { ...encoding, Range: 'bytes=0-3' });
  assert.deepEqual([range.statusCode, range.headers['content-encoding'], Buffer.concat(await range.toArray())],
    [206, undefined, json.bytes.subarray(0, 4)]);
  const plain = await server.open('/data.json', { 'Accept-Encoding': 'gzip;q=0, *;q=1' });
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.equal(plain.headers.vary, res.headers.vary);
  assert.deepEqual(Buffer.concat(await plain.toArray()), json.bytes);
});
