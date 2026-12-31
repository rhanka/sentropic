import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDraftStore, pageDraftKey, placeDraftKey, threadDraftKey } from '../shell/svelte/src/selection/drafts.ts';
import type { ReviewAnchor } from '../core/src/review/anchor.ts';

const block = (path: string, version = 'release-1'): ReviewAnchor => ({
  kind: 'block',
  context: { version, width: 390, height: 844, zoom: 1, theme: 'light' },
  container: { path, points: [[0, 0], [1, 0], [1, 1], [0, 1]] },
  elements: [{ id: '', role: 'paragraph', path, text: 'Morning observations', points: [[0, 0], [1, 0], [1, 1], [0, 1]], share: 1 }],
});

test('a block draft key stays with the place across a republication', () => {
  const before = placeDraftKey('page-1', 'reader-1', block('#a'));
  // A republication changes the version, and may change the frame size and
  // theme with it: the place key must still find the kept text.
  const republication: ReviewAnchor = {
    ...block('#a', 'release-2'),
    context: { version: 'release-2', width: 1440, height: 900, zoom: 2, theme: 'dark' },
  };
  const after = placeDraftKey('page-1', 'reader-1', republication);
  assert.equal(after, before);
  const store = createDraftStore();
  store.save(before, 'Unsent across releases');
  assert.equal(store.body(after), 'Unsent across releases');
  assert.notEqual(placeDraftKey('page-1', 'reader-1', block('#b')), before);
  assert.notEqual(placeDraftKey('page-2', 'reader-1', block('#a')), before);
  assert.notEqual(placeDraftKey('page-1', 'reader-2', block('#a')), before);
});

test('a text draft key follows the quoted passage, not its box', () => {
  const text = (quote: string): ReviewAnchor => ({
    ...block('#a'),
    kind: 'text',
    quote,
    container: { path: '#a', points: [[0.1, 0.2], [0.3, 0.2], [0.3, 0.4], [0.1, 0.4]] },
  });
  assert.equal(placeDraftKey('page-1', 'reader-1', text('water')), placeDraftKey('page-1', 'reader-1', {
    ...text('water'), container: { path: '#a', points: [[0.9, 0.9], [1, 0.9], [1, 1], [0.9, 1]] },
  }));
  assert.notEqual(placeDraftKey('page-1', 'reader-1', text('water')), placeDraftKey('page-1', 'reader-1', text('level')));
});

test('thread and whole-page keys never cross a page or a person', () => {
  assert.notEqual(threadDraftKey('page-1', 'reader-1', 'thread-1'), threadDraftKey('page-1', 'reader-1', 'thread-2'));
  assert.notEqual(threadDraftKey('page-1', 'reader-1', 'thread-1'), threadDraftKey('page-2', 'reader-1', 'thread-1'));
  assert.notEqual(threadDraftKey('page-1', 'reader-1', 'thread-1'), threadDraftKey('page-1', 'reader-2', 'thread-1'));
  assert.notEqual(pageDraftKey('page-1', 'reader-1'), pageDraftKey('page-2', 'reader-1'));
  assert.notEqual(pageDraftKey('page-1', 'reader-1'), pageDraftKey('page-1', 'reader-2'));
  assert.notEqual(pageDraftKey('page-1', 'reader-1'), threadDraftKey('page-1', 'reader-1', 'thread-1'));
});

test('a draft is kept until it is cleared or emptied', () => {
  const store = createDraftStore();
  const thread = threadDraftKey('page-1', 'reader-1', 'thread-1');
  const place = placeDraftKey('page-1', 'reader-1', block('#a'));
  assert.equal(store.body(thread), '');
  store.save(thread, 'Unsent reply');
  store.save(place, 'Unsent note');
  store.save('other', 'Untouched');
  assert.equal(store.hasText(), true);
  assert.equal(store.body(thread), 'Unsent reply');
  store.save(thread, '');
  assert.equal(store.body(thread), '');
  assert.equal(store.has(thread), false);
  store.clear(place);
  assert.equal(store.body(place), '');
  assert.equal(store.body('other'), 'Untouched');
  store.save(place, 'Unsent note');
  store.clearAll();
  assert.equal(store.body(place), '');
  assert.equal(store.body('other'), '');
  store.save(place, '  ');
  assert.equal(store.hasText(), false, 'spaces are not a text to lose');
});

test('only drafts that already exist when comments change are announced as kept', () => {
  const store = createDraftStore();
  const thread = threadDraftKey('page-1', 'reader-1', 'thread-1');
  const page = pageDraftKey('page-1', 'reader-1');
  store.save(thread, 'First draft');
  store.markKept();
  assert.equal(store.isKept(thread), true);
  store.save(page, 'Newer draft');
  assert.equal(store.isKept(page), false);
  store.save(thread, '');
  store.save(thread, 'Replacement draft');
  assert.equal(store.isKept(thread), false);
  store.markKept();
  assert.equal(store.isKept(page), true);
  assert.equal(store.resume(thread), true);
  assert.equal(store.isKept(thread), false);
  assert.equal(store.body(thread), 'Replacement draft');
  assert.equal(store.isKept(page), true);
  store.clearAll();
  assert.equal(store.isKept(page), false);
  assert.equal(store.isKept(thread), false);
});
