// T1, the part that needs no container: rules of the files themselves, and the bench's own tools.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { answerOf, CONTRACT, served } from './lib.mjs';
import { CORPUS, FILES, findText, ORDER, PAGES, REFUSED, SCRIPTS } from './pages.mjs';
import { presignGet } from './sigv4.mjs';

const read = (name) => fs.readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');

test('T1 no request error is written: it would contain the signed address', () => {
  assert.deepEqual(read('nginx.conf').match(/error_log [^;]+/g), ['error_log stderr notice', 'error_log stderr emerg']);
  assert.ok(read('nginx.conf').indexOf('error_log stderr emerg') > read('nginx.conf').indexOf('http {'));
  for (const name of ['private-files.conf', 'installation.example.conf', 'bench/installation.conf']) assert.doesNotMatch(read(name), /error_log/, name);
});

test('T1 every code nginx can list is refused, and nothing but 499 is missing', () => {
  const codes = read('private-files.conf').split('location @private_file_1')[1].match(/error_page [\d ]+/g).join(' ').match(/\d{3}/g).map(Number);
  assert.deepEqual(codes, Array.from({ length: 300 }, (_, i) => 300 + i).filter((code) => code !== 499));
});

test('T1 the bench installation differs from the Pages one only by its values', () => {
  const shape = (text) => text.replace(/kube-dns\S+|127\.0\.0\.11/, 'DNS').replace(/\/\S+\.crt/, 'CA').replaceAll('s3.bhs.io.cloud.ovh.net:443', 'STORE').replaceAll('minio:9000', 'STORE')
    .replace(/default \S+;/, 'default HOST;');
  assert.equal(shape(read('bench/installation.conf')), shape(read('installation.example.conf')));
});

test('bench: vectors have their own names, one change each, and a known expectation', () => {
  assert.equal(new Set(CONTRACT.vectors.map((v) => v.id)).size, CONTRACT.vectors.length);
  for (const v of CONTRACT.vectors) {
    assert.ok(['file', 'refused', 'unchanged'].includes(v.expect), v.id);
    assert.ok(answerOf(v).status, v.id);
  }
});

test('bench: the search text puts the scripts at the marked place in every page, or is refused', () => {
  for (const [key, { html, place }] of Object.entries(PAGES)) {
    const text = findText({ html, place });
    if (key in REFUSED || html === '') { assert.equal(text, null, key); continue; }
    const yes = { 'X-Object-Find': text.find, 'X-Object-Replace': text.after ? SCRIPTS + text.find : text.find + SCRIPTS };
    assert.ok(served(yes, html).body === html.slice(0, place) + SCRIPTS + html.slice(place), key);
  }
  assert.equal(findText(ORDER['order-text-after.html']).after, true);
  assert.equal(Object.keys(CORPUS).length, 74);
});

test('bench: a signed address names its range and changes with it', () => {
  const base = { host: 'minio', path: '/benchbucket/file.txt', accessKey: 'a', secret: 's', date: new Date(0) };
  const ranged = presignGet({ ...base, extraHeaders: { range: 'bytes=0-4' } });
  assert.notEqual(presignGet(base).slice(-64), ranged.slice(-64));
  assert.match(ranged, /X-Amz-SignedHeaders=host%3Brange&X-Amz-Signature=[0-9a-f]{64}$/);
  assert.equal(served({ 'X-Object-Range': 'bytes=0-4' }, FILES['file.txt']).body, 'hello');
});
