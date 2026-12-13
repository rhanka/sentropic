import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { test } from 'node:test';
import { crc32 } from '../server/adapters/zip.ts';
import { MiB, fakeStaging, legacyRouter, uploadReq } from './fixtures/m4-staged.ts';

// M4 wiring — ZIP publication converges on the staged-content service (design
// r2 §4.5): the archive is staged, entries are extracted by random access over
// the pinned version and staged one by one. No entry (and no archive) is ever
// assembled in memory on the active path, and the contracts are unchanged.

const sha = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const u16 = (view: DataView, at: number, value: number) => view.setUint16(at, value, true);
const u32 = (view: DataView, at: number, value: number) => view.setUint32(at, value, true);

/** Builds a real single-disk ZIP (stored or deflated entries), as a client would. */
function buildZip(sources: Array<{ path: string; data: Uint8Array; method?: 0 | 8 }>): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const source of sources) {
    const name = Buffer.from(source.path, 'utf8');
    const method = source.method ?? 8;
    const body = method === 8 ? deflateRawSync(source.data) : Buffer.from(source.data);
    const crc = crc32(source.data);
    const local = Buffer.alloc(30 + name.length);
    const lv = new DataView(local.buffer, local.byteOffset, local.byteLength);
    u32(lv, 0, 0x04034b50); u16(lv, 4, 20); u16(lv, 6, 0x800); u16(lv, 8, method);
    u32(lv, 14, crc); u32(lv, 18, body.length); u32(lv, 22, source.data.length); u16(lv, 26, name.length);
    name.copy(local, 30);
    const central = Buffer.alloc(46 + name.length);
    const cv = new DataView(central.buffer, central.byteOffset, central.byteLength);
    u32(cv, 0, 0x02014b50); u16(cv, 4, 0x031e); u16(cv, 6, 20); u16(cv, 8, 0x800); u16(cv, 10, method);
    u32(cv, 16, crc); u32(cv, 20, body.length); u32(cv, 24, source.data.length); u16(cv, 28, name.length);
    u32(cv, 38, 0o100644 * 0x10000); u32(cv, 42, offset);
    name.copy(central, 46);
    locals.push(local, body);
    centrals.push(central);
    offset += local.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  const ev = new DataView(end.buffer, end.byteOffset, end.byteLength);
  u32(ev, 0, 0x06054b50); u16(ev, 8, sources.length); u16(ev, 10, sources.length);
  u32(ev, 12, directory.length); u32(ev, 16, offset);
  return new Uint8Array(Buffer.concat([...locals, directory, end]));
}

test('publishes a maximum-size ZIP through staged random access, contract unchanged', async () => {
  const staging = fakeStaging();
  const { router, published } = legacyRouter(staging.port);
  const html = new TextEncoder().encode('<!doctype html><title>zip</title>');
  const pads = [0, 1, 2, 3].map((n) => ({ path: `pad${n}.png`, data: new Uint8Array(3.5 * MiB).fill(0x20 + n) }));
  const body = buildZip([{ path: 'index.html', data: html }, ...pads]);
  const response = await router(uploadReq('/upload/publish?title=Zip', body, 'application/zip'));
  assert.equal(response.status, 201, await response.clone().text());
  assert.equal(published.length, 1);
  const files = published[0].files;
  assert.deepEqual(files.map((file) => file.path), ['index.html', 'pad0.png', 'pad1.png', 'pad2.png', 'pad3.png']);
  for (const file of files) {
    assert.equal('bytes' in file, false, `${file.path} handed over as a byte array`);
    const expected = file.path === 'index.html' ? html : pads.find((pad) => pad.path === file.path)!.data;
    assert.equal(file.staged.sha256, sha(expected), file.path);
    assert.equal(file.staged.byteLength, expected.byteLength, file.path);
    assert.equal(file.size, expected.byteLength, file.path);
  }
  assert.ok(staging.largestAppend() <= 5 * MiB, `largest staging part ${staging.largestAppend()}`);
});

test('refuses a malformed archive with the existing invalid_bundle contract', async () => {
  const staging = fakeStaging();
  const { router, published } = legacyRouter(staging.port);
  const response = await router(uploadReq('/upload/publish?title=Bad',
    new TextEncoder().encode('not a zip'), 'application/zip'));
  assert.deepEqual([response.status, await response.json()], [400, { code: 'invalid_bundle' }]);
  assert.equal(published.length, 0);
  assert.equal(staging.objects.size, 0, 'a refused archive must leave no sealed version');
  assert.equal(staging.discarded.length, staging.seals(),
    'every sealed version of a refused archive must be withdrawn');
});

test('withdraws the archive it staged when the bundle is refused before extraction', async () => {
  // M9 — an archive with no entry point is refused on its own metadata, after
  // the archive itself was staged. The refusal must withdraw that version: a
  // refused upload leaves no sealed object and no entry in staging.
  const staging = fakeStaging();
  const { router, published } = legacyRouter(staging.port);
  const body = buildZip([{ path: 'pad0.png', data: new Uint8Array(1024).fill(7) }]);
  const response = await router(uploadReq('/upload/publish?title=NoEntry', body, 'application/zip'));
  assert.deepEqual([response.status, await response.json()], [400, { code: 'invalid_bundle' }]);
  assert.equal(published.length, 0);
  assert.deepEqual(staging.discarded.map((key) => key.split('/').at(-1)), ['archive.zip'],
    'the refused archive must be withdrawn as soon as it is refused');
  assert.equal(staging.objects.size, 0, 'a refused bundle left a sealed staging version behind');
  assert.deepEqual([...staging.objects.keys()], []);
  assert.equal(staging.discarded.length, staging.seals(),
    'every sealed version of a refused bundle must be withdrawn');
});
