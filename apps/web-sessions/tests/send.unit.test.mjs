import assert from 'node:assert/strict';
import test from 'node:test';
import { onPage } from './page-fixture.mjs';

test('draft-kept and moved-tab-refused before Send can press', async () => {
  const result = await onPage('<textarea>Owner draft</textarea><button>Send</button>', ['page/typing'], async () => {
    const box = document.querySelector('textarea');
    const button = document.querySelector('button');
    let presses = 0;
    let bound = true;
    button.onclick = () => { presses++; };
    const options = { document, composer: 'textarea', send: 'button', request: { inputId: 'a', text: 'Text' },
      signal: new AbortController().signal, check: () => bound ? undefined : 'wrong_session',
      pressing: async () => true, seen: () => undefined };
    const draft = await fixture.sendInPage(options);
    const original = box.value;
    box.value = '';
    box.addEventListener('input', () => { bound = false; }, { once: true });
    const moved = await fixture.sendInPage(options);
    return JSON.stringify({ draft, original, moved, presses, remaining: box.value });
  });
  assert.deepEqual(JSON.parse(result), {
    draft: { inputId: 'a', disposition: 'refused', reason: 'draft_present' }, original: 'Owner draft',
    moved: { inputId: 'a', disposition: 'refused', reason: 'wrong_session' }, presses: 0, remaining: '',
  });
});

test('pressing is durable before the single click and a missing trace remains uncertain', async () => {
  const result = await onPage('<textarea></textarea><button>Send</button>', ['page/typing'], async () => {
    const order = [];
    document.querySelector('button').onclick = () => order.push('click');
    const delivery = await fixture.sendInPage({ document, composer: 'textarea', send: 'button',
      request: { inputId: 'once', text: 'Text' }, signal: new AbortController().signal,
      check: () => undefined, pressing: async () => { order.push('pressing'); return true; },
      seen: () => undefined, traceMs: 1 });
    return JSON.stringify({ order, delivery, remaining: document.querySelector('textarea').value });
  });
  assert.deepEqual(JSON.parse(result), { order: ['pressing', 'click'],
    delivery: { inputId: 'once', disposition: 'uncertain' }, remaining: 'Text' });
});

test('Stop presses the visible native control in the bound conversation', async () => {
  const result = await onPage('<button class="stop">Stop</button>', ['page/stop'], async () => {
    const button = document.querySelector('button');
    let clicks = 0;
    button.onclick = () => { clicks++; button.remove(); };
    const crossed = await fixture.stopInPage(document, '.stop', () => false);
    const result = await fixture.stopInPage(document, '.stop', () => true);
    return JSON.stringify({ crossed, result, clicks });
  });
  assert.deepEqual(JSON.parse(result), { crossed: 'uncertain', result: 'stopped', clicks: 1 });
});
