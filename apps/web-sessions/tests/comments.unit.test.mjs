import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onPage } from './page-fixture.mjs';

test('page comments are bundled in order with their selected passage or the whole page', async () => {
  const message = await onPage('', ['viewer/compose'], () => fixture.composeComments('First\nSecond', [
    { body: 'Check the figures', target: {} },
    { body: 'Clarify this line', target: { sectionKey: '6:12' } },
  ], { page: 'Page comments', whole: 'Whole page' }));
  assert.equal(message, 'Page comments\n\nWhole page\nCheck the figures\n\n> Second\nClarify this line');
});
