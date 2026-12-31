import assert from 'node:assert/strict';
import test from 'node:test';
import { onPage } from './page-fixture.mjs';

test('reads tables and code outside the text container, omitting hidden controls and link addresses', async () => {
  const markdown = await onPage(`<article><div class="text"><p>Hello <strong>world</strong></p>
    <a href="https://fixture.invalid/private">Example</a><span hidden>hidden</span></div>
    <code-block><div class="code-block-decoration">JS</div><pre><code>x = 1;</code></pre></code-block>
    <table><tr><th>Key</th><th>Value</th></tr><tr><td>a</td><td>b|c</td></tr></table>
    <button>Copy</button></article>`, ['page/markdown'], () => fixture.mdOf(document.querySelector('article')));
  assert.match(markdown, /Hello \*\*world\*\*/);
  assert.match(markdown, /Example/);
  assert.match(markdown, /```js\nx = 1;\n```/);
  assert.match(markdown, /\| Key \| Value \|\n\| --- \| --- \|\n\| a \| b\\\|c \|/);
  assert.doesNotMatch(markdown, /hidden|Copy|fixture\.invalid/);
});

test('answer completion waits for stable text and rejects thinking, tool labels, open code and cut JSON', async () => {
  const states = await onPage('', ['page/finish'], () => {
    const sample = { text: 'Answer.', stop: 'gone', startedAt: 0, changedAt: 2, quietMs: 10, now: 12 };
    return [sample, { ...sample, now: 11 }, { ...sample, stop: 'running' }, { ...sample, stop: 'unknown' },
      ...['Analyzing the document', 'Recherche effectuée', '```js\nconst x', '```json\n{"x":\n```']
        .map((text) => ({ ...sample, text })), { ...sample, stop: 'running', now: 2_400_000 },
    ].map(fixture.answerState);
  });
  assert.deepEqual(Array.from(states), ['complete', 'running', 'running', 'doubtful',
    'running', 'running', 'running', 'running', 'doubtful']);
});
