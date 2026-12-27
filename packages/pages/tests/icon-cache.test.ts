import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createIconCache } from '../server/favicon.ts';

const icon = (text: string) => ({ type: 'image/svg+xml', bytes: Buffer.from(text) });

test('two simultaneous requests for one release cause a single load', async () => {
  const cache = createIconCache();
  let loads = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const load = async () => { loads++; await gate; return icon('a'); };
  const first = cache.resolve('page/release', load);
  const second = cache.resolve('page/release', load);
  release();
  assert.deepEqual(await first, icon('a'));
  assert.deepEqual(await second, icon('a'));
  assert.equal(loads, 1);
  assert.deepEqual(await cache.resolve('page/release', load), icon('a'));
  assert.equal(loads, 1);
});

test('a failed load is never cached as no icon', async () => {
  const cache = createIconCache();
  let loads = 0;
  const load = async () => {
    loads++;
    if (loads === 1) throw new Error('store unavailable');
    return undefined;
  };
  await assert.rejects(() => cache.resolve('page/release', load), /store unavailable/);
  assert.equal(await cache.resolve('page/release', load), undefined);
  assert.equal(await cache.resolve('page/release', load), undefined);
  assert.equal(loads, 3);
});

test('the cache is strictly bounded in entries and in bytes', async () => {
  const cache = createIconCache(2, 10);
  const loads = new Map<string, number>();
  const loadFor = (key: string, bytes: string) => async () => {
    loads.set(key, (loads.get(key) ?? 0) + 1);
    return icon(bytes);
  };
  await cache.resolve('a', loadFor('a', 'aaaa'));
  await cache.resolve('b', loadFor('b', 'bbbb'));
  await cache.resolve('c', loadFor('c', 'cccc'));
  assert.deepEqual(await cache.resolve('b', loadFor('b', 'bbbb')), icon('bbbb'));
  assert.deepEqual(await cache.resolve('c', loadFor('c', 'cccc')), icon('cccc'));
  assert.equal(loads.get('b'), 1);
  assert.equal(loads.get('c'), 1);
  await cache.resolve('a', loadFor('a', 'aaaa'));
  assert.equal(loads.get('a'), 2);
  // An icon larger than the byte budget is served but never retained.
  const big = 'x'.repeat(11);
  assert.deepEqual(await cache.resolve('big', loadFor('big', big)), icon(big));
  assert.deepEqual(await cache.resolve('big', loadFor('big', big)), icon(big));
  assert.equal(loads.get('big'), 2);
});
