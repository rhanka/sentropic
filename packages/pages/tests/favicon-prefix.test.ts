import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publishedIcon } from '../server/favicon.ts';
import { MAX_PREFIX } from '../server/head-prefix.ts';
import type { ReleaseReaderPort } from '../server/ports.ts';

const origin = 'https://example.test';
const page = { id: 'page-1', releaseId: 'release-1' };
const svg = Buffer.from('<svg/>');

// Fake release store counting the bytes actually served, whole and ranged.
function fakeStore(files: Record<string, Buffer>, ranged = true) {
  const reads = { whole: [] as string[], rangeBytes: 0, ranges: [] as [number, number][] };
  const reader: ReleaseReaderPort = {
    async getFile(_id, _releaseId, path) {
      const bytes = files[path];
      if (!bytes) return null;
      reads.whole.push(path);
      return { contentType: '', bytes };
    },
    ...(ranged ? {
      async getFileRange(_id: string, _releaseId: string, path: string, start: number, endInclusive: number) {
        const bytes = files[path];
        if (!bytes) return null;
        reads.ranges.push([start, endInclusive]);
        const slice = bytes.subarray(start, endInclusive + 1);
        reads.rangeBytes += slice.length;
        return { contentType: '', bytes: Buffer.from(slice) };
      },
    } : {}),
  };
  return { reader, reads };
}

test('icon of a large page is read from the head prefix only, never the whole file', async () => {
  const index = Buffer.from(`<head><link rel="icon" href="/favicon.svg"></head><body>${'<p>x</p>'.repeat(1024 * 1024)}</body>`);
  const { reader, reads } = fakeStore({ 'index.html': index, 'favicon.svg': svg });
  assert.deepEqual(await publishedIcon(reader, page, origin), { type: 'image/svg+xml', bytes: svg });
  assert.deepEqual(reads.ranges, [[0, MAX_PREFIX - 1]]);
  assert.equal(reads.rangeBytes, MAX_PREFIX);
  assert.equal(reads.whole.includes('index.html'), false);
});

test('icon on a small page is found through the range read', async () => {
  const index = Buffer.from('<head><link rel="icon" href="/favicon.svg"></head><p>x</p>');
  const { reader, reads } = fakeStore({ 'index.html': index, 'favicon.svg': svg });
  assert.deepEqual(await publishedIcon(reader, page, origin), { type: 'image/svg+xml', bytes: svg });
  assert.equal(reads.rangeBytes, index.length);
});

test('no icon is discovered beyond the head prefix', async () => {
  const padding = '<meta name="x" content="pad">'.repeat(40_000);
  const index = Buffer.from(`<head>${padding}<link rel="icon" href="/favicon.svg"></head><body>x</body>`);
  const { reader, reads } = fakeStore({ 'index.html': index, 'favicon.svg': svg });
  assert.equal(await publishedIcon(reader, page, origin), undefined);
  assert.equal(reads.rangeBytes, MAX_PREFIX);
  assert.equal(reads.whole.includes('index.html'), false);
});

test('a multi-byte character cut at the prefix boundary gives the icon or none, never a crash', async () => {
  const pre = Buffer.from('<head><link rel="icon" href="/favicon.svg"><!--');
  const count = Math.floor((MAX_PREFIX - 1 - pre.length) / 2);
  const filler = (MAX_PREFIX - 1 - pre.length) % 2 === 1 ? 'x' : '';
  const index = Buffer.concat([
    pre, Buffer.from(`${filler}${'é'.repeat(count)}é--></head><body>${'y'.repeat(4096)}</body>`),
  ]);
  const { reader, reads } = fakeStore({ 'index.html': index, 'favicon.svg': svg });
  assert.deepEqual(await publishedIcon(reader, page, origin), { type: 'image/svg+xml', bytes: svg });
  assert.equal(reads.rangeBytes, MAX_PREFIX);
});

test('an icon href cut by the prefix boundary yields no icon instead of a wrong file', async () => {
  const before = '<head><meta name="x" content="';
  const after = '"><link rel="icon" href="/caf';
  const count = Math.floor((MAX_PREFIX - 1 - before.length - after.length) / 2);
  const filler = (MAX_PREFIX - 1 - before.length - after.length) % 2 === 1 ? 'x' : '';
  const index = Buffer.from(`<head><meta name="x" content="${filler}${'x'.repeat(count * 2)}"><link rel="icon" href="/caf`, 'utf8');
  const full = Buffer.concat([index, Buffer.from('é.svg"></head><body>x</body>')]);
  const { reader } = fakeStore({ 'index.html': full, 'café.svg': svg });
  assert.equal(await publishedIcon(reader, page, origin), undefined);
});

test('a data: URI longer than the prefix is never served truncated', async () => {
  const data = `data:image/svg+xml;base64,${'QUJD'.repeat(700_000)}`;
  const index = Buffer.from(
    `<head><link rel="icon" href="/a.svg"><link rel="icon" href="${data}"></head><body>x</body>`);
  const { reader, reads } = fakeStore({ 'index.html': index, 'a.svg': svg });
  assert.deepEqual(await publishedIcon(reader, page, origin), { type: 'image/svg+xml', bytes: svg });
  assert.equal(reads.rangeBytes, MAX_PREFIX);

  const sole = Buffer.from(`<head><link rel="icon" href="${data}"></head><body>x</body>`);
  const second = fakeStore({ 'index.html': sole });
  assert.equal(await publishedIcon(second.reader, page, origin), undefined);
});

test('without a range read the legacy whole-file reader keeps working', async () => {
  const index = Buffer.from(`<head><link rel="icon" href="/favicon.svg"></head><body>${'<p>x</p>'.repeat(4096)}</body>`);
  const { reader, reads } = fakeStore({ 'index.html': index, 'favicon.svg': svg }, false);
  assert.deepEqual(await publishedIcon(reader, page, origin), { type: 'image/svg+xml', bytes: svg });
  assert.deepEqual(reads.whole, ['index.html', 'favicon.svg']);
});
