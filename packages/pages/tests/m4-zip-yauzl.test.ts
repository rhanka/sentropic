import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { test } from 'node:test';
import { crc32 } from '../server/adapters/zip.ts';
import { createRangeArchiveSource, type PinnedRangeReader } from '../server/adapters/zip-source.ts';
import { extractArchive, type ArchiveEntryInfo } from '../server/adapters/zip-yauzl.ts';

// M4 — ZIP random access through yauzl over version-pinned ranges (design r2
// §4.5, 192 MiB rule). The central directory and the local headers are fetched
// by absolute range on the pinned archive version; entries are decompressed one
// at a time and streamed to the caller, so neither the archive nor a decompressed
// entry is ever assembled. Every existing archive limit and the V0-1 entry
// policy keep applying, and entry bytes are reconciled against the central
// directory before they are trusted.

const MiB = 1024 * 1024;

type Source = { path: string; data: Uint8Array; method?: 0 | 8; crc?: number; unixMode?: number };

const u16 = (view: DataView, at: number, value: number) => view.setUint16(at, value, true);
const u32 = (view: DataView, at: number, value: number) => view.setUint32(at, value, true);

/** Builds a real single-disk ZIP, so the reader meets the format yauzl parses. */
function buildZip(sources: readonly Source[]): Uint8Array {
  return buildZipLayout(sources).body;
}

/** The same archive plus the offsets of its local headers and central records. */
function buildZipLayout(sources: readonly Source[]): { body: Uint8Array; locals: number[]; centrals: number[] } {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  const localOffsets: number[] = [];
  let offset = 0;
  for (const source of sources) {
    const name = Buffer.from(source.path, 'utf8');
    const method = source.method ?? 8;
    const body = method === 8 ? deflateRawSync(source.data) : Buffer.from(source.data);
    const crc = source.crc ?? crc32(source.data);
    const local = Buffer.alloc(30 + name.length);
    const lv = new DataView(local.buffer, local.byteOffset, local.byteLength);
    u32(lv, 0, 0x04034b50); u16(lv, 4, 20); u16(lv, 6, 0x800); u16(lv, 8, method);
    u32(lv, 14, crc); u32(lv, 18, body.length); u32(lv, 22, source.data.length); u16(lv, 26, name.length);
    name.copy(local, 30);
    const central = Buffer.alloc(46 + name.length);
    const cv = new DataView(central.buffer, central.byteOffset, central.byteLength);
    u32(cv, 0, 0x02014b50); u16(cv, 4, 0x031e); u16(cv, 6, 20); u16(cv, 8, 0x800); u16(cv, 10, method);
    u32(cv, 16, crc); u32(cv, 20, body.length); u32(cv, 24, source.data.length); u16(cv, 28, name.length);
    u32(cv, 38, (source.unixMode ?? 0o100644) * 0x10000); u32(cv, 42, offset);
    name.copy(central, 46);
    localOffsets.push(offset);
    locals.push(local, body);
    centrals.push(central);
    offset += local.length + body.length;
  }
  const directoryStart = offset;
  let cursor = directoryStart;
  const centralOffsets = centrals.map((central) => {
    const at = cursor;
    cursor += central.length;
    return at;
  });
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  const ev = new DataView(end.buffer, end.byteOffset, end.byteLength);
  u32(ev, 0, 0x06054b50); u16(ev, 8, sources.length); u16(ev, 10, sources.length);
  u32(ev, 12, directory.length); u32(ev, 16, offset);
  return { body: new Uint8Array(Buffer.concat([...locals, directory, end])),
    locals: localOffsets, centrals: centralOffsets };
}

type Range = { versionId: string; start: number; endInclusive: number };

function pinnedReader(body: Uint8Array, chunkBytes = 4096) {
  const ranges: Range[] = [];
  const reader: PinnedRangeReader = {
    async open({ versionId, start, endInclusive }) {
      ranges.push({ versionId, start, endInclusive });
      const slice = body.subarray(start, endInclusive + 1);
      return {
        byteLength: slice.byteLength,
        stream: (async function* () {
          for (let at = 0; at < slice.byteLength; at += chunkBytes) yield slice.subarray(at, at + chunkBytes);
        })(),
      };
    },
  };
  return { reader, ranges };
}

