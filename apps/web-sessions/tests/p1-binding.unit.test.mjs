import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onPage } from './page-fixture.mjs';

test('a taught session identifies the first question and rejects an addressless conversation change', async () => {
  const result = await onPage('<main><p class="question">First question</p><p class="answer">Answer</p></main>',
    ['page/main'], async () => {
      let receive;
      const runtime = { id: 'ours', sendMessage: async () => ({ allowed: true }),
        onMessage: { addListener: listener => { receive = listener; } } };
      await fixture.installSessionPage(document, runtime, () => 'copilot-web');
      document.querySelectorAll('p').forEach(element => { element.getClientRects = () => [{}]; });
      const recipe = JSON.stringify({ v: 1, provider: 'copilot-web', path: '/', revision: 1,
        selectors: { composer: 'textarea', send: 'button.send', stop: 'button.stop', user: '.question', assistant: '.answer' },
        labels: {}, quietMs: 45_000, maxChars: 30_000 });
      const call = (action, firstQuestion) => new Promise(resolve => receive({ type: 'web-sessions:page', action,
        binding: { sessionId: 'test', address: document.URL, recipe, taught: true, firstQuestion } }, { id: 'ours' }, resolve));
      const identified = await call('identify');
      const withoutApproval = await call('read');
      const withApproval = await call('read', identified.firstQuestion);
      document.querySelector('.question').textContent = 'Different question';
      const moved = await call('read', identified.firstQuestion);
      return { identified, withoutApproval, turns: withApproval.turns?.length, moved };
    });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    identified: { firstQuestion: 'First question' }, withoutApproval: { reason: 'wrong_session' }, turns: 2,
    moved: { reason: 'wrong_session' },
  });
});
