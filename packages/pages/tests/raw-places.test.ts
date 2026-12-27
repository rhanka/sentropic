// A download holds a place while its S3 body is open. These tests follow the places.
import assert from 'node:assert/strict';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { artifactId, html, KiB, manyFiles, MiB, other, rawFixture, served, type StoredFile, viewer } from './fixtures/counting-store.ts';

const data = (path: string, size: number): StoredFile => ({ path, mimeType: 'application/json', bytes: Buffer.alloc(size, '[]') });
const small = data('small.json', 4 * KiB);
const settle = async (turns = 50) => { for (let i = 0; i < turns; i++) await new Promise(setImmediate); };
/** Says whether an answer has come yet. */
function watch(answer: Promise<Response>) {
  const seen: { status?: number } = {};
  void answer.then(({ status }) => { seen.status = status; });
  return seen;
}

test('a page of 120 files opened twice at once gets every file', async (t) => {
  const files = manyFiles();
  const f = rawFixture(files, { commentsEnabled: false });
  const answers = await Promise.all([...files, ...files].map(async (file) => {
    const response = await f.get(`/${file.path}`);
    return { status: response.status, whole: served(file).equals(Buffer.from(await response.arrayBuffer())) };
  }));
  t.diagnostic(`${answers.filter(({ status }) => status === 503).length} of 240 files refused with 503, ${f.counts.peak} S3 bodies open at most`);
  assert.ok(answers.every(({ status, whole }) => status === 200 && whole));
  assert.ok(f.counts.peak <= 10, 'one account takes more than its places');
  assert.equal(f.counts.open, 0);
});

test('a file of at most 256 KiB frees its place before it is sent, a longer one holds it', async () => {
  const f = rawFixture([data('limit.json', 256 * KiB), data('over.json', 256 * KiB + 1)]);
  const unread = await Promise.all(Array.from({ length: 100 }, () => f.get('/limit.json')));
  assert.ok(unread.every(({ status }) => status === 200));
  assert.deepEqual([f.counts.opened, f.counts.open], [100, 0]);
  const over = await f.get('/over.json');
  assert.equal(f.counts.open, 1);
  await over.body!.cancel();
  assert.equal(f.counts.open, 0);
});

test('40 stalled large downloads: a small file waits, then 503; it is served as soon as one of them leaves', async () => {
  const f = rawFixture([html(MiB), small], { downloads: { perAccount: 40, waitMs: 200 } });
  const held = await Promise.all(Array.from({ length: 40 }, () => f.get('/index.html')));
  assert.ok(held.every(({ status }) => status === 200));
  const answer = f.get('/small.json');
  const seen = watch(answer);
  await settle();
  assert.equal(seen.status, undefined, 'answered without waiting');
  const refused = await answer;
  assert.deepEqual([refused.status, refused.headers.get('retry-after'), await refused.json()],
    [503, '5', { code: 'too_many_downloads' }]);
  assert.equal(f.counts.opened, 40, 'S3 was opened without a place');
  const next = f.get('/small.json');
  await settle();
  await held.pop()!.body!.cancel();
  assert.equal((await next).status, 200);
  await Promise.all(held.map(({ body }) => body!.cancel()));
  assert.equal(f.counts.open, 0);
});

test('places are given in the order of arrival, and a full queue refuses at once', async () => {
  const f = rawFixture([html(MiB)], { downloads: { max: 1, queue: 2 } });
  const first = await f.get('/index.html');
  const waiting = [f.get('/index.html'), f.get('/index.html')];
  const seen = waiting.map(watch);
  await settle();
  assert.equal((await f.get('/index.html')).status, 503);
  assert.deepEqual(seen, [{}, {}]);
  await first.body!.cancel();
  const second = await waiting[0];
  await settle();
  assert.deepEqual(seen, [{ status: 200 }, {}]);
  await second.body!.cancel();
  await (await waiting[1]).body!.cancel();
  assert.deepEqual([f.counts.opened, f.counts.peak, f.counts.open], [3, 1, 0]);
});

test('a client who leaves the queue frees it at once and opens nothing', async () => {
  const f = rawFixture([html(MiB)], { downloads: { max: 1, queue: 1 } });
  const held = await f.get('/index.html');
  const socket = new Socket();
  const gone = f.get('/index.html', { socket });
  await settle();
  socket.destroy();
  await gone;
  const next = f.get('/index.html');
  await settle();
  await held.body!.cancel();
  const served = await next;
  assert.deepEqual([served.status, f.counts.opened], [200, 2]);
  await served.body!.cancel();
  assert.equal(f.counts.open, 0);
});

test('a right withdrawn in the queue opens nothing and gives the place back', async () => {
  const f = rawFixture([html(MiB)], { downloads: { max: 1, waitMs: 300 } });
  const held = await f.get('/index.html');
  const waiting = f.get('/index.html');
  await settle();
  f.withdraw();
  await held.body!.cancel();
  assert.deepEqual([(await waiting).status, f.counts.opened], [404, 1]);
  f.restore();
  const next = await f.get('/index.html');
  assert.equal(next.status, 200);
  await next.body!.cancel();
});

