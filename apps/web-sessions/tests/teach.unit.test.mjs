import assert from 'node:assert/strict';
import test from 'node:test';
import { onPage } from './page-fixture.mjs';

test('teaching generalizes turn markers and rejects private controls', async () => {
  const selectors = await onPage(`<input type="password" id="private"><textarea class="composer"></textarea>
    <button aria-label="Send">Send</button><button aria-label="Stop generating">Stop</button>
    <article data-message-author-role="user"><p>Owner-specific question</p></article>
    <article data-message-author-role="assistant"><p>Owner-specific answer</p></article>
    <a role="button" href="https://fixture.invalid/private">Send</a>`, ['page/teach'], () => {
    const pick = (selector, step) => fixture.teachSelector(document.querySelector(selector), step)?.selector ?? null;
    return [pick('#private', 'composer'), pick('textarea', 'composer'), pick('button', 'send'),
      pick('button:nth-of-type(2)', 'stop'), pick('article p', 'user'),
      pick('article:nth-of-type(2) p', 'assistant'), pick('a', 'send')];
  });
  assert.deepEqual(Array.from(selectors), [null, 'textarea.composer', 'button[aria-label="Send"]',
    'button[aria-label="Stop generating"]', 'article[data-message-author-role="user"]',
    'article[data-message-author-role="assistant"]', null]);
});