function sourceFor(body: Uint8Array, maxArchiveBytes = 16 * MiB) {
  const { reader, ranges } = pinnedReader(body);
  return { source: createRangeArchiveSource({ reader, versionId: 'v-archive', size: body.byteLength, maxArchiveBytes }), ranges };
}

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** Extracts through the reader, returning each entry's bytes as the sink saw them. */
async function extract(body: Uint8Array) {
  const { source, ranges } = sourceFor(body);
  const seen: Array<{ entry: ArchiveEntryInfo; bytes: Uint8Array; chunks: number; largest: number }> = [];
  const summary = await extractArchive(source, async (entry, bytes) => {
    const parts: Uint8Array[] = [];
    let largest = 0;
    for await (const chunk of bytes) {
      parts.push(chunk);
      largest = Math.max(largest, chunk.byteLength);
    }
    seen.push({ entry, bytes: new Uint8Array(Buffer.concat(parts)), chunks: parts.length, largest });
  });
  return { seen, summary, ranges };
}

const PAGE = new TextEncoder().encode('<html><body>milestone four</body></html>');
const SHEET = new TextEncoder().encode('.a{color:#333}');

test('decompresses every entry from the pinned range source only', async () => {
  const pad = new Uint8Array(512 * 1024).fill(7);
  const body = buildZip([
    { path: 'index.html', data: PAGE },
    { path: 'site.css', data: SHEET, method: 0 },
    { path: 'pad.png', data: pad, method: 0 },
  ]);
  const { seen, summary, ranges } = await extract(body);
  assert.deepEqual(seen.map((row) => row.entry.path), ['index.html', 'site.css', 'pad.png']);
  assert.equal(sha(seen[0].bytes), sha(PAGE));
  assert.equal(sha(seen[1].bytes), sha(SHEET));
  assert.equal(sha(seen[2].bytes), sha(pad));
  assert.equal(summary.entryCount, 3);
  // Every byte came from a range on the captured version, no range asked for
  // the whole archive, and the parse starts at the tail (end of central
  // directory) rather than at offset 0.
  assert.ok(ranges.length >= 2, `only ${ranges.length} range requests`);
  for (const range of ranges) assert.equal(range.versionId, 'v-archive');
  assert.ok(ranges.every((range) => range.endInclusive - range.start + 1 < body.byteLength));
  assert.ok(ranges[0].start > 0, 'the central directory was not read from the tail');
});

test('a stored entry keeps its declared size and CRC', async () => {
  const body = buildZip([{ path: 'index.html', data: PAGE, method: 0 }]);
  const { seen } = await extract(body);
  assert.equal(seen[0].entry.declaredSize, PAGE.byteLength);
  assert.equal(seen[0].entry.crc32, crc32(PAGE));
});

test('refuses an entry whose bytes disagree with its central-directory CRC', async () => {
  const body = buildZip([{ path: 'index.html', data: PAGE, crc: crc32(PAGE) ^ 0xff }]);
  await assert.rejects(() => extract(body), /CRC|corrupt/i);
});

test('streams a large entry instead of assembling it', async () => {
  const big = Uint8Array.from({ length: 3 * MiB }, (_, index) => index % 251);
  const body = buildZip([{ path: 'index.html', data: big }]);
  const { seen } = await extract(body);
  assert.equal(sha(seen[0].bytes), sha(big));
  assert.ok(seen[0].chunks > 1, 'the entry arrived as one chunk');
  assert.ok(seen[0].largest <= 64 * 1024, `one chunk was ${seen[0].largest} bytes`);
});

test('refuses an oversized archive before any range request', async () => {
  const body = buildZip([{ path: 'index.html', data: PAGE }]);
  const { reader, ranges } = pinnedReader(body);
  assert.throws(() => createRangeArchiveSource({ reader, versionId: 'v-archive',
    size: 16 * MiB + 1, maxArchiveBytes: 16 * MiB }), /exceeds/i);
  assert.deepEqual(ranges, []);
});


