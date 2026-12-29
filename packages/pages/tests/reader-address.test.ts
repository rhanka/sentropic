// The reader at the door of nginx: a signed address instead of the bytes, after a full check of the file.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { principalOf } from '../server/v1/sharing.ts';
import { artifactId, html, KiB, origin, rawFixture, sha256, signGet, type StoredFile, viewer } from './fixtures/counting-store.ts';

const data: StoredFile = { path: 'data.json', mimeType: 'application/json', bytes: Buffer.alloc(4 * KiB, '[]') };
const damaged: StoredFile = { ...data, path: 'damaged.json', bytes: Buffer.alloc(2 * KiB, '{}'), sent: Buffer.alloc(2 * KiB, '[]') };
const page = html(8 * KiB);
const settle = async () => { for (let i = 0; i < 50; i++) await new Promise(setImmediate); };

function setup(files: StoredFile[] = [page, data, damaged], options?: Parameters<typeof rawFixture>[1]) {
  const f = rawFixture(files, options);
  const signed: Parameters<typeof signGet>[0][] = [];
  const address = (path: string, { method = 'GET', range, signal, token = f.cookie.split('=')[1] }:
    { method?: string; range?: string; signal?: AbortSignal; token?: string } = {}) =>
    f.reader.address(artifactId, { method, host: new URL(origin).host, path, cookie: `__Host-artifacts_grant=${token}`, range },
      token, (input) => { signed.push(input); return signGet(input); }, signal);
  return { ...f, signed, address };
}

test('a file is read once in full, then only addresses leave', async () => {
  const f = setup();
  for (const range of [undefined, 'bytes=0-9', 'bytes=-6']) {
    const { status, headers, file } = (await f.address('/data.json', { range }))!;
    assert.equal(status, range ? 206 : 200);
    assert.equal(headers['content-type'], 'application/json');
    assert.equal(file!.account, createHash('sha256').update(principalOf(viewer)).digest('hex'));
    assert.match(file!.object, new RegExp(`^/pages/artifacts/pages-preprod/blobs/sha256/${sha256(data.bytes)}\\?.*X-Amz-Expires=60&`));
    assert.equal(file!.mark, undefined);
  }
  assert.deepEqual(f.signed.map(({ range }) => range), [undefined, 'bytes=0-9', `bytes=${4 * KiB - 6}-${4 * KiB - 1}`]);
  assert.deepEqual([f.counts.opened, f.counts.open, f.counts.taken], [1, 0, 4 * KiB]);
});

test('a page is sent whole with the place of its scripts, whatever the range asked', async () => {
  const f = setup();
  for (const range of [undefined, 'bytes=0-9', 'bytes=999999-']) {
    const { status, file } = (await f.address('/index.html', { range }))!;
    assert.deepEqual([status, file!.range, file!.mark!.find.toString(), file!.mark!.after], [200, undefined, '<!doctype html><head>', false]);
  }
  assert.equal(f.counts.opened, 1);
});

test('HEAD, an empty page, a range out of the file and an unknown path are answered from the records', async () => {
  const f = setup([{ ...page, bytes: Buffer.alloc(0) }, data]);
  const head = (await f.address('/data.json', { method: 'HEAD' }))!;
  assert.deepEqual([head.status, head.headers['content-length'], head.file], [200, String(4 * KiB), undefined]);
  assert.deepEqual([(await f.address('/index.html'))!.empty, (await f.address('/data.json', { range: 'bytes=9999-' }))!.status,
    (await f.address('/none.json'))!.status], [true, 416, 404]);
  assert.deepEqual([f.counts.opened, f.signed.length], [0, 0]);
});

test('no right, no grant, or a right withdrawn during the wait: nothing is signed', async () => {
  const f = setup();
  assert.equal(await f.address('/data.json', { token: 'forged' }), undefined);
  let release!: () => void;
  f.hooks.gate = new Promise((resolve) => { release = resolve; });
  const waiting = f.address('/data.json');
  await settle();
  f.withdraw();
  release();
  assert.equal(await waiting, undefined);
  assert.equal(await f.address('/data.json'), undefined);
  f.restore();
  f.takeDown();
  assert.equal(await f.address('/data.json'), undefined);
  assert.deepEqual([f.signed.length, f.counts.open], [0, 0]);
});

test('a damaged file, a store that is down and a full queue are refused with 503', async () => {
  const f = setup(undefined, { downloads: { max: 1, queue: 0 } });
  const storage = { status: 503, code: 'storage_unavailable' };
  await assert.rejects(f.address('/damaged.json'), storage);
  await assert.rejects(f.address('/damaged.json', { range: 'bytes=0-1' }), storage);
  assert.equal(f.counts.opened, 1, 'a damaged file is not read again at once');
  assert.deepEqual(f.reports, [{ kind: 'digest', digest: sha256(damaged.bytes).slice(0, 12) }]);
  f.hooks.fail = new Error('S3 is down');
  await assert.rejects(f.address('/data.json'), storage);
  f.hooks.fail = undefined;
  let release!: () => void;
  f.hooks.gate = new Promise((resolve) => { release = resolve; });
  const first = f.address('/index.html');
  await settle();
  await assert.rejects(f.address('/data.json'), { status: 503, code: 'too_many_downloads' });
  release();
  assert.ok((await first)!.file);
  assert.equal(f.signed.length, 1);
});

test('a page without a place for its scripts gets no address, and one line for each content', async () => {
  const spaced = { ...page, path: 'spaced.html', bytes: Buffer.from('\n plain text') };
  const wide = { ...page, path: 'wide.html', bytes: Buffer.from('\ufeff<head><p>x', 'utf16le') };
  const f = setup([spaced, wide]);
  for (const path of ['/spaced.html', '/wide.html', '/spaced.html']) {
    const { noPlace, file } = (await f.address(path))!;
    assert.deepEqual([noPlace, file], [true, undefined]);
  }
  assert.deepEqual(f.reports, [
    { kind: 'no-place', pageId: artifactId, reason: 'no-text', current: true },
    { kind: 'no-place', pageId: artifactId, reason: 'utf-16', current: true }]);
  assert.equal(f.signed.length, 0);
});
