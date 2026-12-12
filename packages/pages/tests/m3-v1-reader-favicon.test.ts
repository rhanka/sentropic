import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ContentResponse } from '@sentropic/artifacts/content/handler';
import { pinnedIconBytes } from '../server/v1/reader.ts';

// M3 — the v1 reader answers its favicon from one bounded, version-pinned
// prefix read. Every rejected answer closes the pinned stream: a reader that
// only consumes the answers it serves would leave the S3 response (and its
// socket) open on every unpinned, oversized or malformed read.

const ICON_CAP = 256 * 1024;
const SVG = Buffer.from('<svg>icon</svg>');

type Probe = { next: number; returned: number; closed: boolean; served: number };

/** A pinned body that records what the reader did with it. */
function body(chunks: Uint8Array[]): { stream: AsyncIterable<Uint8Array>; probe: Probe } {
  const probe: Probe = { next: 0, returned: 0, closed: false, served: 0 };
  const stream: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]() {
      let index = 0;
      return {
        async next() {
          probe.next += 1;
          if (index >= chunks.length) {
            probe.closed = true;
            return { done: true, value: undefined };
          }
          const value = chunks[index];
          index += 1;
          probe.served += value.byteLength;
          return { done: false, value };
        },
        async return() {
          probe.returned += 1;
          probe.closed = true;
          return { done: true, value: undefined };
        },
      };
    },
  };
  return { stream, probe };
}

const prefixAnswer = (contentRange: string, chunks: Uint8Array[]): { answer: ContentResponse; probe: Probe } => {
  const { stream, probe } = body(chunks);
  return { answer: { status: 206, headers: { 'content-range': contentRange }, stream }, probe };
};

test('serves the pinned icon from one bounded prefix read and closes it', async () => {
  const { stream, probe } = body([SVG]);
  const open = pinnedIconBytes(async () => ({
    status: 206, headers: { 'content-range': `bytes 0-${SVG.length - 1}/${SVG.length}` }, stream,
  }));
  const bytes = await open('/favicon.svg', { cap: ICON_CAP, truncate: false });
  assert.deepEqual(Buffer.from(bytes ?? new Uint8Array()), SVG);
  assert.equal(probe.closed, true, 'the consumed stream is closed');
  assert.equal(probe.next, 1, 'the verified prefix is read once, never a byte past it');
});

test('closes the read when a release file has no bytes', async () => {
  const { answer, probe } = prefixAnswer('bytes 0-0/0', []);
  const bytes = await pinnedIconBytes(async () => answer)('/favicon.svg', { cap: ICON_CAP, truncate: false });
  assert.equal(bytes, null);
  assert.equal(probe.returned, 1, 'an empty pinned file still closes its body');
  assert.equal(probe.served, 0);
});

test('closes an oversized icon read instead of leaving the pinned stream open', async () => {
  const big = Buffer.alloc(ICON_CAP + 1, 0x61);
  const { answer, probe } = prefixAnswer(`bytes 0-${ICON_CAP - 1}/${big.length}`, [big.subarray(0, ICON_CAP)]);
  const bytes = await pinnedIconBytes(async () => answer)('/favicon.svg', { cap: ICON_CAP, truncate: false });
  assert.equal(bytes, null, 'an icon larger than the cap is never served');
  assert.equal(probe.returned, 1, 'the opened range is closed, not abandoned');
});

test('closes the read when storage answers the whole object', async () => {
  const { stream, probe } = body([SVG]);
  const bytes = await pinnedIconBytes(async () => ({
    status: 200, headers: { 'content-length': String(SVG.length) }, bytes: SVG, stream,
  }))('/favicon.svg', { cap: ICON_CAP, truncate: false });
  assert.equal(bytes, null, 'a whole-object answer is never a pinned prefix');
  assert.equal(probe.returned, 1, 'the whole-object body is closed');
  assert.equal(probe.served, 0);
});

test('closes the read when Content-Range does not name the requested prefix', async () => {
  const { answer, probe } = prefixAnswer(`bytes 1-${SVG.length}/${SVG.length}`, [SVG.subarray(1)]);
  const bytes = await pinnedIconBytes(async () => answer)('/favicon.svg', { cap: ICON_CAP, truncate: false });
  assert.equal(bytes, null);
  assert.equal(probe.returned, 1);
});

test('never serves a body shorter than the verified prefix', async () => {
  const short = SVG.subarray(0, 4);
  const { answer, probe } = prefixAnswer(`bytes 0-${SVG.length - 1}/${SVG.length}`, [short]);
  const bytes = await pinnedIconBytes(async () => answer)('/favicon.svg', { cap: ICON_CAP, truncate: false });
  assert.equal(bytes, null, 'a short read never becomes an icon');
  assert.equal(probe.closed, true);
});
