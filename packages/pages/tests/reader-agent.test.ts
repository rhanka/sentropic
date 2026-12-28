import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { IncomingMessage } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { readerLinkScript } from '../server/reader-links.ts';
import { createRawRouter, rawCsp } from '../server/router.ts';
import { site } from './fixtures/v0/server-http.ts';

const page = 'e3ac5ba5-8ee3-47a0-8f82-16ca40c85bbc';
const path = '/_reader/agent.js';
const links = readerLinkScript(site);
const tag = links + '<script defer src="/_reader/agent.js"></script><script defer src="/_reader/selection.js"></script>';
const digest = '6e6aecdcbb531c6fb2d65740f07a8e9b7877015ace60f681e8e4db6df7d0cdc5';
const html = '<!doctype html>\r\n<head><script>const text = "</head>";</script></head><p>Bonjour</p>';
const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff]);

function raw(commentsEnabled: boolean, source: string | Buffer = html, contentType = 'text/html') {
  const files = new Map([
    ['index.html', { contentType, bytes: Buffer.from(source) }],
    ['nested/notes.HTML', { contentType: 'text/html', bytes: Buffer.from('<!doctype html><p>Café</p>') }],
    ['image.png', { contentType: 'image/png', bytes: image }],
  ]);
  const route = createRawRouter(site, {
    commentsEnabled,
    artifactReader: {
      grantAge: 55,
      redeem: async () => undefined,
      async raw(_id, input, grant) {
        const file = files.get(input.path.slice(1));
        return grant === 'test-grant' && file ? {
          status: 200, stream: (async function* () { yield file.bytes; })(), permitted: async () => true, failed: false,
          headers: { 'Content-Type': file.contentType },
        } : undefined;
      },
    },
  });
  return (target: string, destination = 'iframe', granted = true) => {
    const req = new IncomingMessage(new Socket());
    req.method = 'GET';
    req.headers = granted ? { cookie: '__Host-artifacts_grant=test-grant' } : {};
    req.headersDistinct = { 'sec-fetch-dest': [destination] };
    return route({ req, target, path: target, origin: 'https://page.example.test' }, page);
  };
}

test('serves exactly one deferred same-origin agent tag in each enabled HTML release response', async () => {
  const get = raw(true);
  const index = await get('/index.html');
  assert.equal(await index.text(), html.replace('</script></head>', `</script>${tag}</head>`));
  const nested = await get('/nested/notes.HTML');
  assert.equal(await nested.text(), `<!doctype html>${tag}<p>Café</p>`);
  assert.equal((await get('/index.html', 'iframe', false)).status, 404);
});

test('a policy before a late charset keeps its original decoding and policy on the streamed response', async () => {
  const start = '<!doctype html><html lang="fr"><head class="report">';
  const policy = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'">';
  for (const [label, expected] of [['utf-8', 'utf-8'], ['iso-8859-1', 'windows-1252'], ['utf-16', 'utf-8']]) {
    const meta = `<meta charset="${label}">`;
    const source = (start + policy).padEnd(1024 - meta.length) + meta + '</head><p>Café</p>';
    for (const contentType of ['text/html', 'text/html; charset=us-ascii']) {
      const response = await raw(true, source, contentType)('/index.html');
      assert.equal(response.headers.get('content-security-policy'), rawCsp(site));
      assert.equal(response.headers.get('content-type'), contentType === 'text/html' ? `text/html; charset=${expected}` : contentType);
      assert.equal(await response.text(), start + tag + source.slice(start.length));
    }
  }
});

test('a transport charset can specify UTF-16 without a BOM', async () => {
  const start = '<!doctype html><head>';
  const end = '<meta http-equiv="Content-Security-Policy" content="script-src \'none\'"></head><p>🌍</p>';
  for (const encoding of ['utf-16le', 'utf-16be']) {
    const encode = (s: string) => {
      const bytes = Buffer.from(s, 'utf16le');
      return encoding === 'utf-16be' ? bytes.swap16() : bytes;
    };
    const type = `text/html; charset="${encoding}"`;
    const response = await raw(true, encode(start + end), type)('/index.html');
    assert.equal(response.headers.get('content-type'), type);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), encode(start + tag + end));
  }
});

test('preserves non-HTML bytes; without comments a page gets the script for its links alone, and the reserved route nothing', async () => {
  const png = await raw(true)('/image.png');
  assert.deepEqual(Buffer.from(await png.arrayBuffer()), image);
  const get = raw(false);
  assert.equal(await (await get('/index.html')).text(), html.replace('</script></head>', `</script>${links}</head>`));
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
