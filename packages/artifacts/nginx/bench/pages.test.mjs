// T7 pages: head-prefix corpus subset, text cut between proxy buffers,
// accents, large page; in a real browser the inserted scripts run first.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import { OBJECTS, CORPUS, INJECTED, ACCENT_INJECTED, applyInsert, headTagEnd } from './pages-lib.mjs';

const PHASE = process.env.PHASE || 'minio';
const only = (want) => (PHASE === want ? {} : { skip: `phase=${PHASE}` });
const BASE = process.env.NGINX_BASE || 'http://nginx:8082';

function raw(path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: 'nginx', port: 8082, path }, (res) => {
      const c = [];
      res.on('data', (d) => c.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(c) }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('T7 corpus subset served byte-exact with one insertion', only('minio'), async () => {
  for (const [i, html] of CORPUS.entries()) {
    const r = await raw(`/file/benchbucket/corpus-${i}.html`);
    const expected = applyInsert(html);
    if (expected === null) {
      assert.equal(r.status, 422, `corpus-${i} refused without usable head text`);
      assert.equal(JSON.parse(r.body.toString('utf8')).code, 'no_insertion');
    } else {
      assert.equal(r.status, 200, `corpus-${i}`);
      assert.equal(r.body.toString('utf8'), expected, `corpus-${i} html=${html.slice(0, 60)}`);
      assert.equal(r.body.toString('utf8').split(INJECTED).length - 1, 1, `corpus-${i} inserted once`);
    }
  }
});

test('T7 large page: insertion survives the 16 KiB buffer cut', only('minio'), async () => {
  const html = OBJECTS['large.html'].body;
  const r = await raw('/file/benchbucket/large.html');
  assert.equal(r.status, 200);
  assert.equal(r.body.toString('utf8'), applyInsert(html));
  assert.equal(r.body.indexOf(Buffer.from(INJECTED)), headTagEnd(html), 'inserted right after the head tag');
});

test('T7 accents: page bytes and inserted UTF-8 survive', only('minio'), async () => {
  const html = OBJECTS['accents.html'].body;
  const r = await raw('/file/benchbucket/accents.html');
  assert.equal(r.status, 200);
  assert.equal(r.body.toString('utf8'), applyInsert(html, ACCENT_INJECTED));
  assert.ok(r.body.includes(Buffer.from('café', 'utf8')), 'UTF-8 café bytes present');
});

test('T7 repeated head text and refusal/empty paths', only('minio'), async () => {
  let r = await raw('/file/benchbucket/repeat.html');
  assert.equal(r.body.toString('utf8'), applyInsert(OBJECTS['repeat.html'].body));
  r = await raw('/file/benchbucket/nohead.html');
  assert.equal(r.status, 422);
  r = await raw('/file/benchbucket/empty.html');
  assert.equal(r.status, 200);
  assert.equal(r.body.toString('utf8'), INJECTED, 'empty page answered by the app with scripts only');
});

test('T7 browser: injected scripts run before the page own scripts', only('minio'), async () => {
  let pw;
  try { pw = await import(process.env.PW_ENTRY || '/state/node_modules/playwright/index.mjs'); }
  catch { pw = await import('/state/node_modules/playwright-core/index.mjs'); }
  const browser = await pw.chromium.launch({ args: ['--no-sandbox'] });
  try {
    const order = async (path) => {
      const page = await browser.newPage();
      await page.goto(BASE + path, { waitUntil: 'load' });
      await page.waitForFunction(() => window.__o && window.__o.length === 2, null, { timeout: 10000 });
      const got = await page.evaluate(() => window.__o);
      await page.close();
      return got;
    };
    assert.deepEqual(await order('/file/benchbucket/page.html'), ['injected', 'own']);
    assert.deepEqual(await order('/file/benchbucket/corpus-1.html'), ['injected', 'own']);
    assert.deepEqual(await order('/file/benchbucket/large.html'), ['injected', 'own']);
    const page = await browser.newPage();
    await page.goto(BASE + '/file/benchbucket/accents.html', { waitUntil: 'load' });
    await page.waitForFunction(() => window.__word, null, { timeout: 10000 });
    assert.equal(await page.evaluate(() => window.__word), 'café');
    assert.match(await page.title(), /Café/);
    await page.close();
  } finally {
    await browser.close();
  }
});
