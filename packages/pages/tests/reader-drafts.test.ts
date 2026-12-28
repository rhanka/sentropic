import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDraftStore, pageDraftKey, placeDraftKey, threadDraftKey, type DraftAnchor } from '../shell/svelte/src/selection/drafts.ts';

const block = (path: string, version = 'release-1'): DraftAnchor => ({
  kind: 'block',
  context: { version, width: 390, height: 844, zoom: 1, theme: 'light' },
  container: { path, points: [[0, 0], [1, 0], [1, 1], [0, 1]] },
  elements: [{ id: '', role: 'paragraph', path, text: 'Morning observations', points: [[0, 0], [1, 0], [1, 1], [0, 1]], share: 1 }],
});

test('a block draft key stays with the place across a republication', () => {
  const before = placeDraftKey('page-1', 'reader-1', block('#a'));
  const after = placeDraftKey('page-1', 'reader-1', block('#a', 'release-2'));
  assert.equal(after, before);
  assert.notEqual(placeDraftKey('page-1', 'reader-1', block('#b')), before);
  assert.notEqual(placeDraftKey('page-2', 'reader-1', block('#a')), before);
  assert.notEqual(placeDraftKey('page-1', 'reader-2', block('#a')), before);
});

test('a text draft key follows the quoted passage, not its box', () => {
  const text = (quote: string): DraftAnchor => ({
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
  assert.equal(store.body(thread), 'Unsent reply');
  store.save(thread, '');
  assert.equal(store.body(thread), '');
  assert.equal(store.has(thread), false);
  store.clear(place);
  assert.equal(store.body(place), '');
  assert.equal(store.body('other'), 'Untouched');
});
