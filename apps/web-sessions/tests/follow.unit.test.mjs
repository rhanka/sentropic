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

test('watcher resets quiet time for a change inside the answer even when the text stays the same', async () => {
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
    now = 90;
    document.querySelector('.assistant:last-of-type').setAttribute('data-status', 'updated');
    watch.refresh();
    now = 110;
    watch.refresh();
    const doneTooSoon = events.some(event => event.type === 'done');
    now = 190;
    watch.refresh();
    const unchanged = watch.unchanged();
    document.querySelector('.assistant:last-of-type').removeAttribute('data-status');
    const changed = !watch.unchanged();
    watch.close();
    return JSON.stringify({ page, events, doneTooSoon, unchanged, changed });
  });
  const { page, events, doneTooSoon, unchanged, changed } = JSON.parse(result);
  assert.deepEqual([doneTooSoon, unchanged, changed], [false, true, true]);
  assert.equal(page.partial, true);
  assert.deepEqual(page.turns.map((turn) => turn.text), ['Older', 'Earlier answer', 'Question', 'Answer']);
  assert.deepEqual(events, [
    { type: 'content_delta', data: { delta: 'Answer' } },
    { type: 'content_replace', data: { turnKey: page.turns[3].key, text: 'Rewritten answer' } },
    { type: 'done', data: { metadata: { state: 'complete', turnKey: page.turns[3].key, observedRunning: true } } },
  ]);
});

test('Stop restarts the quiet time and invalidates a sealed answer', async () => {
  const result = await onPage('<p class="user">Question</p><p class="assistant">Answer.</p><button>Stop</button>',
    ['page/reader', 'page/watcher'], async () => {
      const markers = { user: '.user', assistant: '.assistant', stop: 'button' };
      const stop = document.querySelector('button');
      const { cursor } = fixture.readPage(document, markers);
      let now = 0;
      const events = [];
      const watch = fixture.watchSession({ document, markers, cursor, quietMs: 100, now: () => now,
        bound: () => true, signal: new AbortController().signal, emit: event => events.push(event) });
      const showStop = (visible, at) => { stop.hidden = !visible; now = at; watch.refresh(); };
      showStop(false, 10);
      showStop(true, 90);
      showStop(false, 95);
      now = 110;
      watch.refresh();
      const finishedEarly = events.some(event => event.type === 'done');
      now = 195;
      watch.refresh();
      const finished = events.at(-1)?.data.metadata?.state;
      const sealed = watch.unchanged();
      stop.hidden = false;
      await Promise.resolve(); // Deliver the Stop mutation before hiding the control again.
      stop.hidden = true;
      const withdrawn = !watch.unchanged();
      stop.hidden = false;
      const next = fixture.watchSession({ document, markers, cursor, quietMs: 100, now: () => now,
        bound: () => true, signal: new AbortController().signal, emit: () => {} });
      stop.hidden = true;
      now = 210;
      next.refresh();
      now = 310;
      next.refresh();
      const sealedAgain = next.unchanged();
      stop.hidden = false;
      const refusedImmediately = !next.unchanged();
      watch.close();
      next.close();
      return { finishedEarly, finished, sealed, withdrawn, sealedAgain, refusedImmediately };
    });
  assert.deepEqual({ ...result }, { finishedEarly: false, finished: 'complete', sealed: true,
    withdrawn: true, sealedAgain: true, refusedImmediately: true });
});

test('identical questions each have a cursor that follows their own answer', async () => {
  const answers = await onPage('<p class="user">Repeat</p><p class="assistant">First answer</p>',
    ['page/reader', 'page/watcher'], () => {
      const markers = { user: '.user', assistant: '.assistant' };
      function follow() {
        const { cursor } = fixture.readPage(document, markers);
        const events = [];
        const watch = fixture.watchSession({ document, markers, cursor, quietMs: 100, bound: () => true,
          signal: new AbortController().signal, emit: event => events.push(event) });
        return { cursor, events, watch };
      }
      const first = follow();
      document.body.insertAdjacentHTML('beforeend', '<p class="user">Repeat</p>');
      first.watch.refresh();
      const second = follow();
      document.body.insertAdjacentHTML('beforeend', '<p class="assistant">Second answer</p>');
      second.watch.refresh();
      second.watch.close();
      return [first, second].map(({ cursor, events }) => ({ cursor, events }));
    });
  assert.notEqual(answers[0].cursor, answers[1].cursor);
  assert.deepEqual(JSON.parse(JSON.stringify(answers.map(answer => answer.events))), [
    [{ type: 'content_delta', data: { delta: 'First answer' } }, { type: 'refused', data: { reason: 'wrong_session' } }],
    [{ type: 'content_delta', data: { delta: 'Second answer' } }],
  ]);
});
