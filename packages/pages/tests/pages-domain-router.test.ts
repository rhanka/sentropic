import assert from 'node:assert/strict';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { createRawRouter } from '../server/router.ts';
import { artifactId, releaseId, site } from './fixtures/counting-store.ts';
import { files, neutralFixture } from './fixtures/neutral-page.ts';

test('the separate origin serves only the public files and ignores the browser cookie', async () => {
  const { f, state } = neutralFixture();
  const separateBase = 'preprod.pages-sent-tech.ca';
  const router = createRawRouter(site, { artifactReader: f.reader, commentsEnabled: true, separateBase });
  const route = (target: string, { id = artifactId, base = separateBase, method = 'GET', dest = 'script', mode = 'no-cors' } = {}) => {
    const req = new IncomingMessage(new Socket());
    req.method = method;
    if (base === separateBase) Object.defineProperty(req.headers, 'cookie', { get() { throw new Error('cookie read'); } });
    req.headersDistinct = { 'sec-fetch-dest': [dest], 'sec-fetch-mode': [mode] };
    return router({ req, target, path: target.split('?', 1)[0], origin: `https://${id}.${base}` }, id);
  };
  const document = await route('/');
  assert.equal(document.status, 200);
  assert.deepEqual(Buffer.from(await document.arrayBuffer()), files[0].bytes);
  assert.match(document.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  assert.equal(document.headers.get('set-cookie'), null);
  const head = await route('/', { method: 'HEAD' });
  assert.deepEqual([head.status, head.body], [200, null]);
  const worker = await route('/app.js', { dest: 'worker' });
  assert.deepEqual([worker.status, await worker.text()], [200, files[1].bytes.toString()]);
  for (const denied of [await route('/app.js', { dest: 'serviceworker' }), await route('/', { method: 'POST' }),
    await route('/_reader/nonce'), await route('/auth/login')]) {
    assert.deepEqual([denied.status, denied.headers.get('set-cookie'), denied.headers.get('location')], [404, null, null]);
  }
  const base = new URL(site).host;
  const old = await route('/guide/index.html?ref=link', { base, dest: 'document', mode: 'navigate' });
  assert.equal(old.status, 302);
  assert.equal(old.headers.get('location'), `https://${artifactId}.${separateBase}/guide/index.html?ref=link`);
  const asked = state.asked;
  for (const [dest, mode] of [['iframe', 'navigate'], ['script', 'no-cors'], ['image', 'no-cors']]) {
    const response = await route('/app.js', { base, dest, mode });
    assert.deepEqual([response.status, response.headers.get('location')], [404, null]);
  }
  assert.equal(state.asked, asked);

  const unknown = await route('/', { id: releaseId });
  state.visibility = undefined;
  const closed = await route('/');
  assert.deepEqual([closed.status, await closed.text()], [404, await unknown.text()]);
  state.visibility = 'public';
  assert.equal((await route('/')).status, 404);
});
