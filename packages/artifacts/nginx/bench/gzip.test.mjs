import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { ask } from './lib.mjs';
import { FILES, ORDER, SCRIPTS } from './pages.mjs';

const headers = { 'Accept-Encoding': 'gzip' };
const gzip = (path, options) => ask('/file/' + path, { headers, ...options });
const vary = 'vary: Service-Worker, Sec-Fetch-Dest, Accept-Encoding';

test('gzip keeps the published type, one Vary, the reader insertion and only the approved headers', async () => {
  const { html, place } = ORDER['order-large.html'];
  for (const [file, plain, type] of [
    ['order-large.html', html.slice(0, place) + SCRIPTS + html.slice(place), 'text/html; charset=utf-8'],
    ...['css', 'js', 'json', 'svg'].map((extension, i) => [
      'asset.' + extension, FILES['asset.' + extension], ['text/css', 'text/javascript', 'application/json', 'image/svg+xml'][i],
    ]),
  ]) {
    const got = await gzip(file);
    assert.equal(got.status, 200, file);
    assert.ok(got.complete);
    assert.equal(gunzipSync(Buffer.from(got.body, 'latin1')).toString('latin1'), plain);
    for (const line of [vary, 'content-encoding: gzip', 'content-type: ' + type])
      assert.deepEqual(got.lines.filter(value => value.startsWith(line.split(':')[0] + ':')), [line]);
    assert.ok(got.lines.every(line => !/LEAK|^(accept-ranges|content-length|etag|x-object|x-accel)/.test(line)));
  }
});

test('ranges, small files, binary types and clients without gzip receive identity bytes', async () => {
  const text = FILES['asset.js'];
  for (const [path, bytes, options, status] of [
    ['asset.js?range=bytes=0-4', text.slice(0, 5), {}, 206],
    ['asset.js', text, { headers: {} }, 200],
    ['asset.js', text, { headers: { 'Accept-Encoding': 'gzip;q=0' } }, 200],
    ['file.txt', FILES['file.txt'], {}, 200],
    ['data.bin', FILES['data.bin'], {}, 200],
  ]) {
    const got = await gzip(path, options);
    assert.equal(got.status, status, path);
    assert.equal(got.body, bytes, path);
    assert.ok(!got.lines.some(line => line.startsWith('content-encoding:')));
    if (path.startsWith('asset.')) assert.deepEqual(got.lines.filter(line => line.startsWith('vary:')), [vary]);
  }
  const head = await gzip('asset.js', { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.body, '');
  assert.ok(head.lines.includes('content-encoding: gzip'));
  assert.deepEqual(head.lines.filter(line => line.startsWith('vary:')), [vary]);
  assert.ok(!head.lines.some(line => line.startsWith('content-length:')));
});
