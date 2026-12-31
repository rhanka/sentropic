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

test('teaching can use the owner-selected classes and localized controls without a recipe', async () => {
  const selectors = await onPage(`<textarea></textarea><button type="submit">Send</button>
    <div class="question"><p>Question</p></div><div class="answer"><p>Answer</p></div>
    <button aria-label="Stop streaming">Stop</button>`, ['page/teach'], () => {
    const steps = ['composer', 'send', 'user', 'assistant', 'stop'];
    const nodes = document.querySelectorAll('textarea, button, p');
    return Array.from(nodes, (node, index) => fixture.teachSelector(node, steps[index])?.selector);
  });
  assert.deepEqual(Array.from(selectors), ['textarea', 'button[type="submit"]', 'div.question', 'div.answer',
    'button[aria-label="Stop streaming"]']);
});
