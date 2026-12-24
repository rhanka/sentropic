import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { element } from '../src/ui/ds/contract.ts';
import type { ChatSession, SessionListProperties } from '../src/ui/ds/contract.ts';
import { defineElements } from '../src/ui/ds/elements.ts';
import { browserFixture, button } from './fixtures/ui/browser.ts';

const session = (id: string, more: Partial<ChatSession> = {}): ChatSession => ({ id, title: 'Session ' + id, ...more });

function mounted(t: TestContext) {
  const { root, window } = browserFixture();
  t.after(() => window.happyDOM.close());
  const doc = root.ownerDocument;
  defineElements(doc.defaultView!);
  const list = element(root, 'st-chat-session-list');
  const selected: string[] = [];
  list.addEventListener('st-session-select', (event) => selected.push((event as CustomEvent).detail.id));
  const draw = (groups: SessionListProperties['groups'], more: Partial<SessionListProperties> = {}) => list.assign({
    label: 'Sessions', groups, activeId: undefined, controlled: true, statusLabels: { waiting: 'waits for you' }, statusTones: { waiting: 'warning' },
    locale: 'en', emptyLabel: 'Nothing here', labels: { unread: 'New', pending: (count) => `${count} requests`, omitted: (count) => `${count} more` }, ...more,
  });
  const only = (...sessions: ChatSession[]) => draw([{ id: 'all', label: '', sessions }]);
  return { doc, list, draw, only, selected };
}

test('a row says its name, then its state, its tool, its last line and what is new', (t) => {
  const { doc, list, only } = mounted(t);
  only(session('a', { status: 'waiting', agent: 'Claude', detail: 'Atelier', preview: 'Which version?', unread: true, pendingCount: 2 }));
  const row = button(list, 'Session a');
  const said = row.getAttribute('aria-describedby')!.split(' ').map((id) => doc.getElementById(id)!.textContent);
  assert.deepEqual(said, ['waits for you', 'Claude', 'Atelier', 'Which version?', 'New', '2 requests']);
  assert.match(row.textContent!, /^Session a.*waits for you.*Claude.*Atelier.*Which version\?.*New.*2 requests$/);
  assert.ok(row.querySelector('.st-statusDot__dot--warning'));
  only(session('a'));
  assert.equal(row.textContent, 'Session a');
  assert.equal(row.hasAttribute('aria-describedby'), false, 'nothing is named that is not there');
});

test('a word that this page does not know is shown without a colour, and a name is never markup', (t) => {
  const { list, only } = mounted(t);
  only(session('a', { status: 'rebooting', title: '<img src=x onerror=alert(1)>' }));
  assert.match(list.textContent!, /<img src=x onerror=alert\(1\)>.*rebooting/);
  assert.equal(list.querySelector('img'), null);
  assert.ok(list.querySelector('.st-statusDot__dot--neutral'));
});

test('a heading names a group only when the page gives it a name', (t) => {
  const { list, draw } = mounted(t);
  draw([{ id: 'first', label: 'Yours', sessions: [session('a')] }, { id: 'others', label: 'Others', sessions: [session('b')], omittedCount: 3 }]);
  assert.deepEqual([...list.querySelectorAll('h3')].map((node) => node.textContent), ['Yours', 'Others']);
  assert.equal(list.querySelector('ul')!.getAttribute('aria-labelledby'), list.querySelector('h3')!.id);
  assert.match(list.textContent!, /3 more$/);
  draw([{ id: 'others', label: '', sessions: [session('b')] }]);
  assert.equal(list.querySelector('h3'), null);
  assert.equal(list.querySelector('ul')!.hasAttribute('aria-labelledby'), false);
  draw([]);
  assert.equal(list.textContent, 'Nothing here');
});

test('a row stays the same button while it changes, and only an open one can be chosen', (t) => {
  const { list, only, draw, selected } = mounted(t);
  only(session('a', { status: 'waiting' }), session('b', { disabled: true }));
  const row = button(list, 'Session a');
  const words = row.firstElementChild;
  only(session('a', { status: 'waiting' }), session('b', { disabled: true }));
  assert.equal(row.firstElementChild, words, 'nothing is drawn again for nothing');
  only(session('a', { preview: 'Done' }), session('b', { disabled: true }));
  assert.equal(button(list, 'Session a'), row, 'a tap that has begun reaches its row');
  row.click();
  button(list, 'Session b').click();
  assert.deepEqual(selected, ['a']);
  draw([{ id: 'all', label: '', sessions: [session('a'), session('b')] }], { activeId: 'b' });
  assert.deepEqual([...list.querySelectorAll('[aria-current]')], [button(list, 'Session b')]);
});

test('the focus follows its row to another group, and stays in the list when the row goes away', (t) => {
  const { doc, list, draw, only } = mounted(t);
  only(session('a'), session('b'));
  button(list, 'Session b').focus();
  draw([{ id: 'first', label: 'Yours', sessions: [session('b')] }, { id: 'others', label: 'Others', sessions: [session('a')] }]);
  assert.equal(doc.activeElement, button(list, 'Session b'));
  only(session('a'), session('c'));
  assert.equal(doc.activeElement, button(list, 'Session a'));
  assert.equal(list.focusSession('c'), true);
  assert.equal(doc.activeElement, button(list, 'Session c'));
  only(session('c', { disabled: true }));
  assert.equal(list.focusSession('c'), false);
});

test('an element that the design system brings is not replaced', (t) => {
  const { window } = browserFixture();
  t.after(() => window.happyDOM.close());
  const win = window as unknown as Window & typeof globalThis;
  class Theirs extends win.HTMLElement {}
  win.customElements.define('st-chat-thread', Theirs);
  defineElements(win);
  defineElements(win);
  assert.equal(win.customElements.get('st-chat-thread'), Theirs);
  assert.ok(win.customElements.get('st-chat-session-list'));
});
