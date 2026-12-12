import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { MiB, buildZip, fakeStaging, legacyRouter } from './fixtures/m4-staged.ts';
import { site } from './fixtures/v0/server-http.ts';
import { createRawRouter } from '../server/router.ts';
import type { PageMetadata } from '../server/ports.ts';

// M4 wiring — slow ingestion and simultaneous reader traffic stay bounded
// (design r2 §4.4/§4.7): while a client drips its body, staging parts are
// already flushed (the body is not read whole first), the in-flight gap
// between what the source yielded and what staging appended stays within one
// part, and a pinned reader is served to completion in the middle.

test('slow ingestion stages incrementally while a pinned reader is served', async () => {
  let appended = 0;
  const staging = fakeStaging((chunk) => { appended += chunk.byteLength; });
  const { router, published } = legacyRouter(staging.port);
  const chunkBytes = MiB;
  const archive = buildZip([
    { path: 'index.html', data: new TextEncoder().encode('<p>slow</p>') },
    { path: 'a.png', data: new Uint8Array(3.5 * MiB).fill(0x61), method: 0 },
    { path: 'b.png', data: new Uint8Array(3.5 * MiB).fill(0x62), method: 0 },
  ]);
  const chunks: Uint8Array[] = [];
  for (let at = 0; at < archive.byteLength; at += chunkBytes) chunks.push(archive.subarray(at, at + chunkBytes));
  let yielded = 0;
  let releaseGate: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  async function* drip() {
    for (const [index, chunk] of chunks.entries()) {
      if (index === 6) await gate;
      yielded += chunk.byteLength;
      yield chunk;
    }
  }
  const req = new IncomingMessage(new Socket());
  req.method = 'POST';
  req.url = '/upload/publish?title=Slow';
  req.headers = { origin: site, 'sec-fetch-site': 'same-origin', 'content-type': 'application/zip',
    'content-length': String(archive.byteLength) };
  req.headersDistinct = { 'sec-fetch-dest': ['empty'] };
  (req as unknown as { iterator: unknown }).iterator = () => drip();
  (req as unknown as { [Symbol.asyncIterator]: unknown })[Symbol.asyncIterator] = () => drip();
  const upload = router({ req, target: '/upload/publish?title=Slow', path: '/upload/publish', origin: site });
  // Let the drip run to the gate: six chunks yielded, the first 5 MiB part
  // already flushed to staging, in-flight gap within one pulled chunk.
  for (let spins = 0; appended < 5 * MiB && spins < 10_000; spins += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(appended >= 5 * MiB, `no staging part flushed before the gate (appended=${appended})`);
  assert.ok(yielded - appended <= chunkBytes + 64 * 1024,
    `in-flight gap ${yielded - appended} exceeds one chunk while gated`);
  assert.equal(published.length, 0, 'nothing publishes before the body completes');
  // A pinned reader is served concurrently, to completion.
  const raw = createRawRouter(site, {
    commentsEnabled: false, readOnly: false, log: () => undefined,
    currentReleaseId: async () => 'rel-1',
    page: async () => ({ id: 'page-1', releaseId: 'rel-1',
      files: [{ path: 'index.html', mime: 'text/html', size: 5, versionId: 'v1' }] }) as unknown as PageMetadata,
    verifier: { verifyGrant: () => ({ releaseId: 'rel-1', accessGrantId: 'acc-1' }) } as never,
    access: { hasReaderGrant: async () => true } as never,
    reader: { getFile: async () => { throw new Error('whole read'); },
      openFile: async (_id: string, _rel: string, _path: string, input: { versionId: string }) => ({
        contentType: 'text/html', size: 5, versionId: input.versionId,
        stream: (async function* () { yield new TextEncoder().encode('hello'); })(),
      }) } as never,
  });
  const readReq = new IncomingMessage(new Socket());
  readReq.method = 'GET';
  readReq.headers = { cookie: '__Host-artifacts_grant=grant' };
  readReq.headersDistinct = { 'sec-fetch-dest': ['iframe'] };
  const read = await raw({ req: readReq, target: '/index.html', path: '/index.html', origin: site }, 'page-1');
  assert.equal(read.status, 200);
  assert.equal(await read.text(), 'hello');
  releaseGate();
  const response = await upload;
  assert.equal(response.status, 201);
  assert.equal(published.length, 1);
  assert.deepEqual(published[0].files.map((file) => file.path), ['index.html', 'a.png', 'b.png']);
});

test('no active server path inflates synchronously or reads ZIPs whole', () => {
  const serverDir = fileURLToPath(new URL('../server/', import.meta.url));
  const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.name !== 'node_modules')
    .flatMap((entry) => entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]);
  for (const file of walk(serverDir).filter((name) => name.endsWith('.ts'))) {
    const source = readFileSync(file, 'utf8');
    assert.ok(!source.includes('inflateRawSync'), `${file} still calls inflateRawSync`);
    assert.ok(!source.includes('createZipReader'), `${file} still wires the whole-archive ZIP reader`);
  }
});
