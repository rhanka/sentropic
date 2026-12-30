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

test('an attachment-only rich draft is preserved before typing', async () => {
  const result = await onPage('<div contenteditable="true"><span contenteditable="false"><img></span></div><button>Send</button>',
    ['page/typing'], async () => {
      const editor = document.querySelector('div');
      Object.defineProperty(editor, 'isContentEditable', { value: true });
      const delivery = await fixture.sendInPage({ document, composer: 'div', send: 'button',
        request: { inputId: 'attachment', text: 'Text' }, signal: new AbortController().signal,
        check: () => undefined, pressing: async () => { throw Error('Unexpected press'); }, seen: () => undefined });
      return JSON.stringify({ delivery, attached: !!editor.querySelector('img') });
    });
  assert.deepEqual(JSON.parse(result), {
    delivery: { inputId: 'attachment', disposition: 'refused', reason: 'draft_present' }, attached: true,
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

test('navigation while pressing is stored prevents the click, and a fresh send can observe its turn', async () => {
  const result = await onPage('<textarea></textarea><button>Send</button>', ['page/typing'], async () => {
    let bound = true;
    let clicks = 0;
    document.querySelector('button').onclick = () => { clicks++; };
    const options = { document, composer: 'textarea', send: 'button', request: { inputId: 'moved', text: 'Text' },
      signal: new AbortController().signal, check: () => bound ? undefined : 'wrong_session',
      pressing: async () => { bound = false; return true; }, seen: () => ({ turnKey: 'user:one' }) };
    const crossed = await fixture.sendInPage(options);
    const cleaned = document.querySelector('textarea').value;
    bound = true;
    const applied = await fixture.sendInPage({ ...options, request: { inputId: 'fresh', text: 'Text' }, pressing: async () => true });
    return JSON.stringify({ crossed, applied, cleaned, clicks });
  });
  assert.deepEqual(JSON.parse(result), { crossed: { inputId: 'moved', disposition: 'uncertain' },
    applied: { inputId: 'fresh', disposition: 'applied', turnKey: 'user:one' }, cleaned: '', clicks: 1 });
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

test('the page confirms a single send when it renders spaces and line breaks differently', async () => {
  const result = await onPage('<textarea></textarea><button>Send</button>', ['page/main'], async () => {
    const text = 'A  question\n\nwith a space\u00a0here';
    let sent;
    let clicks = 0;
    let receive;
    document.querySelector('button').onclick = () => {
      clicks++;
      sent = document.querySelector('textarea').value;
      document.body.insertAdjacentHTML('beforeend', '<p class="user">A question<br>with a space here</p>');
    };
    const timer = window.setTimeout;
    window.setTimeout = (callback, ms) => timer(callback, Math.min(ms, 10));
    await fixture.installSessionPage(document, {
      id: 'ours', sendMessage: async () => ({ allowed: true }),
      onMessage: { addListener: listener => { receive = listener; } },
    }, () => 'claude-web');
    const recipe = JSON.stringify({ v: 1, provider: 'claude-web', path: '/chat/<id>', revision: 1,
      selectors: { composer: 'textarea', send: 'button', stop: '.stop', user: '.user', assistant: '.answer' },
      labels: {}, quietMs: 45_000, maxChars: 30_000 });
    const delivery = await new Promise(resolve => receive({ type: 'web-sessions:page', action: 'send',
      binding: { sessionId: 'one', address: document.URL, recipe }, request: { inputId: 'once', text } }, { id: 'ours' }, resolve));
    return { clicks, exactTextTyped: sent === text, disposition: delivery.disposition, cursor: delivery.turnKey };
  });
  assert.equal(result.clicks, 1);
  assert.equal(result.exactTextTyped, true);
  assert.equal(result.disposition, 'applied');
  assert.ok(result.cursor);
});