test('keeps the existing entry policy: root index, uniqueness, paths, encryption', async () => {
  await assert.rejects(() => extract(buildZip([{ path: 'page.html', data: PAGE }])), /index\.html/i);
  await assert.rejects(() => extract(buildZip([
    { path: 'index.html', data: PAGE }, { path: 'index.html', data: PAGE },
  ])), /unique/i);
  await assert.rejects(() => extract(buildZip([
    { path: 'index.html', data: PAGE }, { path: '../escape.html', data: SHEET },
  ])), /outside|invalid relative path/i);
  await assert.rejects(() => extract(buildZip([
    { path: 'index.html', data: PAGE }, { path: 'link.html', data: SHEET, unixMode: 0o120777 },
  ])), /regular files|directories/i);
});

test('enforces the existing unpacked budgets', async () => {
  // Five 3.5 MiB entries: each is inside the per-file cap, the release is not
  // inside its 16 MiB budget.
  const part = new Uint8Array(3.5 * MiB);
  const entries = Array.from({ length: 5 }, (_, index) => ({ path: `part-${index}.css`, data: part }));
  await assert.rejects(() => extract(buildZip([{ path: 'index.html', data: PAGE }, ...entries])), /16 MiB/i);
});

test('refuses an entry larger than the per-file cap before inflating it', async () => {
  const body = buildZip([
    { path: 'index.html', data: PAGE },
    { path: 'huge.png', data: new Uint8Array(5 * MiB), method: 0 },
  ]);
  await assert.rejects(() => extract(body), /4 MiB/i);
});

/** Builds a one-entry archive that carries a data descriptor (flag 0x08). */
function buildZipWithDescriptor(data: Uint8Array): { body: Uint8Array; descriptorAt: number } {
  const name = Buffer.from('index.html', 'utf8');
  const body = deflateRawSync(data);
  const crc = crc32(data);
  const local = Buffer.alloc(30 + name.length + body.length);
  const lv = new DataView(local.buffer, local.byteOffset, local.byteLength);
  u32(lv, 0, 0x04034b50); u16(lv, 4, 20); u16(lv, 6, 0x808); u16(lv, 8, 8); u16(lv, 26, name.length);
  name.copy(local, 30);
  Buffer.from(body).copy(local, 30 + name.length);
  const descriptorAt = 30 + name.length + body.length;
  const descriptor = Buffer.alloc(16);
  const dv = new DataView(descriptor.buffer, descriptor.byteOffset, descriptor.byteLength);
  u32(dv, 0, 0x08074b50); u32(dv, 4, crc); u32(dv, 8, body.length); u32(dv, 12, data.length);
  const central = Buffer.alloc(46 + name.length);
  const cv = new DataView(central.buffer, central.byteOffset, central.byteLength);
  u32(cv, 0, 0x02014b50); u16(cv, 4, 0x031e); u16(cv, 6, 20); u16(cv, 8, 0x808); u16(cv, 10, 8);
  u32(cv, 16, crc); u32(cv, 20, body.length); u32(cv, 24, data.length); u16(cv, 28, name.length);
  u32(cv, 38, 0o100644 * 0x10000); u32(cv, 42, 0);
  name.copy(central, 46);
  const end = Buffer.alloc(22);
  const ev = new DataView(end.buffer, end.byteOffset, end.byteLength);
  u32(ev, 0, 0x06054b50); u16(ev, 8, 1); u16(ev, 10, 1);
  u32(ev, 12, central.length); u32(ev, 16, descriptorAt + 16);
  return { body: new Uint8Array(Buffer.concat([local, descriptor, central, end])), descriptorAt };
}

