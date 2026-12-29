// T2 capture, T3 files, T4 exact headers. PHASE=minio (real MinIO) or
// PHASE=double (store double records what reaches the store hop).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import { FILE_TXT, OBJECTS, applyInsert } from './pages-lib.mjs';

const PHASE = process.env.PHASE || 'minio';
const only = (want) => (PHASE === want ? {} : { skip: `phase=${PHASE}` });
const NGINX = { host: process.env.NGINX_HOST || 'nginx', port: 8082 };
const SOCK = process.env.APP_SOCK || '/state/sock/files.sock';

function raw(method, path, { headers = {}, viaSocket = false } = {}) {
  return new Promise((resolve, reject) => {
    const opts = viaSocket ? { socketPath: SOCK } : NGINX;
    const req = http.request({ ...opts, method, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}
const names = (r) => Object.keys(r.headers).sort();
const text = (r) => JSON.stringify(r.headers) + r.body.toString('utf8');
const TXT200 = ['accept-ranges', 'cache-control', 'connection', 'content-length', 'content-security-policy', 'content-type', 'cross-origin-resource-policy', 'date', 'permissions-policy', 'referrer-policy', 'server', 'vary', 'x-content-type-options', 'x-frame-options'];
const HTML200 = ['cache-control', 'connection', 'content-security-policy', 'content-type', 'cross-origin-resource-policy', 'date', 'permissions-policy', 'referrer-policy', 'server', 'transfer-encoding', 'vary', 'x-content-type-options', 'x-frame-options'];
const UNAVAILABLE = ['cache-control', 'connection', 'content-length', 'content-security-policy', 'content-type', 'cross-origin-resource-policy', 'date', 'permissions-policy', 'referrer-policy', 'retry-after', 'server', 'x-content-type-options'];

test('T3 whole file, visitor query cannot extend the signed URL', only('minio'), async () => {
  const r = await raw('GET', '/file/benchbucket/file.txt?visitor=secretquery&admin=1');
  assert.equal(r.status, 200);
  assert.equal(r.body.toString('utf8'), FILE_TXT);
  assert.deepEqual(names(r), TXT200);
  assert.equal(r.headers['content-type'], 'text/plain');
  assert.equal(r.headers['content-length'], String(Buffer.byteLength(FILE_TXT)));
  assert.equal(r.headers['content-security-policy'], "default-src 'none'");
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
  assert.equal(r.headers['referrer-policy'], 'no-referrer');
  assert.equal(r.headers.server, 'nginx', 'server_tokens off: bare Server, no version');
});

test('T3 range: 206 with the signed range, changed by hand MinIO refuses', only('minio'), async () => {
  const r = await raw('GET', '/file/benchbucket/file.txt?range=bytes=0-4');
  assert.equal(r.status, 206);
  assert.equal(r.body.toString('utf8'), 'hello');
  assert.equal(r.headers['content-range'], `bytes 0-4/${Buffer.byteLength(FILE_TXT)}`);
  assert.deepEqual(names(r), [...TXT200.slice(0, 4), 'content-range', ...TXT200.slice(4)].sort());
  const direct = await raw('GET', '/file/benchbucket/file.txt?range=bytes=0-4&visitor=secretquery', { viaSocket: true });
  const signedPath = direct.headers['x-object'];
  assert.ok(signedPath, 'app direct answer carries X-Object');
  const q = new URLSearchParams(signedPath.split('?')[1]);
  assert.deepEqual([...q.keys()].filter((k) => !k.startsWith('X-Amz-')), [], 'no visitor param in signed URL');
  assert.match(q.get('X-Amz-SignedHeaders'), /range/);
  const toMinio = (range) => new Promise((resolve, reject) => {
    const req = https.request({ host: 'minio', port: 9000, path: signedPath, headers: { Range: range } }, (res) => {
      const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(c) }));
    });
    req.on('error', reject); req.end();
  });
  assert.equal((await toMinio('bytes=5-9')).status, 403, 'changed range refused by MinIO');
  const ok = await toMinio('bytes=0-4');
  assert.equal(ok.status, 206);
  assert.equal(ok.body.toString('utf8'), 'hello');
});

test('T3 HEAD is the app record answer, no signed address', only('minio'), async () => {
  const r = await raw('HEAD', '/file/benchbucket/file.txt');
  assert.equal(r.status, 200);
  assert.equal(r.body.length, 0);
  assert.deepEqual(names(r), ['cache-control', 'connection', 'content-length', 'content-type', 'date', 'server', 'x-record']);
  assert.equal(r.headers['content-length'], String(Buffer.byteLength(FILE_TXT)));
  assert.equal(r.headers['x-record'], 'head-record');
});

test('T3 download disposition preserved', only('minio'), async () => {
  const r = await raw('GET', '/file/benchbucket/file.txt?disp=1');
  assert.equal(r.status, 200);
  assert.equal(r.headers['content-disposition'], 'attachment; filename="file.txt"');
  assert.deepEqual(names(r), [...TXT200, 'content-disposition'].sort());
});

test('T4 page: exact headers, insertion applied, no store header leaks', only('minio'), async () => {
  const r = await raw('GET', '/file/benchbucket/page.html');
  assert.equal(r.status, 200);
  assert.equal(r.body.toString('utf8'), applyInsert(OBJECTS['page.html'].body));
  assert.deepEqual(names(r), HTML200);
  assert.equal(r.headers['content-security-policy'], "default-src 'none'; script-src 'unsafe-inline'");
  assert.equal(r.headers['accept-ranges'], undefined);
  assert.equal(r.headers['etag'], undefined);
});

test('T4 unavailable: exact 503 headers and fixed body', only('minio'), async () => {
  const r = await raw('GET', '/vector/bad-no-csp');
  assert.equal(r.status, 503);
  assert.equal(r.body.toString('utf8'), '{"code":"storage_unavailable"}');
  assert.deepEqual(names(r), UNAVAILABLE);
  assert.equal(r.headers['retry-after'], '5');
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.headers['content-type'], 'application/json');
});

