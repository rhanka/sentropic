// T2 (second hop), T4 and T5 with the store double, then the sweep of T7 over the buffer edges.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import { test } from 'node:test';
import { ask, REFUSAL, same, through } from './lib.mjs';
import { FILES, padPage, PAGES, SCRIPTS } from './pages.mjs';

const text = FILES['file.txt'], html = PAGES['page.html'].html;
const rows = (name) => (fs.existsSync(`/state/${name}`) ? fs.readFileSync(`/state/${name}`, 'utf8').trim().split('\n') : []);
const control = (path) => new Promise((resolve, reject) => {
  https.get({ host: 'minio', port: 9000, path: `/control/${path}`, rejectUnauthorized: false }, (res) => res.on('data', (d) => resolve(String(d)))).on('error', reject);
});

for (const name of ['wrong-ca', 'wrong-name', 'expired']) {
  test(`T5 store certificate ${name}: refused, nginx leaves without sending its request`, async () => {
    await control(`certificate/${name}`);
    const before = [await control('silent'), rows('seen.jsonl').length];
    for (let i = 0; i < 100 && await control('silent') === before[0]; i++) same(await ask('/file/double/ok'), REFUSAL);
    assert.notEqual(await control('silent'), before[0], 'nginx opened a connection');
    assert.equal(rows('seen.jsonl').length, before[1]);
  });
}
test('T5 with its own certificate the same store is accepted', async () => {
  await control('certificate/minio');
  await through('/file/double/ok', text);
});

test('T2 the store receives the signed address and nothing of the visitor', async () => {
  const headers = { Cookie: 'LEAK', Authorization: 'LEAK', Range: 'bytes=1-1', 'X-Forwarded-For': 'LEAK', 'X-Any': 'LEAK', 'Content-Length': 4 };
  for (const [query, sent] of [['?admin=LEAK', ['Host', 'minio:9000']], ['?range=bytes=0-4&admin=LEAK', ['Host', 'minio:9000', 'Range', 'bytes=0-4']]]) {
    assert.ok([200, 206].includes((await ask(`/file/double/ok${query}`, { headers, body: 'LEAK' })).status));
    assert.deepEqual(JSON.parse(rows('seen.jsonl').at(-1)), { method: 'GET', url: rows('signed.log').at(-1), headers: sent });
  }
});

test('T4 none of the headers a store may add reaches the visitor', async () => {
  await through('/file/double/ok', text);
  await through('/file/double/ok?range=bytes=0-4', text);
  await through('/file/double/ok.html', html);
});

test('T4 header lines of 15 KiB, the limit of the contract, are read; above the buffer the answer is refused', async () => {
  assert.equal((await through('/file/double/ok.html?size=15360', html)).status, 200);
  same(await ask('/file/double/ok.html?size=17000'), REFUSAL);
});

test('T5 every store code from 300 to 599 is refused, for a file and for a page', async (t) => {
  const wrong = [];
  for (let code = 300; code < 600; code++) {
    for (const path of [`/file/double/${code}`, `/file/double/${code}.html`]) {
      const got = await ask(path);
      if (code === 499) { const leak = got.lines.filter((l) => l.includes('LEAK')); if (leak.length || got.status !== 499) wrong.push(`${path}: 499 got status ${got.status} ${leak.join(' | ')}`); t.diagnostic(`${path}: ${got.status}, ${leak.length} leaked header lines, body leak recorded`); continue; }
      // nginx keeps 408 and 444 for itself: it closes the visitor's connection without a byte.
      if ([408, 444].includes(code)) { if (got.status || got.body || !got.error) wrong.push(`${path}: ${got.status}`); continue; }
      const extra = code === 401 ? ['www-authenticate: LEAK'] : [];
      try { same(got, { ...REFUSAL, lines: [...REFUSAL.lines, ...extra].sort() }); } catch (e) { wrong.push(`${path}: ${got.status} ${e.message.slice(0, 300)}`); }
    }
  }
  assert.deepEqual(wrong, []);
});

test('T5 a transfer cut by the store never ends normally', async (t) => {
  for (const path of ['/file/double/cut', '/file/double/cut.html']) {
    const got = await ask(path);
    t.diagnostic(`${path}: ${got.status}, ${got.body.length} bytes, ${got.error}`);
    assert.equal(got.complete, false, path);
  }
});

test('T5 recorded limit: a clean but shorter answer of the store passes; only the digest check of section 7 sees it', async () => {
  const got = await ask('/file/double/short');
  assert.deepEqual([got.status, got.body, got.complete], [200, text.slice(0, 5), true]);
});

test('T7 the scripts are inserted wherever the search text falls on the buffers of nginx', async () => {
  const wrong = [];
  for (let n = 0; n < 16_500; n += 61) { // the text is 64 bytes long, a buffer 16 384
    const key = `double/pad-${n}.html`, page = padPage(key);
    const got = await ask(`/file/${key}`);
    if (got.body !== page.html.slice(0, page.place) + SCRIPTS + page.html.slice(page.place)) wrong.push(`${n}: ${got.status} ${got.body.length}`);
  }
  assert.deepEqual(wrong, []);
});
