import assert from 'node:assert/strict';
import { test } from 'node:test';
import { publishedFrameUrl } from '../shell/svelte/src/reader-location.ts';

const ORIGIN = 'https://o.example';
const BARE = `${ORIGIN}/index.html`;

test('fragment-preserved', () => {
  assert.equal(publishedFrameUrl(ORIGIN, ''), BARE);
  assert.equal(publishedFrameUrl(ORIGIN, '#x'), `${BARE}#x`);
  assert.equal(publishedFrameUrl(ORIGIN, '#'), BARE);
});

test('encoded-fragment-verbatim', () => {
  for (const hash of ['#caf%C3%A9', '#café', '#%2f', '#%ZZ', '#a#b', '#section?tab=definitions', '#%20x']) {
    assert.equal(publishedFrameUrl(ORIGIN, hash), `${BARE}${hash}`);
  }
});

test('query-never-forwarded', () => {
  const plain = publishedFrameUrl(ORIGIN, '#x');
  assert.equal(plain, `${BARE}#x`);
  const hashed = publishedFrameUrl(ORIGIN, '#section?tab=definitions');
  assert.equal(hashed, `${BARE}#section?tab=definitions`);
  assert.equal(hashed.slice(0, hashed.indexOf('#')).includes('?'), false);
  for (const hash of ['', '#x', '#section?tab=definitions']) {
    assert.equal(publishedFrameUrl(ORIGIN, hash).includes('releaseId'), false);
  }
  assert.equal(publishedFrameUrl(ORIGIN, 'x').includes('#'), false);
});

test('pinned-origin-preserved', () => {
  assert.equal(publishedFrameUrl('https://r-123.o.example', '#x'), 'https://r-123.o.example/index.html#x');
  assert.equal(publishedFrameUrl('http://localhost:5173', ''), 'http://localhost:5173/index.html');
});