test('no way out keeps a place', async () => {
  const damaged = { ...data('damaged.json', 4 * KiB), sent: Buffer.alloc(4 * KiB, '{}') };
  const f = rawFixture([html(MiB), small, damaged], { downloads: { max: 2, waitMs: 300 } });
  const { raw } = f.reader;
  const status = async (path: string, options?: Parameters<typeof f.get>[1]) => {
    const response = await f.get(path, options);
    await response.body?.cancel();
    return response.status;
  };
  for (let i = 0; i < 3; i++) {
    for (const path of ['/index.html', '/small.json']) {
      f.hooks.fail = new Error('storage');
      assert.equal(await status(path), 503);
      f.hooks.fail = Object.assign(new Error('missing'), { name: 'NoSuchKey' });
      assert.equal(await status(path), 404);
      f.hooks.fail = undefined;
      f.hooks.failRead = new Error('storage');
      assert.equal(await status(path), 503);
      f.hooks.failRead = undefined;
      f.hooks.onOpen = f.withdraw;
      assert.equal(await status(path), 404);
      f.hooks.onOpen = undefined;
      f.restore();
      f.reader.raw = async (...input) => {
        const result = await raw(...input);
        return result && { ...result, headers: { 'not a header': '' } };
      };
      assert.equal(await status(path), 500);
      f.reader.raw = raw;
      assert.equal(await status(path, { method: 'HEAD' }), 200);
      assert.equal(await status(path, { range: 'bytes=9000000-' }), 416);
    }
    assert.equal(await status('/damaged.json'), 500);
    assert.equal(await status('/absent.json'), 404);
  }
  const both = await Promise.all([f.get('/index.html'), f.get('/index.html')]);
  assert.deepEqual(both.map((response) => response.status), [200, 200]);
  await Promise.all(both.map(({ body }) => body!.cancel()));
  assert.equal(f.counts.open, 0);
});

test('1,000 requests can wait; the memory of each is measured', async (t) => {
  setFlagsFromString('--expose-gc');
  const collect = runInNewContext('gc') as () => void;
  const f = rawFixture([html(MiB), small], { downloads: { max: 1 } });
  const held = await f.get('/index.html');
  await settle();
  collect();
  const before = process.memoryUsage().heapUsed;
  const waiting = Array.from({ length: 1000 }, () => f.get('/small.json'));
  await settle(200);
  collect();
  const each = (process.memoryUsage().heapUsed - before) / 1000 / KiB;
  t.diagnostic(`${each.toFixed(1)} KiB of heap for one waiting request, without its network connection`);
  assert.equal((await f.get('/small.json')).status, 503, 'the queue has a bound');
  assert.ok(each < 64, `${each} KiB for one waiting request`);
  await held.body!.cancel();
  assert.ok((await Promise.all(waiting)).every(({ status }) => status === 200));
  assert.deepEqual([f.counts.peak, f.counts.open], [1, 0]);
});

test('one account holds at most 10 places, and the others are served meanwhile', async () => {
  const f = rawFixture([html(MiB), small], { downloads: { waitMs: 200 } });
  const held = await Promise.all(Array.from({ length: 10 }, () => f.get('/index.html')));
  const eleventh = f.get('/small.json');
  const fast = await f.get('/small.json', { as: other });
  const theirs = await Promise.all(Array.from({ length: 10 }, () => f.get('/index.html', { as: other })));
  assert.ok([...held, fast, ...theirs].every(({ status }) => status === 200));
  assert.deepEqual([(await eleventh).status, f.counts.peak], [503, 20]);
  await Promise.all([...held, ...theirs].map(({ body }) => body!.cancel()));
  assert.equal(f.counts.open, 0);
});

test('a place goes to the first request whose account may take it', async () => {
  const f = rawFixture([html(MiB)], { downloads: { max: 2, perAccount: 1 } });
  const mine = await f.get('/index.html');
  const mineNext = f.get('/index.html');
  await settle();
  const theirs = await f.get('/index.html', { as: other });
  const theirsNext = f.get('/index.html', { as: other });
  const seen = [mineNext, theirsNext].map(watch);
  await settle();
  assert.deepEqual(seen, [{}, {}]);
  await theirs.body!.cancel();
  await (await theirsNext).body!.cancel();
  await settle();
  assert.deepEqual(seen, [{}, { status: 200 }], 'the account that waits first still holds its place');
  await mine.body!.cancel();
  await (await mineNext).body!.cancel();
  assert.deepEqual([f.counts.peak, f.counts.open], [2, 0]);
});

test('an icon read counts for the account that asks for it', async () => {
  const page = { path: 'index.html', mimeType: 'text/html', bytes: Buffer.from('<head><link rel="icon" href="/i.svg"></head>') };
  const icon = { path: 'i.svg', mimeType: 'image/svg+xml', bytes: Buffer.from('<svg/>') };
  const f = rawFixture([page, icon, data('large.json', MiB)], { downloads: { max: 3, perAccount: 1, waitMs: 100 } });
  const held = await f.get('/large.json');
  assert.equal(await f.reader.favicon(artifactId, viewer), undefined);
  assert.equal(f.counts.opened, 1);
  assert.deepEqual(await f.reader.favicon(artifactId, other), { type: 'image/svg+xml', bytes: icon.bytes });
  await held.body!.cancel();
  assert.equal(f.counts.open, 0);
});

test('small answers nobody reads hold at most 64 MiB together', async () => {
  const f = rawFixture([data('limit.json', 256 * KiB)]);
  const open = (count: number) => Promise.all(Array.from({ length: count }, () => f.get('/limit.json')));
  // Two openings of 120 files, each of the largest size read whole, and none read by its reader: 60 MiB.
  const unread = await open(240);
  assert.ok(unread.every(({ status }) => status === 200));
  unread.push(...await open(16));
  const refused = await f.get('/limit.json');
  assert.deepEqual([refused.status, refused.headers.get('retry-after'), f.counts.open], [503, '5', 0]);
  await unread.pop()!.body!.cancel();
  await unread.pop()!.arrayBuffer();
  const last = await open(3);
  assert.deepEqual(last.map(({ status }) => status).sort(), [200, 200, 503]);
  await Promise.all([...unread, ...last].map(({ body }) => body!.cancel()));
  assert.equal((await f.get('/limit.json')).status, 200);
});
