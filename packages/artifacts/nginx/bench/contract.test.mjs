// T6 contract vectors (MinIO phase) and T5 store behaviour (double and
// bad-certificate phases). A refusing vector must give the fixed 503 with
// no signed address, key or store body anywhere in headers or body.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import fs from 'node:fs';
import { FILE_TXT, OBJECTS, applyInsert } from './pages-lib.mjs';

const PHASE = process.env.PHASE || 'minio';
const only = (want) => (PHASE === want ? {} : { skip: `phase=${PHASE}` });
const NGINX = { host: process.env.NGINX_HOST || 'nginx', port: 8082 };

function raw(method, path, { headers = {}, tolerate = false } = {}) {
  return new Promise((resolve) => {
    const chunks = [];
    let settled = false;
    const done = (extra) => {
      if (!settled) { settled = true; resolve({ body: Buffer.concat(chunks), ...extra }); }
    };
    const req = http.request({ ...NGINX, method, path, headers }, (res) => {
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => done({ status: res.statusCode, headers: res.headers, error: null }));
      res.on('error', (e) => tolerate ? done({ status: res.statusCode, headers: res.headers, error: String(e) }) : done({ status: 0, headers: {}, error: String(e) }));
      res.on('aborted', () => tolerate && done({ status: res.statusCode, headers: res.headers, error: 'aborted' }));
    });
    req.on('error', (e) => tolerate ? done({ status: 0, headers: {}, error: String(e) }) : done({ status: 0, headers: {}, error: String(e), fatal: e }));
    req.end();
  });
}

const VECTORS = JSON.parse(fs.readFileSync('/pkg/contract-vectors.json', 'utf8')).vectors;
const leakText = (r) => JSON.stringify(r.headers) + '\n' + r.body.toString('utf8');
function assertNoLeak(r) {
  const t = leakText(r);
  for (const s of ['deadbeef', 'X-Amz-Signature', 'LEAKSENTINEL', 'app-body-leak', '<Error>']) {
    assert.ok(!t.includes(s), `leaked ${s}`);
  }
  assert.equal(r.headers.location, undefined, 'no Location header');
  for (const k of Object.keys(r.headers)) assert.ok(!/^x-(object|amz)/.test(k), `header ${k} leaked`);
}

test('T6 every vector behaves as the contract says', only('minio'), async () => {
  const failures = [];
  for (const v of VECTORS) {
    const r = await raw(v.method || 'GET', `/vector/${v.id}`);
    try {
      if (r.error) throw new Error(`request error ${r.error}`);
      if (v.expect === '503') {
        assert.equal(r.status, 503, 'status');
        assert.equal(r.headers['retry-after'], '5');
        if ((v.method || 'GET') !== 'HEAD') assert.equal(r.body.toString('utf8'), '{"code":"storage_unavailable"}');
        assertNoLeak(r);
      } else if (v.expect === 'file') {
        const expected = v.id === 'ok-range' ? FILE_TXT.slice(0, 5)
          : v.id === 'ok-html' ? applyInsert(OBJECTS['page.html'].body)
          : FILE_TXT;
        assert.equal(r.status, v.id === 'ok-range' ? 206 : 200, 'status');
        assert.equal(r.body.toString('utf8'), expected, 'body');
        assertNoLeak(r);
      } else {
        assert.equal(r.status, v.app.status, 'status');
        assert.equal(r.body.toString('utf8'), v.app.body ?? '', 'body unchanged');
        if (v.app.headers?.Location) assert.equal(r.headers.location, v.app.headers.Location);
      }
    } catch (e) {
      failures.push(`${v.id}: ${e.message}`);
    }
  }
  assert.deepEqual(failures, [], 'vector failures');
});

test('T5 every store code 300-599 except 499 becomes the fixed 503', only('double'), async () => {
  const failures = [];
  for (let code = 300; code <= 599; code++) {
    if (code === 499) continue;
    const r = await raw('GET', `/file/benchbucket/double/${code}`);
    try {
      assert.equal(r.status, 503, 'status');
      assert.equal(r.body.toString('utf8'), '{"code":"storage_unavailable"}');
      assertNoLeak(r);
    } catch (e) {
      failures.push(`${code}: ${e.message} (status ${r.status})`);
    }
  }
  assert.deepEqual(failures, [], 'store code failures');
});

test('T5 cut transfer: the visitor gets an error, never a clean end', only('double'), async () => {
  const r = await raw('GET', '/file/benchbucket/double/cut', { tolerate: true });
  console.log(`T5 cut recorded: status=${r.status} bodyLen=${r.body.length} error=${r.error}`);
  assert.ok(r.body.length < 100000, 'transfer did not complete cleanly');
});

test('T5 wrong size is recorded by the bench, not solved by nginx', only('double'), async () => {
  const r = await raw('GET', '/file/benchbucket/double/wrongsize', { tolerate: true });
  console.log(`T5 wrong-size recorded: status=${r.status} bodyLen=${r.body.length} error=${r.error}`);
  assert.ok(!(r.status === 200 && r.body.length === 9999), 'a clean wrong-size 200 would hide the truncation');
});

test('T5 bad store certificate becomes the fixed 503', only('badcert'), async () => {
  const r = await raw('GET', '/file/benchbucket/file.txt');
  assert.equal(r.status, 503);
  assert.equal(r.body.toString('utf8'), '{"code":"storage_unavailable"}');
  assertNoLeak(r);
});
