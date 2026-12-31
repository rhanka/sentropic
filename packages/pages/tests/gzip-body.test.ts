import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { createGzipBudget, gzipBody, wholeBody } from '../server/stream.ts';

test('a complete source gets a trailer and a failing source cannot finish a gzip stream', async () => {
  const plain = Buffer.from('published HTML'.repeat(5000));
  const packed: Uint8Array[] = [];
  for await (const chunk of gzipBody(wholeBody(plain))) packed.push(chunk);
  assert.deepEqual(gunzipSync(Buffer.concat(packed)), plain);

  const cause = new Error('stored source is incomplete');
  async function* cut() {
    yield plain;
    throw cause;
  }
  const partial: Uint8Array[] = [];
  await assert.rejects(async () => {
    for await (const chunk of gzipBody(cut())) partial.push(chunk);
  }, cause);
  assert.throws(() => gunzipSync(Buffer.concat(partial)));
});

test('gzip admission caps concurrency and source bytes without charging a HEAD check', () => {
  let now = 0;
  const budget = createGzipBudget(() => now);
  const jobs = Array.from({ length: 16 }, () => budget.take(1024));
  assert.ok(jobs.every(Boolean));
  assert.equal(budget.take(1024), undefined);
  assert.equal(budget.take(1024, true), undefined);
  jobs[0]?.();
  jobs[0]?.();
  assert.ok(budget.take(1024));

  const maximum = 8 * 1024 * 1024;
  const bytes = createGzipBudget(() => now);
  assert.ok(bytes.take(maximum, true));
  const release = bytes.take(maximum);
  assert.ok(release);
  release();
  now = 999;
  assert.equal(bytes.take(1024), undefined);
  assert.equal(bytes.take(1024, true), undefined);
  now = 1000;
  assert.equal(bytes.take(maximum + 1), undefined);
  assert.ok(bytes.take(maximum));
});
