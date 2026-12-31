import assert from 'node:assert/strict';
import test from 'node:test';
import { onPage } from './page-fixture.mjs';

test('a page keeps the same watch and retries the latest answer after an unanswered event', async () => {
  const result = await onPage('<p class="question">Question</p><p class="answer">First part.</p><button class="stop">Stop</button>',
    ['page/main', 'page/reader'], async () => {
      let receive;
      const updates = [];
      let recovered;
      const received = new Promise(resolve => { recovered = resolve; });
      const runtime = { id: 'ours', sendMessage: async message => {
        if (message.type === 'web-sessions:page-ready') return { allowed: true };
        updates.push([message.watchId, message.event.type, message.event.data.text]);
        if (updates.length === 1) throw Error('The worker stopped');
        if (message.event.data.text === 'Second part.') recovered();
        return { allowed: true };
      }, onMessage: { addListener: listener => { receive = listener; } } };
      await fixture.installSessionPage(document, runtime, () => 'chatgpt-web');
      Object.defineProperty(document, 'URL', { value: 'https://chatgpt.com/c/one' });
      for (const element of document.body.children) element.getClientRects = () => [{}];
      const selectors = { composer: 'textarea', send: 'button.send', stop: '.stop', user: '.question', assistant: '.answer' };
      const { cursor } = fixture.readPage(document, selectors);
      const binding = { address: document.URL, sessionId: 'conversation', recipe: JSON.stringify({
        v: 1, provider: 'chatgpt-web', path: '/c/<id>', revision: 1, selectors, quietMs: 20_000, maxChars: 30_000, labels: {},
      }) };
      const call = command => new Promise(resolve => receive({ type: 'web-sessions:page', ...command }, { id: 'ours' }, resolve));
      await call({ action: 'follow', binding, cursor, watchId: 'same-watch' });
      document.querySelector('.answer').textContent = 'Second part.';
      const result = await Promise.race([received.then(() => true), new Promise(resolve => setTimeout(() => resolve(false), 1_150))]);
      const seen = updates.slice();
      await call({ action: 'cancel', operation: 'follow', watchId: 'same-watch' });
      return JSON.stringify({ result, seen });
    });
  assert.deepEqual(JSON.parse(result), { result: true, seen: [
    ['same-watch', 'content_replace', 'First part.'], ['same-watch', 'content_replace', 'Second part.'],
  ] });
});

test('the page channel ignores page messages and checks the conversation before acting', async () => {
  const result = await onPage('<p class="user">First question</p><p class="answer">First answer</p>',
    ['page/main'], async () => {
      const replies = [];
      const messages = [];
      let receive;
      const runtime = {
        id: 'local-extension', onMessage: { addListener: (listener) => { receive = listener; } },
        async sendMessage(message) { messages.push(message); return { allowed: true }; },
      };
      await fixture.installSessionPage(document, runtime, () => 'copilot-web');
      const binding = { sessionId: 'one', address: location.href, recipe: JSON.stringify({
        v: 1, provider: 'copilot-web', revision: 1, path: '/chat/<id>', quietMs: 45000, maxChars: 30000,
        selectors: { user: '.user', assistant: '.answer', stop: '.stop', send: '.send', composer: '.composer' }, labels: {},
      }) };
      const request = { type: 'web-sessions:page', action: 'read', binding };
      window.postMessage(request, '*');
      receive(request, { id: 'other' }, (reply) => replies.push(reply));
      receive(request, { id: runtime.id, tab: { id: 2 } }, (reply) => replies.push(reply));
      const worker = { id: runtime.id };
      const read = await new Promise((resolve) => receive(request, worker, resolve));
      history.pushState({}, '', '/chat/two');
      const crossed = await new Promise((resolve) => receive(request, worker, resolve));
      return JSON.stringify({ replies, messages, read, crossed });
    });
  const { replies, messages, read, crossed } = JSON.parse(result);
  assert.deepEqual(replies, []);
  assert.deepEqual(messages, [{ type: 'web-sessions:page-ready' }]);
  assert.deepEqual(read.turns.map((turn) => turn.text), ['First question', 'First answer']);
  assert.deepEqual(crossed, { reason: 'wrong_session' });
});
