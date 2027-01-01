// The content route at the door of nginx: a yes of contract private-files/1, or a complete no.
import assert from 'node:assert/strict';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { assertProxyYes, PROXY_YES_MAX_BYTES } from '@sentropic/artifacts/content/proxy-answer';
import { rawCsp } from '../server/router.ts';
import { html, KiB, rawFixture, site, type StoredFile, tag } from './fixtures/counting-store.ts';

const file = (path: string, mimeType: string, text: string): StoredFile => ({ path, mimeType, bytes: Buffer.from(text) });
const pageOf = (path: string, text: string | Buffer): StoredFile => ({ path, mimeType: 'text/html', bytes: Buffer.from(text) });
const data = file('data.json', 'application/json', '[1,2,3]');
const headersOf = (response: Response) => Object.fromEntries(response.headers);

test('a real page and real files give a yes the contract accepts, without a body', async () => {
  const files = [html(8 * KiB), data, file('a.css', 'text/css', 'p{}'), file('i.svg', 'image/svg+xml', '<svg/>'),
    file('b.js', 'text/javascript', '1'), pageOf('accents.html', '<html title="été"><p>x'), pageOf('repeat.html', '<!--<head>--><head><p>x')];
  const f = rawFixture(files);
  for (const { path, mimeType } of files) {
    const response = await f.get('/' + path, { door: true });
    const headers = headersOf(response);
    assertProxyYes({ status: response.status, method: 'GET', headers });
    assert.equal(response.body, null);
    assert.match(headers['x-object-type'], new RegExp(`^${mimeType.replace('+', '\\+')}`));
    assert.equal(headers['x-object-cache'], 'no-store');
    assert.equal(headers['content-security-policy'], mimeType === 'image/svg+xml' ? 'sandbox' : rawCsp(site));
    assert.equal(headers['x-frame-options'], mimeType === 'text/html' ? undefined : 'DENY');
  }
  const range = headersOf(await f.get('/data.json', { door: true, range: 'bytes=0-1' }));
  assert.equal(range['x-object-range'], 'bytes=0-1');
});

for (const [path, mimeType, head] of [
  ['extract.webm', 'video/webm', [0x1a, 0x45, 0xdf, 0xa3]],
  ['extract.mp4', 'video/mp4', [0, 0, 0, 0x18, ...Buffer.from('ftypisom')]],
] as const) test(`a published ${path} is served with its type and accept-ranges, ranges included`, async () => {
  const clip: StoredFile = { path, mimeType, bytes: Buffer.from([...head, ...Array(256).fill(7)]) };
  const f = rawFixture([html(KiB), clip]);
  const whole = await f.get(`/${path}`);
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get('content-type'), mimeType);
  assert.equal(whole.headers.get('accept-ranges'), 'bytes');
  assert.ok(Buffer.from(await whole.arrayBuffer()).equals(clip.bytes));
  const range = await f.get(`/${path}`, { range: 'bytes=0-9' });
  assert.equal(range.status, 206);
  assert.equal(range.headers.get('content-type'), mimeType);
  assert.equal(range.headers.get('accept-ranges'), 'bytes');
  assert.equal(range.headers.get('content-range'), `bytes 0-9/${clip.bytes.length}`);
  assert.ok(Buffer.from(await range.arrayBuffer()).equals(clip.bytes.subarray(0, 10)));
});

test('the text to replace gives the page of the present door, byte for byte', async () => {
  const pages = [html(8 * KiB), pageOf('plain.html', 'plain text'), pageOf('accents.html', '<html title="été"><p>été'),
    pageOf('bom.html', '\ufeff<!doctype html><p>x'), pageOf('repeat.html', '<!--<head>--><head><p>x')];
  const f = rawFixture(pages);
  for (const { path, bytes } of pages) {
    const headers = headersOf(await f.get('/' + path, { door: true }));
    const text = bytes.toString('latin1');
    // As nginx: the first occurrence, case ignored.
    const at = text.toLowerCase().indexOf(headers['x-object-find'].toLowerCase());
    assert.ok(at >= 0, path);
    const served = text.slice(0, at) + headers['x-object-replace'] + text.slice(at + headers['x-object-find'].length);
    const today = Buffer.from(await (await f.get('/' + path)).arrayBuffer());
    assert.ok(today.equals(Buffer.from(served, 'latin1')), path);
  }
});

test('a page without a place for the scripts is refused with 422, never sent without them', async () => {
  const f = rawFixture([pageOf('space.html', '\n x'),
    pageOf('utf16.html', Buffer.from('\ufeff<head><p>x', 'utf16le'))]);
  for (const path of ['/space.html', '/utf16.html']) {
    const response = await f.get(path, { door: true });
    assert.deepEqual([response.status, await response.json()], [422, { code: 'no_place_for_scripts' }]);
    assert.equal((await f.get(path)).status, 200, 'the present door still serves it');
  }
});

test('an oversized nginx answer streams the complete HTML with its scripts', async () => {
  const f = rawFixture([html(KiB)]);
  const req = new IncomingMessage(new Socket());
  req.method = 'GET';
  req.headers = { cookie: f.cookie, range: 'bytes=0-9' };
  const answer = await f.route(req, '/index.html', undefined,
    async () => '/pages/blob?signature=' + 'a'.repeat(PROXY_YES_MAX_BYTES));
  assert.equal(answer.status, 200);
  assert.equal(answer.headers.get('x-accel-redirect'), null);
  assert.equal(await answer.text(), await (await f.get('/index.html')).text());
  assert.deepEqual(f.counts.ranges, [undefined, undefined, undefined]);
});

test('every refusal is the one of the present door; an empty page is its scripts alone', async () => {
  const f = rawFixture([html(KiB), data, pageOf('empty.html', '')]);
  const same = async (path: string, options: Parameters<typeof f.get>[1] = {}) => {
    const [today, door] = [await f.get(path, options), await f.get(path, { ...options, door: true })];
    assert.deepEqual([door.status, headersOf(door), await door.text()], [today.status, headersOf(today), await today.text()], path);
    assert.ok(![...door.headers.keys()].some((name) => /^x-(?:object|accel)/.test(name)), path);
    return door;
  };
  await same('/none.json');
  await same('/%2e%2e/data.json');
  await same('/_reader/none');
  await same('/data.json', { range: 'bytes=99-' });
  await same('/data.json', { method: 'HEAD' });
  await same('/data.json', { method: 'HEAD', range: 'bytes=0-1' });
  const page = await f.get('/index.html', { method: 'HEAD', door: true, range: 'bytes=0-1' });
  assert.deepEqual([page.status, page.body, page.headers.get('accept-ranges'), page.headers.get('content-range'),
    page.headers.get('x-frame-options'), page.headers.get('content-security-policy')],
  [200, null, null, null, null, rawCsp(site)]);
  assert.equal((await same('/data.json', { method: 'POST' })).status, 404);
  assert.equal((await f.get('/empty.html', { door: true })).status, 200);
  assert.equal(await (await f.get('/empty.html', { door: true })).text(), tag);
  f.withdraw();
  assert.equal((await same('/data.json')).status, 404);
});
