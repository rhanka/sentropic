// T7 with the real MinIO: every page of the corpus, byte for byte.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { through } from './lib.mjs';
import { ORDER, PAGES, REFUSED, SCRIPTS } from './pages.mjs';

test('T7 every page is sent whole, with the scripts at its place', async () => {
  const wrong = [];
  for (const [key, { html, place }] of Object.entries(PAGES)) {
    if (key in REFUSED) continue;
    try {
      const got = await through(`/file/${key}`, html);
      assert.ok(got.status === 200 && got.body === html.slice(0, place) + SCRIPTS + html.slice(place), 'the scripts are not at the place');
    } catch (e) { wrong.push(`${key}: ${e.message}`); }
  }
  assert.deepEqual(wrong, []);
});

test('T7 a page without a usable text is refused with 422 by the application', async () => {
  for (const key of Object.keys(REFUSED)) assert.equal((await through(`/file/${key}`, '')).status, 422, key);
});

test('T7 a visitor\'s range on a page changes nothing: the page is whole', async () => {
  const { html, place } = ORDER['order-head.html'];
  const got = await through('/file/order-head.html', html, { headers: { Range: 'bytes=0-9' } });
  assert.equal(got.body.length, html.length + SCRIPTS.length);
  assert.equal(got.body.indexOf(SCRIPTS), place);
});
