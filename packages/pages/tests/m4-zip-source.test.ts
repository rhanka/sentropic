import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createRangeArchiveSource, type PinnedRangeReader } from '../server/adapters/zip-source.ts';

// M4 — remote random access for ZIP ingestion (design r2 §4.5, 192 MiB rule).
// The archive is spooled to private staging and then read through absolute
// offset ranges on its pinned version, so the central directory and the local
// headers are fetched by range instead of the whole archive being held. Every
// range answers exactly the bytes asked for, the existing compressed-archive
// limit is enforced before any read, and abandoning a range cancels the
// upstream body rather than draining it.

const MiB = 1024 * 1024;
const ARCHIVE = Uint8Array.from({ length: 64 * 1024 }, (_, index) => (index * 31 + 7) % 256);

type Recorded = { versionId: string; start: number; endInclusive: number };

function pinnedReader(options: { body?: Uint8Array; chunkBytes?: number; drop?: number } = {}) {
  const ranges: Recorded[] = [];
  const cancelled: number[] = [];
  const body = options.body ?? ARCHIVE;
  const reader: PinnedRangeReader = {
    async open({ versionId, start, endInclusive }) {
      ranges.push({ versionId, start, endInclusive });
      const slice = body.subarray(start, Math.max(start, endInclusive + 1 - (options.drop ?? 0)));
      const chunkBytes = options.chunkBytes ?? 1024;
      return {
        byteLength: slice.byteLength,
        cancel: async () => { cancelled.push(1); },
        stream: (async function* () {
          for (let offset = 0; offset < slice.byteLength; offset += chunkBytes) {
            yield slice.subarray(offset, offset + chunkBytes);
          }
        })(),
      };
    },
  };
  return { reader, ranges, cancelled };
}

async function drain(source: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const parts: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of source) { parts.push(chunk); total += chunk.byteLength; }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.byteLength; }
  return out;
}

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

test('reads an exact byte range from the pinned archive version', async () => {
  const { reader, ranges } = pinnedReader();
  const source = createRangeArchiveSource({ reader, versionId: 'v-archive', size: ARCHIVE.byteLength, maxArchiveBytes: 16 * MiB });
  assert.equal(source.size, ARCHIVE.byteLength);
  const bytes = await drain(source.readStream(1024, 3072));
  assert.equal(bytes.byteLength, 2048);
  assert.equal(sha(bytes), sha(ARCHIVE.subarray(1024, 3072)));
  // Absolute offsets, end-exclusive, always on the captured version.
  assert.deepEqual(ranges, [{ versionId: 'v-archive', start: 1024, endInclusive: 3071 }]);
});

test('refuses an archive above the existing compressed-archive limit', () => {
  const { reader, ranges } = pinnedReader();
  assert.throws(() => createRangeArchiveSource({ reader, versionId: 'v-archive',
    size: 16 * MiB + 1, maxArchiveBytes: 16 * MiB }), /16 MiB|exceeds/i);
  assert.deepEqual(ranges, []);
});

test('refuses an out-of-range or inverted request instead of clamping it', () => {
  const { reader } = pinnedReader();
  const source = createRangeArchiveSource({ reader, versionId: 'v-archive',
    size: ARCHIVE.byteLength, maxArchiveBytes: 16 * MiB });
  assert.throws(() => source.readStream(-1, 10), /range/i);
  assert.throws(() => source.readStream(10, 10), /range/i);
  assert.throws(() => source.readStream(20, 10), /range/i);
  assert.throws(() => source.readStream(0, ARCHIVE.byteLength + 1), /range/i);
});

test('fails closed when the pinned version answers fewer bytes than the range', async () => {
  const { reader } = pinnedReader({ drop: 3 });
  const source = createRangeArchiveSource({ reader, versionId: 'v-archive',
    size: ARCHIVE.byteLength, maxArchiveBytes: 16 * MiB });
  await assert.rejects(drain(source.readStream(0, 4096)), /2048|4096|bytes/i);
});

test('cancels the upstream body when a range is abandoned', async () => {
  const { reader, cancelled } = pinnedReader();
  const source = createRangeArchiveSource({ reader, versionId: 'v-archive',
    size: ARCHIVE.byteLength, maxArchiveBytes: 16 * MiB });
  const iterator = source.readStream(0, ARCHIVE.byteLength)[Symbol.asyncIterator]();
  await iterator.next();
  await iterator.return?.();
  assert.deepEqual(cancelled, [1]);
});

test('yields the upstream chunks without accumulating the archive', async () => {
  const { reader } = pinnedReader({ chunkBytes: 777 });
  const source = createRangeArchiveSource({ reader, versionId: 'v-archive',
    size: ARCHIVE.byteLength, maxArchiveBytes: 16 * MiB });
  let largest = 0;
  let count = 0;
  for await (const chunk of source.readStream(0, ARCHIVE.byteLength)) {
    largest = Math.max(largest, chunk.byteLength);
    count += 1;
  }
  assert.ok(largest <= 777, `one chunk was ${largest} bytes`);
  assert.equal(count, Math.ceil(ARCHIVE.byteLength / 777));
});