/** Builds a one-entry archive that carries a data descriptor (flag 0x08). */
function buildZipWithDescriptor(data: Uint8Array): { body: Uint8Array; descriptorAt: number } {
  const name = Buffer.from('index.html', 'utf8');
  const body = deflateRawSync(data);
  const crc = crc32(data);
  const local = Buffer.alloc(30 + name.length + body.length);
  const lv = new DataView(local.buffer, local.byteOffset, local.byteLength);
  u32(lv, 0, 0x04034b50); u16(lv, 4, 20); u16(lv, 6, 0x808); u16(lv, 8, 8); u16(lv, 26, name.length);
  name.copy(local, 30);
  Buffer.from(body).copy(local, 30 + name.length);
  const descriptorAt = 30 + name.length + body.length;
  const descriptor = Buffer.alloc(16);
  const dv = new DataView(descriptor.buffer, descriptor.byteOffset, descriptor.byteLength);
  u32(dv, 0, 0x08074b50); u32(dv, 4, crc); u32(dv, 8, body.length); u32(dv, 12, data.length);
  const central = Buffer.alloc(46 + name.length);
  const cv = new DataView(central.buffer, central.byteOffset, central.byteLength);
  u32(cv, 0, 0x02014b50); u16(cv, 4, 0x031e); u16(cv, 6, 20); u16(cv, 8, 0x808); u16(cv, 10, 8);
  u32(cv, 16, crc); u32(cv, 20, body.length); u32(cv, 24, data.length); u16(cv, 28, name.length);
  u32(cv, 38, 0o100644 * 0x10000); u32(cv, 42, 0);
  name.copy(central, 46);
  const end = Buffer.alloc(22);
  const ev = new DataView(end.buffer, end.byteOffset, end.byteLength);
  u32(ev, 0, 0x06054b50); u16(ev, 8, 1); u16(ev, 10, 1);
  u32(ev, 12, central.length); u32(ev, 16, descriptorAt + 16);
  return { body: new Uint8Array(Buffer.concat([local, descriptor, central, end])), descriptorAt };
}

test('reconciles each local header with the central directory', async () => {
  const layout = buildZipLayout([{ path: 'index.html', data: PAGE }]);
  const method = Uint8Array.from(layout.body);
  new DataView(method.buffer).setUint16(layout.locals[0] + 8, 0, true); // central says deflate
  await assert.rejects(() => extract(method), /method/i);
  const flags = Uint8Array.from(layout.body);
  new DataView(flags.buffer).setUint16(layout.locals[0] + 6, 0, true); // central says 0x800
  await assert.rejects(() => extract(flags), /flags/i);
  const sizes = Uint8Array.from(layout.body);
  new DataView(sizes.buffer).setUint32(layout.locals[0] + 22, PAGE.byteLength + 1, true);
  await assert.rejects(() => extract(sizes), /size|corrupt/i);
});

test('validates the data descriptor against the central directory', async () => {
  const { body, descriptorAt } = buildZipWithDescriptor(PAGE);
  const { seen } = await extract(body);
  assert.equal(sha(seen[0].bytes), sha(PAGE));
  const corrupt = Uint8Array.from(body);
  new DataView(corrupt.buffer).setUint32(descriptorAt + 4, crc32(PAGE) ^ 0xff, true);
  await assert.rejects(() => extract(corrupt), /descriptor/i);
  const mismatched = Uint8Array.from(body);
  new DataView(mismatched.buffer).setUint32(descriptorAt + 8, 0xffff, true);
  await assert.rejects(() => extract(mismatched), /descriptor/i);
});

test('refuses to count an entry the sink did not drain', async () => {
  const body = buildZip([{ path: 'index.html', data: PAGE }]);
  const { source } = sourceFor(body);
  await assert.rejects(() => extractArchive(source, async () => { /* never iterates the bytes */ }),
    /consumed whole/i);
});

test('visits entries sequentially in central-directory order', async () => {
  const names = ['index.html', 'a.css', 'b.css', 'c.css'];
  const body = buildZip(names.map((path) => ({ path, data: path === 'index.html' ? PAGE : SHEET })));
  const { seen } = await extract(body);
  assert.deepEqual(seen.map((row) => row.entry.path), names);
});