test('T2 forwarding headers erased before the app', only('minio'), async () => {
  const r = await raw('GET', '/echo', { headers: { 'X-Forwarded-For': '1.2.3.4', 'X-Real-Ip': '1.2.3.4', 'X-Custom-Secret': 's' } });
  assert.equal(r.status, 200);
  const seen = JSON.parse(r.body.toString('utf8')).headers;
  assert.equal(seen['x-forwarded-for'], undefined);
  assert.equal(seen['x-real-ip'], undefined);
  assert.equal(seen['x-custom-secret'], 's', 'ordinary visitor headers reach the app, not the store');
  assert.equal(seen.host, 'nginx:8082');
});

test('T2 cookies and visitor headers never reach the store; range does', only('double'), async () => {
  const seenFile = '/state/store-seen.jsonl';
  const lastSeen = () => {
    const lines = fs.readFileSync(seenFile, 'utf8').trim().split('\n').filter(Boolean);
    return JSON.parse(lines[lines.length - 1]);
  };
  fs.writeFileSync(seenFile, '');
  const cookie = { Cookie: 'session=sekrit', Authorization: 'Bearer sekrit', 'X-Custom-Secret': 's' };
  let r = await raw('GET', '/file/benchbucket/double/ok?admin=1', { headers: cookie });
  assert.equal(r.status, 200);
  assert.equal(r.body.toString('utf8'), FILE_TXT);
  let seen = lastSeen();
  assert.equal(seen.headers.cookie, undefined);
  assert.equal(seen.headers.authorization, undefined);
  assert.equal(seen.headers['x-custom-secret'], undefined);
  const q = new URL(seen.url, 'https://store').searchParams;
  assert.deepEqual([...q.keys()].filter((k) => !k.startsWith('X-Amz-')), [], 'visitor query did not reach the store');
  r = await raw('GET', '/file/benchbucket/double/ok?range=bytes=0-4', { headers: cookie });
  assert.equal(r.status, 200);
  seen = lastSeen();
  assert.equal(seen.headers.range, 'bytes=0-4', 'X-Object-Range reaches the store hop');
  assert.equal(seen.headers.cookie, undefined);
});

test('T4 double object: bait store headers are all hidden', only('double'), async () => {
  const r = await raw('GET', '/file/benchbucket/double/ok');
  assert.equal(r.status, 200);
  assert.equal(r.body.toString('utf8'), FILE_TXT);
  assert.deepEqual(names(r), TXT200);
  for (const leaked of ['set-cookie', 'expires', 'etag', 'last-modified', 'x-amz-request-id', 'access-control-allow-origin']) {
    assert.equal(r.headers[leaked], undefined, leaked);
  }
  assert.equal(r.headers['content-security-policy'], "default-src 'none'", 'store CSP replaced by the app CSP');
});
