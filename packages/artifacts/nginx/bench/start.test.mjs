// Static/start checks (C3) plus the C4 doubles' own unit self-test:
// config shapes, vector schema, SigV4 binding, section-6 Find branches.
// The executable T1 load and T10 stop checks run in run.sh (docker there).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { presignGet, sha256hex } from './sigv4.mjs';
import { findAt, findFor } from './pages-lib.mjs';

const read = (p) => fs.readFileSync(p, 'utf8');
const PKG = '/pkg';

test('configs carry the pattern invariants', () => {
  const main = read(`${PKG}/nginx.conf`);
  const server = read(`${PKG}/private-files.conf`);
  const bench = read(`${PKG}/bench/installation.conf`);
  const example = read(`${PKG}/installation.example.conf`);
  for (const s of ['worker_shutdown_timeout 25s', 'error_log stderr emerg', 'limit_conn_zone $object_account zone=account:1m', 'include installation.conf']) {
    assert.match(main, new RegExp(s.replace(/[$]/g, '\\$')), s);
  }
  for (const s of ['location @private_file_1', 'limit_conn account 256', 'limit_conn all 500', 'sub_filter $object_find $object_replace', 'proxy_ssl_verify on', 'error_page 300', '599 = @unavailable']) {
    assert.ok(server.includes(s), s);
  }
  assert.match(bench, /unix:\/run\/instance\/slots\/site\/files\.sock/);
  assert.match(bench, /listen 8082/);
  assert.match(bench, /server minio:9000 resolve/);
  assert.match(example, /kube-dns\.kube-system\.svc\.cluster\.local/);
  assert.notEqual(example, bench);
});

test('contract vectors: unique ids, known expectations', () => {
  const { vectors } = JSON.parse(read(`${PKG}/contract-vectors.json`));
  assert.equal(new Set(vectors.map((v) => v.id)).size, vectors.length);
  for (const v of vectors) assert.ok(['file', '503', 'passthrough'].includes(v.expect), v.id);
  assert.ok(vectors.length >= 25, 'vector coverage');
});

test('sigv4 presign: deterministic, range is signed, signature shape', () => {
  const date = new Date('2026-01-01T00:00:00Z');
  const base = { host: 'minio', path: '/benchbucket/file.txt', accessKey: 'ak', secret: 'sk', date };
  const a = presignGet(base);
  assert.equal(a, presignGet(base));
  const ranged = presignGet({ ...base, extraHeaders: { range: 'bytes=0-4' } });
  assert.notEqual(a, ranged, 'signing the range changes the signature');
  const q = new URLSearchParams(ranged.split('?')[1]);
  assert.match(q.get('X-Amz-SignedHeaders'), /range/);
  assert.match(q.get('X-Amz-Signature'), /^[0-9a-f]{64}$/);
  assert.equal(sha256hex('bench-account-a').length, 64);
});

test('find: plain head, repeated-text branch, no head', () => {
  assert.deepEqual(findFor('<head>x'), { find: '<head>', after: false });
  const repeated = 'ab<head>'.repeat(10) + 'TAIL';
  assert.deepEqual(findAt(repeated, 80), { find: 'TAIL', after: true });
  assert.equal(findFor('<p>hi</p>'), null);
});
