// T8: 256 transfers for one account and 500 in all; the next one is refused, and a free place serves again.
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ask, REFUSAL, same, through } from './lib.mjs';
import { FILES } from './pages.mjs';

const path = (letter, mode = 'hold') => `/file/double/${mode}?account=${letter.repeat(64)}`;
const held = () => new Promise((resolve, reject) => {
  https.get({ host: 'minio', port: 9000, path: '/control/held', rejectUnauthorized: false }, (res) => res.on('data', (d) => resolve(Number(d)))).on('error', reject);
});
/** Opens a transfer that stays open; resolves once two buffers have arrived. */
const hold = (letter) => new Promise((resolve, reject) => {
  const req = http.get({ host: 'nginx', port: 8082, path: path(letter), agent: false }, (res) => {
    let size = 0;
    res.on('data', (part) => { size += part.length; if (size > 30_000) resolve(req); }).on('error', () => {});
    res.on('end', () => reject(new Error(`${res.statusCode} after ${size} bytes`)));
  }).on('error', reject);
});
/** Opens a transfer and stops reading after the first bytes, while the store goes on sending. */
const gzip = process.env.GZIP_MEMORY === '1';
const gzipHeaders = { 'Accept-Encoding': 'gzip' };
const stall = (letter) => new Promise((resolve, reject) => {
  const req = http.get({ host: 'nginx', port: 8082, path: path(letter, gzip ? 'gzip-flood.html' : 'flood'),
    headers: gzip ? gzipHeaders : {}, agent: false }, (res) => {
    if (gzip && res.statusCode === 503) return res.on('error', reject).on('end', () => resolve(null)).resume();
    if (res.statusCode !== 200 || res.headers['content-encoding'] !== (gzip ? 'gzip' : undefined)) {
      res.destroy();
      return reject(new Error(JSON.stringify(res.headers)));
    }
    return res.on('error', () => {}).once('data', () => { res.pause(); resolve(req); });
  }).on('error', reject);
});
const many = (count, open, letter) => Promise.all(Array.from({ length: count }, () => open(letter)));
async function until(condition, what) {
  for (let i = 0; i < 50; i++) { if (await condition()) return; await sleep(100); }
  assert.fail(what);
}
async function release(requests) {
  const before = await held();
  requests.forEach((req) => req.destroy());
  await until(async () => await held() === before - requests.length, 'the store still sees the released transfers');
}

test('T8 one account: 256 transfers are served, the 257th is refused, other accounts are not affected', async () => {
  const all = await many(256, hold, 'a');
  assert.equal(await held(), 256);
  same(await ask(path('a')), REFUSAL);
  same(await ask(path('a').replace('hold', 'hold.html')), REFUSAL);
  assert.equal(await held(), 256, 'a refused transfer never reaches the store');
  const other = await hold('b');
  await release([all.pop()]);
  all.push(await hold('a'), other);
  same(await ask(path('a')), REFUSAL);
  await release(all);
});

test('T8 all accounts: 500 transfers are served, the 501st is refused', async () => {
  const all = [...await many(250, hold, 'c'), ...await many(250, hold, 'd')];
  assert.equal(await held(), 500);
  same(await ask(path('e')), REFUSAL);
  await release([all.pop()]);
  all.push(await hold('e'));
  same(await ask(path('e')), REFUSAL);
  await release(all);
});

test('T8 500 slow visitors exercise the location ceiling', async () => {
  const all = [];
  const expected = gzip ? 350 : 500;
  let refused = 0;
  try {
    // Space out the TLS handshakes at 200m.
    const batch = gzip ? 10 : 250;
    for (const account of ['1', '2']) {
      for (let opened = 0; opened < 250; opened += batch) {
        const results = await Promise.allSettled(Array.from({ length: batch }, () => stall(account)));
        for (const result of results) {
          if (result.status === 'fulfilled' && result.value) all.push(result.value);
          if (result.status === 'fulfilled' && result.value === null) refused++;
        }
        const refusal = results.find(result => result.status === 'rejected');
        if (refusal) throw refusal.reason;
      }
    }
    assert.equal(all.length, expected);
    assert.equal(refused, 500 - expected);
    console.log(`Slow readers: ${all.length} admitted, ${refused} refused`);
    for (let i = 0; i < 5; i++) { await sleep(1000); assert.equal(await held(), expected); }
    assert.equal((await ask('/livez', { port: 9092 })).status, 204);
    if (gzip) {
      same(await ask(path('2', 'gzip-flood.html'), { headers: gzipHeaders }), REFUSAL);
      await through('/file/double/ok', FILES['file.txt']);
      await release([all.pop()]);
      all.push(await stall('2'));
      assert.equal(await held(), expected);
    }
    await release(all);
  } finally {
    all.forEach(req => req.destroy());
  }
  await through('/file/double/ok', FILES['file.txt']);
});
