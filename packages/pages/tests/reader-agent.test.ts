import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { IncomingMessage } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import { readerLinkScript } from '../server/reader-links.ts';
import { readerHeaderScript } from '../server/reader-header-script.ts';
import { createRawRouter } from '../server/router.ts';
import { site } from './fixtures/v0/server-http.ts';

const page = 'e3ac5ba5-8ee3-47a0-8f82-16ca40c85bbc';
const path = '/_reader/agent.js';
const links = readerLinkScript(site);
const agents = links + '<script src="/_reader/agent.js"></script><script src="/_reader/selection.js"></script>';
const header = readerHeaderScript(site);
const tag = agents + header;
const digest = '6e6aecdcbb531c6fb2d65740f07a8e9b7877015ace60f681e8e4db6df7d0cdc5';
const html = '<!doctype html>\r\n<head><script>const text = "</head>";</script></head><p>Bonjour</p>';
const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff]);

function raw(commentsEnabled: boolean) {
  const files = new Map([
    ['index.html', { contentType: 'text/html; charset=utf-8', bytes: Buffer.from(html) }],
    ['nested/notes.HTML', { contentType: 'text/html; charset=utf-8', bytes: Buffer.from('<!doctype html><p>Café</p>') }],
    ['image.png', { contentType: 'image/png', bytes: image }],
  ]);
  const route = createRawRouter(site, {
    commentsEnabled,
    artifactReader: {
      grantAge: 55,
      redeem: async () => undefined,
      address: async () => undefined,
      async raw(_id, input, grant) {
        const file = files.get(input.path.slice(1));
        return grant === 'test-grant' && file ? {
          status: 200, stream: (async function* () { yield file.bytes; })(), permitted: async () => true, failed: false,
          headers: { 'Content-Type': file.contentType },
        } : undefined;
      },
    },
  });
  return (target: string, destination = 'iframe', granted = true, encoding?: string) => {
    const req = new IncomingMessage(new Socket());
    req.method = 'GET';
    req.headers = {
      ...(granted && { cookie: '__Host-artifacts_grant=test-grant' }),
      'accept-encoding': encoding,
    };
    req.headersDistinct = { 'sec-fetch-dest': [destination] };
    return route({ req, target, path: target, origin: 'https://page.example.test' }, page);
  };
}

test('serves exactly one synchronous same-origin agent tag in each enabled HTML release response', async () => {
  const get = raw(true);
  const index = await get('/index.html');
  assert.equal(await index.text(), html.replace('<head>', `<head>${tag}`));
  const nested = await get('/nested/notes.HTML');
  assert.equal(await nested.text(), `<!doctype html>${tag}<p>Café</p>`);
  assert.equal((await get('/index.html', 'iframe', false)).status, 404);
});

test('the legacy raw route keeps its bare HTML type and falls back to the end of the head for a late charset', async () => {
  const start = '<!doctype html><head>';
  const policy = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'">';
  const meta = '<META CHARSET="windows-1252">';
  const tail = '</head><p>Café</p>';
  for (const padding of [0, 1024 - start.length - policy.length - meta.length]) {
    const before = start + policy + ' '.repeat(padding) + meta;
    const route = createRawRouter(site, {
      commentsEnabled: true,
      reader: { getFile: async () => ({ contentType: 'text/html', bytes: Buffer.from(before + tail, 'latin1') }) },
      verifier: { verifyGrant: () => ({ releaseId: 'r1', accessGrantId: null }) } as never,
      access: {} as never, readOnly: true, currentReleaseId: async () => 'r1',
    });
    const req = new IncomingMessage(new Socket());
    const path = '/index.html';
    const input = { req, path, target: path, origin: 'https://page.example.test' };
    req.method = 'GET';
    const response = await route(input, page);
    assert.equal(response.headers.get('content-type'), 'text/html');
    const expected = padding ? before + tag + tail : start + agents + before.slice(start.length) + header + tail;
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(expected, 'latin1'));
    req.method = 'HEAD';
    const head = await route(input, page);
    assert.equal(head.headers.get('content-type'), 'text/html');
    assert.equal(head.body, null);
  }
});

test('preserves non-HTML bytes and serves the link and header scripts when comments are off', async () => {
  const png = await raw(true)('/image.png');
  assert.deepEqual(Buffer.from(await png.arrayBuffer()), image);
  const get = raw(false);
  assert.equal(await (await get('/index.html')).text(), html.replace('<head>', `<head>${links}${header}`));
  assert.equal((await get(path, 'script')).status, 404);
  assert.equal((await get('/_reader/selection.js', 'script')).status, 404);
});

test('serves the pinned agent bytes on the raw script route', async () => {
  const get = raw(true);
  const response = await get(path, 'script', false);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.equal(createHash('sha256').update(Buffer.from(await response.arrayBuffer())).digest('hex'), digest);
  assert.equal((await get(path, 'document')).status, 403);
  assert.equal((await get('/_reader/selection.js', 'document')).status, 403);
  const extension = await get('/_reader/selection.js', 'script');
  assert.equal(extension.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(extension.headers.get('cross-origin-resource-policy'), 'same-origin');
  assert.match(extension.headers.get('content-security-policy')!, /default-src 'none'/);
  const selection = fs.readFileSync(new URL('../dist/selection.js', import.meta.url));
  assert.equal(await extension.text(), `((pagesParentOrigin)=>{${selection}\n})(${JSON.stringify(site)});`);
});

test('negotiates both pinned scripts, with exact lengths and lossless compressed bytes', async () => {
  const get = raw(true);
  for (const script of [path, '/_reader/selection.js']) {
    const identity = Buffer.from(await (await get(script, 'script')).arrayBuffer());
    for (const [header, coding] of [
      [undefined, null],
      ['', null],
      ['deflate', null],
      ['bR, GZIP', 'br'],
      ['gzip;q=0.8, br;q=0.4', 'gzip'],
      ['br;q=0, *;q=0.2', 'gzip'],
      ['*;q=0, br;q=0.5', 'br'],
      ['identity;q=0.9, br;q=0.1', null],
      ['br;q=0, gzip;q=0', null],
      ['*;q=0, identity;q=1', null],
    ] as const) {
      const response = await get(script, 'script', false, header);
      assert.equal(response.status, 200, header);
      assert.equal(response.headers.get('content-encoding'), coding, header);
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(response.headers.get('content-length'), String(bytes.length), header);
      if (coding) assert.ok(bytes.length < identity.length);
      assert.deepEqual(coding === 'br' ? brotliDecompressSync(bytes) : coding === 'gzip' ? gunzipSync(bytes) : bytes,
        identity, header);
    }
    for (const header of ['*;q=0', 'gzip;q=0, br;q=0, identity;q=0', 'deflate, identity;q=0']) {
      assert.equal((await get(script, 'script', false, header)).status, 406, header);
    }
  }
});

for (const [name, file, mismatch] of [
  ['selection', new URL('../dist/selection.js', import.meta.url), /selection digest mismatch/],
  ['agent', new URL(import.meta.resolve('@sentropic/design-system-review-core/agent')), /reader agent digest mismatch/],
] as const) {
  test(`rejects a single changed byte in the ${name} at startup`, (t) => {
    const read = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', (path: URL) => {
      const bytes = read(path);
      if (path.href === file.href) bytes[0] ^= 1;
      return bytes;
    });
    syncBuiltinESMExports();
    try {
      assert.throws(() => raw(true), mismatch);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  });
}
