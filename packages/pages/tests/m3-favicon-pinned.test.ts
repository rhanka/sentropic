import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pinnedIconReader, publishedIcon } from '../server/favicon.ts';

// M3 — the favicon reads one published icon through bounded, version-pinned
// ranges. A release file that pins no version has no icon: the latest object
// behind a key is never substituted for the pinned bytes.

const PAGE = 'e3ac5ba5-8ee3-47a0-8f82-16ca40c85bbc';
const RELEASE = 'b2c46f6c-1f4a-4a2b-9f36-3f1c2f5f9f11';
const ORIGIN = 'https://page.example.test';
const INDEX_CAP = 1024 * 1024;
const ICON_CAP = 256 * 1024;

const html = (extra = '') => Buffer.from(`<head><link rel="icon" href="/favicon.svg"></head>${extra}<body>x</body>`);
const svg = Buffer.from('<svg>icon</svg>');

type Opened = { path: string; versionId: string; range?: { start: number; endInclusive: number } };

function pinnedReader(files: Record<string, Buffer>, versions: Record<string, string | undefined>) {
  const opened: Opened[] = [];
  let whole = 0;
  const reader = {
    async getFile(): Promise<never> {
      whole += 1;
      throw new Error('whole-object read attempted');
    },
    async openFile(_page: string, _release: string, path: string, input: { versionId: string;
      range?: { start: number; endInclusive: number } }) {
      opened.push({ path, versionId: input.versionId, ...(input.range === undefined ? {} : { range: input.range }) });
      const bytes = files[path];
      if (!bytes || versions[path] !== input.versionId) return null;
      const slice = input.range === undefined ? bytes : bytes.subarray(input.range.start, input.range.endInclusive + 1);
      return { contentType: 'image/svg+xml', size: bytes.length, versionId: input.versionId,
        stream: (async function* () { yield slice; })() };
    },
  };
  return { reader, opened, whole: () => whole };
}

function iconPage(files: Record<string, Buffer>, versions: Record<string, string | undefined>) {
  return { id: PAGE, releaseId: RELEASE, files: Object.entries(files).map(([path, bytes]) => ({
    path, mime: path.endsWith('.html') ? 'text/html' : 'image/svg+xml', size: bytes.length,
    ...(versions[path] === undefined ? {} : { versionId: versions[path] }),
  })) };
}

test('reads the head prefix and the icon through bounded, pinned ranges only', async () => {
  const index = html('<body>' + 'x'.repeat(2 * 1024 * 1024));
  const files = { 'index.html': index, 'favicon.svg': svg };
  const versions = { 'index.html': 'v-index', 'favicon.svg': 'v-icon' };
  const { reader, opened, whole } = pinnedReader(files, versions);
  const icon = await publishedIcon(pinnedIconReader(reader, iconPage(files, versions)), ORIGIN);
  assert.deepEqual(icon, { type: 'image/svg+xml', bytes: svg });
  assert.equal(whole(), 0, 'the whole-object capability is never used');
  assert.deepEqual(opened, [
    { path: 'index.html', versionId: 'v-index', range: { start: 0, endInclusive: INDEX_CAP - 1 } },
    { path: 'favicon.svg', versionId: 'v-icon', range: { start: 0, endInclusive: svg.length - 1 } },
  ]);
});

test('publishes no icon for a release file that pins no version', async () => {
  const files = { 'index.html': html(), 'favicon.svg': svg };
  const versions = { 'index.html': 'v-index', 'favicon.svg': undefined };
  const { reader, opened, whole } = pinnedReader(files, versions);
  const icon = await publishedIcon(pinnedIconReader(reader, iconPage(files, versions)), ORIGIN);
  assert.equal(icon, undefined);
  assert.equal(whole(), 0, 'an unpinned file never falls back to the latest object');
  assert.deepEqual(opened.map(({ path }) => path), ['index.html']);
});

