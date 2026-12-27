import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scrollSurface } from '../src/ui/chat/scroll.ts';
import { sessionChat } from '../src/ui/chat/session.ts';
import { browserFixture } from './fixtures/ui/browser.ts';

test('observes a late thread wrapper, releases its replacement and stops at disposal', async t => {
  const { root, window } = browserFixture();
  t.after(() => window.happyDOM.close());
  const observed = new Set<Element>();
  Object.defineProperty(window, 'ResizeObserver', { configurable: true, value: class {
    observe(el: Element) { observed.add(el); }
    unobserve(el: Element) { observed.delete(el); }
    disconnect() { observed.clear(); }
  } });
  const surface = scrollSurface(root, () => {}, () => {});
  const wrapper = () => root.ownerDocument.createElement('div');
  for (const el of [wrapper(), wrapper()]) {
    root.replaceChildren(el);
    await window.happyDOM.waitUntilComplete();
    assert.equal(observed.size, 2);
    assert.ok(observed.has(root) && observed.has(el));
  }
  surface.dispose();
  root.replaceChildren(wrapper());
  await window.happyDOM.waitUntilComplete();
  assert.equal(observed.size, 0);
});

test('a dropped control request cannot redraw the disposed session', async t => {
  const { root, window } = browserFixture();
  t.after(() => window.happyDOM.close());
  let draws = 0;
  const terminal = {
    subscribe: () => () => {},
    snapshot: () => ({ mapped: false }),
  } as unknown as Parameters<typeof sessionChat>[1]['terminal'];
  const chat = sessionChat(root, {
    terminal, sid: 'one', draft: { text: '' }, fetcher: fetch, agent: () => '', waiting: () => false,
    panes: () => { draws++; },
  });
  chat.changed();
  chat.dispose();
  const frame = t.mock.method(window, 'requestAnimationFrame');
  chat.changed();
  assert.equal(frame.mock.callCount(), 0);
  await window.happyDOM.waitUntilComplete();
  assert.equal(draws, 0);
});
