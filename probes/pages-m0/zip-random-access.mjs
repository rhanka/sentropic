// M0 probe B: ZIP random-access feasibility (design section 4.5).
// Builds a fixture archive, then opens it through range reads only
// (pread): tail read for EOCD, central-directory reads, one entry read.
// Reports bytes actually read vs archive size. This is the exact access
// pattern yauzl fromRandomAccessReader needs over S3 Range requests
// (adapter translates read(offset, length) to a version/range GET).
// Fixture generation may buffer; the reader path under test never does.
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { openSync, readSync, writeSync, closeSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
const crc32 = (d) => { let c = 0xffffffff; for (const b of d) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

function buildZip(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameB = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const method = 8;
    const comp = deflateRawSync(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameB.length, 26);
    locals.push(lh, nameB, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(method, 10); ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameB.length, 28); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameB);
    offset += 30 + nameB.length + comp.length;
  }
  const cdSize = centrals.reduce((a, b) => a + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdSize, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, eocd]);
}

const entries = [
  { name: 'index.html', data: Buffer.from('<!doctype html><title>probe</title>' + 'x'.repeat(5000)) },
  { name: 'assets/big.bin', data: randomBytes(4 * 1024 * 1024) },
  { name: 'assets/small.txt', data: Buffer.from('hello random access') },
];
const zip = buildZip(entries);
const dir = mkdtempSync(join(tmpdir(), 'm0zip-'));
try {
  const path = join(dir, 'fixture.zip');
  const fd = openSync(path, 'w');
  writeSync(fd, zip); closeSync(fd);

  let bytesRead = 0, reads = 0;
  function pread(fd, offset, length) {
    const buf = Buffer.alloc(length);
    const n = readSync(fd, buf, 0, length, offset);
    bytesRead += n; reads++;
    return buf.subarray(0, n);
  }

  const rfd = openSync(path, 'r');
  const size = zip.length;
  // 1. Tail read: last min(size, 64 KiB + 22) bytes to find EOCD.
  const tailLen = Math.min(size, 65536 + 22);
  const tail = pread(rfd, size - tailLen, tailLen);
  let eocdPos = -1;
  for (let p = tail.length - 22; p >= 0; p--) {
    if (tail.readUInt32LE(p) === 0x06054b50 && p + 22 + tail.readUInt16LE(p + 20) === tail.length) { eocdPos = size - tailLen + p; break; }
  }
  if (eocdPos < 0) throw new Error('EOCD not found');
  // 2. Central directory via range reads.
  const cdSize = pread(rfd, eocdPos + 12, 4).readUInt32LE(0);
  const cdOffset = pread(rfd, eocdPos + 16, 4).readUInt32LE(0);
  const count = pread(rfd, eocdPos + 10, 2).readUInt16LE(0);
  const cd = pread(rfd, cdOffset, cdSize);
  const found = [];
  for (let p = 0; p < cd.length;) {
    if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error('bad central signature');
    const method = cd.readUInt16LE(p + 10);
    const compSize = cd.readUInt32LE(p + 20);
    const nameLen = cd.readUInt16LE(p + 28);
    const extraLen = cd.readUInt16LE(p + 30);
    const commentLen = cd.readUInt16LE(p + 32);
    const localOffset = cd.readUInt32LE(p + 42);
    const name = cd.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    found.push({ name, method, compSize, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }
  // 3. One entry data read via local header offset + range read, then inflate.
  const target = found.find((e) => e.name === 'assets/small.txt');
  const lh = pread(rfd, target.localOffset, 30);
  const nameLen = lh.readUInt16LE(26), extraLen = lh.readUInt16LE(28);
  const data = pread(rfd, target.localOffset + 30 + nameLen + extraLen, target.compSize);
  const inflated = inflateRawSync(data);
  closeSync(rfd);
  console.log(`archive-bytes=${size} entries=${count} found=${found.map((e) => e.name).join(',')}`);
  console.log(`range-reads=${reads} bytes-read=${bytesRead} read-ratio=${(bytesRead / size).toFixed(4)}`);
  console.log(`entry-inflated=${JSON.stringify(inflated.toString('utf8'))}`);
  if (count !== 3 || inflated.toString('utf8') !== 'hello random access') throw new Error('probe mismatch');
  console.log('PROBE-B PASS');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