test('never opens an icon larger than the icon cap', async () => {
  const big = Buffer.alloc(ICON_CAP + 1, 0x61);
  const files = { 'index.html': html(), 'favicon.svg': big };
  const versions = { 'index.html': 'v-index', 'favicon.svg': 'v-icon' };
  const { reader, opened } = pinnedReader(files, versions);
  assert.equal(await publishedIcon(pinnedIconReader(reader, iconPage(files, versions)), ORIGIN), undefined);
  assert.deepEqual(opened.map(({ path }) => path), ['index.html']);
});

test('serves an icon that exactly fills the cap', async () => {
  const exact = Buffer.alloc(ICON_CAP, 0x61);
  const files = { 'index.html': html(), 'favicon.svg': exact };
  const versions = { 'index.html': 'v-index', 'favicon.svg': 'v-icon' };
  const { reader, opened } = pinnedReader(files, versions);
  assert.deepEqual(await publishedIcon(pinnedIconReader(reader, iconPage(files, versions)), ORIGIN),
    { type: 'image/svg+xml', bytes: exact });
  assert.deepEqual(opened.at(-1), { path: 'favicon.svg', versionId: 'v-icon',
    range: { start: 0, endInclusive: ICON_CAP - 1 } });
});

test('keeps data URIs and cross-origin hrefs off the storage path', async () => {
  const data = Buffer.from('<svg>inline</svg>');
  const href = `data:image/svg+xml;base64,${data.toString('base64')}`;
  const files = { 'index.html': Buffer.from(`<head><link rel="icon" href="${href}"></head><p>x</p>`) };
  const versions = { 'index.html': 'v-index' };
  const { reader, opened } = pinnedReader(files, versions);
  assert.deepEqual(await publishedIcon(pinnedIconReader(reader, iconPage(files, versions)), ORIGIN),
    { type: 'image/svg+xml', bytes: data });
  assert.deepEqual(opened.map(({ path }) => path), ['index.html']);
});

test('closes the index prefix read at the cap', async () => {
  // A 2 MiB index served as 64 KiB chunks: the reader stops at the prefix cap
  // and closes the pinned body instead of abandoning it mid-stream.
  const chunk = Buffer.alloc(64 * 1024, 0x20);
  const chunks = Array.from({ length: 32 }, () => new Uint8Array(chunk));
  const probe = { returned: 0, served: 0 };
  const stream: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      let index = 0;
      return {
        async next() {
          if (index >= chunks.length) return { done: true, value: undefined };
          probe.served += chunks[index].byteLength;
          return { done: false, value: chunks[index++] };
        },
        async return() {
          probe.returned += 1;
          return { done: true, value: undefined };
        },
      };
    },
  };
  const reader = {
    async getFile(): Promise<never> {
      throw new Error('whole-object read attempted');
    },
    async openFile() {
      return { contentType: 'text/html', size: chunks.length * chunk.byteLength, versionId: 'v-index', stream };
    },
  };
  const files = { 'index.html': Buffer.alloc(2 * 1024 * 1024, 0x20) };
  const versions = { 'index.html': 'v-index' };
  assert.equal(await publishedIcon(pinnedIconReader(reader, iconPage(files, versions)), 'https://page.example.test'),
    undefined);
  assert.equal(probe.returned, 1, 'the truncated prefix read is closed');
  assert.equal(probe.served, 1024 * 1024, 'the prefix read never asks for a byte past the cap');
});

test('refuses an icon whose stream is shorter than the pinned length', async () => {
  const files = { 'index.html': html(), 'favicon.svg': svg };
  const versions = { 'index.html': 'v-index', 'favicon.svg': 'v-icon' };
  const reader = {
    async getFile(): Promise<never> {
      throw new Error('whole-object read attempted');
    },
    async openFile(_page: string, _release: string, _path: string, input: { versionId: string }) {
      return { contentType: 'image/svg+xml', size: svg.length, versionId: input.versionId,
        stream: (async function* () { yield svg.subarray(0, 3); })() };
    },
  };
  assert.equal(await publishedIcon(pinnedIconReader(reader, iconPage(files, versions)), 'https://page.example.test'),
    undefined, 'a short stream never becomes the published icon');
});
