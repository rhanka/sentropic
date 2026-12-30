import assert from 'node:assert/strict';
import test from 'node:test';
import { onPage } from './page-fixture.mjs';

test('crossed-answer-stops before reading turns after the conversation moves', async () => {
  const events = await onPage('<p class="user">Question</p><p class="assistant">First</p>',
    ['page/reader', 'page/watcher'], () => {
      const markers = { user: '.user', assistant: '.assistant', stop: '.stop' };
      const { cursor } = fixture.readPage(document, markers);
      let bound = true;
      const events = [];
      const watch = fixture.watchSession({ document, markers, cursor, quietMs: 100, bound: () => bound,
        signal: new AbortController().signal, emit: (event) => events.push(event) });
      bound = false;
      document.querySelector('.assistant').textContent = 'Other conversation';
      watch.refresh();
      return JSON.stringify(events);
    });
  assert.deepEqual(JSON.parse(events), [
    { type: 'content_delta', data: { delta: 'First' } }, { type: 'refused', data: { reason: 'wrong_session' } },
  ]);
});

test('watcher follows the question cursor, reports replacement, and waits after Stop disappears', async () => {
  const result = await onPage(`<p class="user">Older</p><p class="assistant">Earlier answer</p>
    <p class="user">Question</p><p class="assistant">Answer</p><button class="stop">Stop</button>`,
  ['page/reader', 'page/watcher'], () => {
    const markers = { user: '.user', assistant: '.assistant', stop: '.stop' };
    const page = fixture.readPage(document, markers);
    let now = 0;
    const events = [];
    const watch = fixture.watchSession({ document, markers, cursor: page.cursor, quietMs: 100,
      bound: () => true, signal: new AbortController().signal, emit: (event) => events.push(event), now: () => now });
    document.querySelector('.assistant:last-of-type').textContent = 'Rewritten answer';
    watch.refresh();
    document.querySelector('.stop').remove();
    now = 10;
    watch.refresh();
    now = 110;
    watch.refresh();
    return JSON.stringify({ page, events });
  });
  const { page, events } = JSON.parse(result);
  assert.equal(page.partial, true);
  assert.deepEqual(page.turns.map((turn) => turn.text), ['Older', 'Earlier answer', 'Question', 'Answer']);
  assert.deepEqual(events, [
    { type: 'content_delta', data: { delta: 'Answer' } },
    { type: 'content_replace', data: { turnKey: page.turns[3].key, text: 'Rewritten answer' } },
    { type: 'done', data: { metadata: { state: 'complete', turnKey: page.turns[3].key } } },
  ]);
});
