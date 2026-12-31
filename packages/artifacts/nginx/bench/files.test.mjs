// T2 (first hop), T3 and T4 with the real MinIO, whose signature check is the point.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import { test } from 'node:test';
import { ask, REFUSAL, same, through } from './lib.mjs';
import { FILES } from './pages.mjs';

const text = FILES['file.txt'], binary = FILES['data.bin'];
for (const [name, path, object, status] of [
  ['whole file', '/file/file.txt', text, 200], ['whole binary file of 300 kB', '/file/data.bin', binary, 200],
  ['download with a name', '/file/file.txt?download=1', text, 200],
  ['first bytes', '/file/file.txt?range=bytes=0-4', text, 206], ['last byte', '/file/file.txt?range=bytes=19-19', text, 206],
  ['range that crosses several buffers', '/file/data.bin?range=bytes=10000-120000', binary, 206],
]) test(`T3 T4 ${name}: exact headers and bytes`, async () => assert.equal((await through(path, object)).status, status));

test('T3 HEAD is the answer of the application, without an address', async () => {
  const before = fs.readFileSync('/state/signed.log', 'utf8').length;
  assert.ok((await through('/file/file.txt', '', { method: 'HEAD' })).lines.includes('x-record: kept'));
  assert.equal(fs.readFileSync('/state/signed.log', 'utf8').length, before);
});

test('T3 the range is part of the signature: MinIO refuses another range, or none', async () => {
  const address = (await ask('/file/file.txt?range=bytes=0-4', { direct: true })).headers['X-Object'];
  assert.equal(new URLSearchParams(address.split('?')[1]).get('X-Amz-SignedHeaders'), 'host;range');
  assert.equal(new URLSearchParams(address.split('?')[1]).get('X-Amz-Expires'), '60');
  const minio = (range) => new Promise((resolve, reject) => {
    const headers = { Host: 'minio:9000', ...(range && { Range: range }) };
    https.get({ host: 'minio', port: 9000, path: address, headers, ca: fs.readFileSync('/state/certs/ca.crt') }, (res) => resolve(res.resume().statusCode)).on('error', reject);
  });
  assert.deepEqual([await minio('bytes=0-4'), await minio('bytes=0-5'), await minio()], [206, 403, 400]); // 400: a signed header is missing
});

test('T2 the application receives the visitor\'s request without any forwarding header', async () => {
  const forwarding = ['Forwarded', 'X-Forwarded-For', 'X-Forwarded-Host', 'X-Forwarded-Port', 'X-Forwarded-Proto', 'X-Forwarded-Server', 'X-Real-Ip'];
  const own = { Host: 'page.example', Cookie: 'session=1', Range: 'bytes=0-4', 'Sec-Fetch-Dest': 'document' };
  const { url, headers } = JSON.parse((await ask('/echo?a=1', { headers: { ...own, ...Object.fromEntries(forwarding.map((name) => [name, '1.2.3.4'])) } })).body);
  const pairs = headers.flatMap((name, i) => (i % 2 ? [] : [`${name}: ${headers[i + 1]}`]));
  assert.equal(url, '/echo?a=1');
  assert.deepEqual(pairs.sort(), [...Object.entries(own).map(([name, value]) => `${name}: ${value}`), 'Connection: close'].sort());
});

test('T4 the refusal is the same whatever the ending of the address, and keeps the connection open', async () => {
  for (const ending of ['', '.html', '.jpg', '.gif', '.txt']) same(await ask(`/vector/bad-no-csp${ending}`), REFUSAL);
  assert.equal((await ask('/vector/bad-no-csp', { headers: { Connection: 'keep-alive' } })).headers.Connection, 'keep-alive');
});
