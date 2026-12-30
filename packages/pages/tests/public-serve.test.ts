// A neutral page for a visitor who has no account and sends no cookie.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { neutralCsp, rawCsp } from '../server/router.ts';
import { KiB, rawFixture, releaseId, served, site } from './fixtures/counting-store.ts';
import { files, neutralFixture, visitor, type Visit } from './fixtures/neutral-page.ts';

const bytes = async (response: Response) => Buffer.from(await response.arrayBuffer());
const summary = async (response: Response) => [response.status, [...response.headers], await response.text()];

test('a visitor gets the published bytes of every file, without a cookie', async () => {
  const { f, visit } = neutralFixture();
  for (const [path, file, dest] of [['/', 0, 'document'], ['/index.html', 0, 'document'], ['/app.js', 1, 'script'],
    ['/guide/index.html', 2, 'document'], ['/guide/style.css', 3, 'style']] as const) {
    const response = await visit(path, { dest });
    assert.equal(response.status, 200, path);
    assert.ok(files[file].bytes.equals(await bytes(response)), path);
    assert.equal(response.headers.get('content-length'), String(files[file].bytes.length));
    assert.equal(response.headers.get('x-robots-tag'), 'noindex');
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.doesNotMatch(JSON.stringify([...response.headers]), /set-cookie|__Host-|owner/i);
    if (path.endsWith('.html')) assert.equal(response.headers.get('content-security-policy'), neutralCsp(site));
  }
  assert.equal(neutralCsp(site).replace(' allow-popups allow-popups-to-escape-sandbox', ''), rawCsp(site));
  const head = await visit('/', { method: 'HEAD' });
  assert.deepEqual([head.status, head.body, head.headers.get('content-length')], [200, null, String(4 * KiB)]);
  const part = await visit('/app.js', { dest: 'script', range: 'bytes=0-7' });
  assert.deepEqual([part.status, await part.text()], [206, 'document']);
  assert.equal((await visit('/favicon.ico', { dest: 'image' })).status, 404);
  assert.equal((await visit('/', { dest: 'serviceworker' })).status, 404);
  assert.equal(f.counts.open, 0);
});

test('a page that is not open, or whose state is unknown, answers as before', async () => {
  const plain = visitor(rawFixture(files));
  const { f, state, visit } = neutralFixture();
  for (const change of [{ visibility: undefined }, { visibility: 'public' as const }, { fail: true }]) {
    Object.assign(state, { visibility: 'neutral', fail: false }, change);
    for (const [path, options] of [['/', {}], ['/app.js', { dest: 'script' }], ['/', { method: 'HEAD' }],
      ['/', { dest: 'iframe', cookie: '__Host-artifacts_grant=expired' }]] as [string, Visit][]) {
      assert.deepEqual(await summary(await visit(path, options)), await summary(await plain(path, options)));
    }
  }
  assert.equal(f.counts.opened, 0);
});

test('a request with a valid grant keeps its path and asks nothing more, whatever the setting', async () => {
  const before = rawFixture(files, { commentsEnabled: false });
  await (await before.get('/index.html')).arrayBuffer();
  const { f, state } = neutralFixture();
  for (const visibility of ['neutral', undefined] as const) {
    state.visibility = visibility;
    f.queries.length = 0;
    const response = await f.get('/index.html');
    assert.equal(response.headers.get('x-robots-tag'), null);
    assert.equal(response.headers.get('content-security-policy'), rawCsp(site));
    assert.notDeepEqual(await bytes(response), files[0].bytes);
    assert.deepEqual([state.asked, f.queries], [0, before.queries]);
  }
  state.visibility = 'neutral';
  assert.ok(files[0].bytes.equals(await bytes(await visitor(f)('/', { cookie: f.cookie }))), 'a whole tab shows the page alone');
  assert.ok(served(files[0]).length > files[0].bytes.length);
});

test('the address of a version stays private', async () => {
  const { f, visit } = neutralFixture();
  assert.equal((await visit('/', { id: releaseId })).headers.get('location'), `${site}/p/${releaseId}`);
  assert.equal((await visit('/app.js', { id: releaseId, dest: 'script' })).status, 404);
  assert.equal(f.counts.opened, 0);
});
