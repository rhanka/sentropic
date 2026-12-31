// Run by run.sh: private files from the visitor to MinIO and PostgreSQL, through the present door (8081) and through nginx (8082).
import assert from 'node:assert/strict';
import { access, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { ask, contentHost, cookieOf, leaver, open, siteHost, start } from './fixture.mjs';

const text = (path, mimeType, body, stored) => ({ path, mimeType, bytes: Buffer.from(body), stored: stored && Buffer.from(stored) });
const page = text('index.html', 'text/html', `<!doctype html><html><head><title>été</title></head><body>${'<p>text</p>\n'.repeat(5000)}</body></html>`);
const data = text('data.json', 'application/json', '[1,2,3]');
const belowMinimum = text('below-minimum.json', 'application/json', JSON.stringify('x'.repeat(1021)));
const big = text('big.json', 'application/json', JSON.stringify('b'.repeat(8 * 1024 * 1024)));
const damaged = text('damaged.json', 'application/json', '["good"]', '["evil"]');
const assets = Array.from({ length: 120 }, (_, i) => text(`asset-${i}.js`, 'text/javascript', `// ${i}\n`.padEnd(50_000, `${i} `)));
const names = ['content-type', 'cache-control', 'content-disposition', 'content-range', 'content-security-policy', 'x-frame-options', 'vary',
  'permissions-policy', 'referrer-policy', 'x-content-type-options', 'cross-origin-resource-policy', 'set-cookie'];
const seen = ({ status, headers, body }) => ({ status, headers: Object.fromEntries(names.map((name) => [name, headers[name]])), body: body.toString('latin1') });
const isYes = ({ headers }) => Object.keys(headers).some((name) => /^x-(?:accel|object)/.test(name));

/** All 120 files, at most `together` at once: the relay refuses a request when 64 are in progress. */
async function all(port, together) {
  const wanted = [...assets];
  await Promise.all(Array.from({ length: together }, async () => {
    for (let file = wanted.pop(); file; file = wanted.pop()) {
      const answer = await ask(port, { path: '/' + file.path });
      assert.equal(answer.status, 200, `${port} ${file.path} ${answer.body.subarray(0, 100)}`);
      assert.ok(answer.body.equals(file.bytes), file.path);
    }
  }));
}

test('private files through Pages, the relay and nginx', async (t) => {
  const pages = await start(t, [page, data, belowMinimum, big, damaged, ...assets]);
  const forged = { 'X-Accel-Redirect': '@private_file_1', 'X-Object': '/pages/x?y=1', 'X-Object-Contract': '1',
    'X-Forwarded-Host': contentHost, Forwarded: `host=${contentHost}` };

  await t.test('40 visitors who do not read, then 120 files at once: all are served', async () => {
    const idle = await Promise.all(Array.from({ length: 40 }, () => open(8082, { path: '/big.json' })));
    assert.ok(idle.every((res) => res.statusCode === 200));
    await all(8082, 120);
    for (const res of idle) res.destroy();
  });

  await t.test('case A: the present door serves the same files while nginx runs', () => all(8081, 8));

  await t.test('files, pages and ranges are the same through 8081 and 8082', async () => {
    for (const call of [{}, { path: '/index.html' }, { headers: { Range: 'bytes=0-1' } }, { headers: { Range: 'bytes=-2' } }, { headers: forged }]) {
      const [today, nginx] = [await ask(8081, call), await ask(8082, call)];
      assert.ok([200, 206].includes(today.status), JSON.stringify(call));
      assert.deepEqual(seen(nginx), seen(today), JSON.stringify(call));
      assert.ok(!isYes(today) && !isYes(nginx), JSON.stringify(call));
    }
    const { body } = await ask(8082, { path: '/index.html' });
    assert.ok(body.length > page.bytes.length && body.includes('<script>'), 'the scripts are in the page');
  });

  await t.test('a private page keeps its inserted reader script through gzip on both doors', async () => {
    const path = '/index.html', headers = { 'Accept-Encoding': 'gzip' };
    const plain = await ask(8081, { path });
    assert.equal(plain.status, 200);
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.ok(plain.body.length > page.bytes.length && plain.body.includes('<script>'));
    for (const port of [8081, 8082]) {
      const compressed = await ask(port, { path, headers });
      assert.equal(compressed.status, 200);
      assert.equal(compressed.headers['content-encoding'], 'gzip');
      assert.equal(compressed.headers['content-length'], undefined);
      assert.equal(compressed.headers.vary, 'Service-Worker, Sec-Fetch-Dest, Accept-Encoding');
      assert.deepEqual(seen({ ...compressed, body: gunzipSync(compressed.body) }), seen(plain));
      const head = await ask(port, { path, headers, method: 'HEAD' });
      assert.deepEqual([head.status, head.headers['content-encoding'], head.headers['content-length'], head.headers.vary, head.body.length],
        [compressed.status, 'gzip', undefined, compressed.headers.vary, 0]);
    }
  });

  await t.test('a 1023-byte JSON file stays plain on both doors', async () => {
    assert.equal(belowMinimum.bytes.length, 1023);
    for (const port of [8081, 8082]) {
      const answer = await ask(port, { path: '/' + belowMinimum.path, headers: { 'Accept-Encoding': 'gzip' } });
      assert.equal(answer.status, 200);
      assert.equal(answer.headers['content-encoding'], undefined);
      assert.equal(answer.headers.vary, 'Service-Worker, Sec-Fetch-Dest');
      assert.deepEqual(answer.body, belowMinimum.bytes);
    }
  });

  await t.test('refusals are the same through 8081 and 8082', async () => {
    for (const call of [{ method: 'HEAD' }, { path: '/index.html', method: 'HEAD' }, { method: 'POST' }, { path: '/none.json' }, { cookie: '' },
      { cookie: '__Host-artifacts_grant=x' }, { cookie: '', headers: forged }, { path: '/_reader/bridge' }, { path: '/_reader/agent.js' },
      { path: '/_reader/none' }, { host: 'unknown.test' }, { host: 'unknown.test', headers: forged }, { headers: { Range: 'bytes=99-' } }]) {
      const [today, nginx] = [await ask(8081, call), await ask(8082, call)];
      assert.deepEqual(seen(nginx), seen(today), JSON.stringify(call));
      assert.ok(!isYes(today) && !isYes(nginx), JSON.stringify(call));
      assert.ok(!nginx.body.equals(data.bytes), JSON.stringify(call));
    }
    // Refused before the application, or with another body: only the status is the same.
    for (const [call, status] of [[{ path: '/.instance/worker-ready' }, 404], [{ host: [contentHost, contentHost] }, 400]])
      for (const port of [8081, 8082]) assert.equal((await ask(port, call)).status, status, `${port} ${JSON.stringify(call)}`);
    assert.equal((await ask(8081, { host: siteHost, path: '/healthz' })).status, 200);
    assert.equal((await ask(8082, { host: siteHost, path: '/healthz' })).status, 404);
  });

  await t.test('a damaged file is never sent, and the others still are', async () => {
    for (let i = 0; i < 2; i++) {
      const answer = await ask(8082, { path: '/damaged.json' });
      assert.deepEqual([answer.status, answer.body.toString()], [503, '{"code":"storage_unavailable"}']);
    }
    assert.equal(pages.reports.filter(({ kind }) => kind === 'digest').length, 1);
    assert.equal((await ask(8082)).status, 200);
  });

  await t.test('a withdrawn right stops the next file; a download already started goes to its end', async () => {
    const cookie = cookieOf(leaver);
    assert.equal((await ask(8082, { cookie })).status, 200);
    const started = await open(8082, { path: '/big.json', cookie });
    await pages.withdraw(leaver);
    for (const port of [8081, 8082]) for (const headers of [{}, { Range: 'bytes=0-1' }])
      assert.equal((await ask(port, { cookie, headers })).status, 404, String(port));
    assert.ok(Buffer.concat(await started.toArray()).equals(big.bytes));
    assert.equal((await ask(8082)).status, 200, 'the other visitor still reads');
  });

  await t.test('anonymous visitors receive only the published page through either port', async () => {
    const visit = { path: '/', cookie: '', headers: { 'Sec-Fetch-Dest': 'document' } };
    await pages.setVisibility('neutral');
    for (const port of [8081, 8082]) {
      const answer = await ask(port, visit);
      assert.equal(answer.status, 200);
      assert.deepEqual(answer.body, page.bytes);
      assert.equal(answer.headers['x-robots-tag'], 'noindex');
      assert.match(answer.headers['content-security-policy'], /allow-popups-to-escape-sandbox/);
      assert.equal(answer.headers['set-cookie'], undefined);
      assert.equal(isYes(answer), false);
      const part = await ask(port, { cookie: '', headers: { Range: 'bytes=0-2' } });
      assert.deepEqual([part.status, part.body], [206, data.bytes.subarray(0, 3)]);
    }
    await pages.setVisibility('private');
    for (const port of [8081, 8082]) assert.equal((await ask(port, visit)).status, 302);
  });

  await t.test('nginx stopped: the present door serves everything', async () => {
    await writeFile('/state/stop-nginx', '');
    for (let i = 0; i < 300 && !await access('/state/nginx-stopped').then(() => true, () => false); i++)
      await new Promise((resolve) => setTimeout(resolve, 200));
    await access('/state/nginx-stopped');
    await assert.rejects(ask(8082));
    await all(8081, 8);
    assert.equal((await ask(8081, { path: '/index.html' })).status, 200);
  });
});
