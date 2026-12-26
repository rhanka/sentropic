import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { element } from '../src/ui/ds/contract.ts';
import type { ChatSession, SessionListProperties } from '../src/ui/ds/contract.ts';
import { defineElements } from '../src/ui/ds/elements.ts';
import { browserFixture, button } from './fixtures/ui/browser.ts';
import { same, sameAll } from './fixtures/ui/same.ts';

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
    label: 'Sessions', groups, activeId: undefined, controlled: true, statusLabels: { waiting: 'waits for you', working: 'at work' },
    statusTones: { waiting: 'error', working: 'info' }, statusSigns: { working: 'play' }, locale: 'en', emptyLabel: 'Nothing here', legend: '',
    labels: { unread: 'New', progress: 'last progress', pending: (count) => `${count} requests`, omitted: (count) => `${count} more` }, ...more,
  });
  const only = (...sessions: ChatSession[]) => draw([{ id: 'all', label: '', sessions }]);
  return { doc, list, draw, only, selected };
}

test('a row says its name, then its sign, what no sign says, its tool, its figures, its last line and what is new', (t) => {
  const { doc, list, only } = mounted(t);
  only(session('a', {
    status: 'waiting', note: 'out of tokens', agent: 'Claude', model: 'Opus 5.6', served: 'served by GPT-5.4', detail: 'Atelier',
    facts: ['context left: 62%', 'quota left: 57%'],
    preview: 'Which version?', pendingCount: 2, relativeTime: '14:20', unread: true,
  }));
  const row = button(list, 'Session a');
  const said = row.getAttribute('aria-describedby')!.split(' ').map((id) => doc.getElementById(id)!).map((node) => node.getAttribute('aria-label') ?? node.textContent);
  assert.deepEqual(said, ['waits for you', 'out of tokens', 'Claude', 'Opus 5.6', 'served by GPT-5.4', 'Atelier', 'context left: 62%', 'quota left: 57%', 'Which version?',
    'last progress 14:20', '2 requests', 'New']);
  assert.doesNotMatch(row.textContent!, /waits for you/, 'a sign has no word next to it');
  assert.equal(row.querySelector('.st-visually-hidden')!.textContent, 'last progress ', 'nor has the hour');
  only(session('a'));
  assert.equal(row.textContent, 'Session a');
  assert.deepEqual([row.hasAttribute('aria-describedby'), row.hasAttribute('title')], [false, false], 'nothing is named that is not there');
});

test('a sign has a name and a shape: a dot in its colour, or a drawing', (t) => {
  const { list, only } = mounted(t);
  only(session('a', { status: 'waiting' }), session('b', { status: 'working' }), session('c', { status: 'rebooting' }));
  const [waiting, working, other] = ['a', 'b', 'c'].map((id) => button(list, 'Session ' + id));
  const sign = (row: Element) => row.querySelector('[role="img"]')!;
  assert.deepEqual([waiting, working, other].map((row) => sign(row).getAttribute('aria-label')), ['waits for you', 'at work', 'rebooting']);
  assert.deepEqual([waiting, working, other].map((row) => row.title), ['waits for you', 'at work', 'rebooting'], 'a mouse has its name too');
  assert.ok(sign(waiting).querySelector('.st-statusDot__dot--error'));
  assert.equal(sign(working).querySelector('svg')!.getAttribute('aria-hidden'), 'true');
  same(sign(working).querySelector('.st-statusDot__dot'), null);
  assert.ok(sign(other).querySelector('.st-statusDot__dot--neutral'), 'a word that the page does not know has no colour');
});

test('a text of a session is never markup', (t) => {
  const { list, draw } = mounted(t);
  const markup = '<img src=x onerror=alert(1)>';
  const texts = { title: markup, note: markup, agent: markup, model: markup, served: markup, detail: markup, preview: markup, relativeTime: markup };
  draw([{ id: 'all', label: '', sessions: [session('a', { status: markup, facts: [markup], ...texts })] }], { legend: markup });
  same(list.querySelector('img'), null);
  assert.equal(list.textContent!.split(markup).length - 1, 10);
});

test('what holds for the figures of all sessions is said once, under them, and only while a row has some', (t) => {
  const { list, draw } = mounted(t);
  const groups = [{ id: 'others', label: '', sessions: [session('a')], omittedCount: 3 }];
  draw(groups, { legend: 'Read every 30 seconds.' });
  assert.match(list.textContent!, /^Session a3 moreRead every 30 seconds\.$/);
  draw(groups);
  assert.equal(list.textContent, 'Session a3 more');
  same(list.querySelector('.st-chatSessionList__legend'), null);
});

test('a heading names a group only when the page gives it a name', (t) => {
  const { list, draw } = mounted(t);
  draw([{ id: 'first', label: 'Yours', sessions: [session('a')] }, { id: 'others', label: 'Others', sessions: [session('b')], omittedCount: 3 }]);
  assert.deepEqual([...list.querySelectorAll('h3')].map((node) => node.textContent), ['Yours', 'Others']);
  assert.equal(list.querySelector('ul')!.getAttribute('aria-labelledby'), list.querySelector('h3')!.id);
  assert.match(list.textContent!, /3 more$/);
  draw([{ id: 'others', label: '', sessions: [session('b')] }]);
  same(list.querySelector('h3'), null);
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
  same(row.firstElementChild, words, 'nothing is drawn again for nothing');
  only(session('a', { preview: 'Done' }), session('b', { disabled: true }));
  same(button(list, 'Session a'), row, 'a tap that has begun reaches its row');
  row.click();
  button(list, 'Session b').click();
  assert.deepEqual(selected, ['a']);
  draw([{ id: 'all', label: '', sessions: [session('a'), session('b')] }], { activeId: 'b' });
  sameAll([...list.querySelectorAll('[aria-current]')], [button(list, 'Session b')]);
});

test('the focus follows its row to another group, and stays in the list when the row goes away', (t) => {
  const { doc, list, draw, only } = mounted(t);
  only(session('a'), session('b'));
  button(list, 'Session b').focus();
  draw([{ id: 'first', label: 'Yours', sessions: [session('b')] }, { id: 'others', label: 'Others', sessions: [session('a')] }]);
  same(doc.activeElement, button(list, 'Session b'));
  only(session('a'), session('c'));
  same(doc.activeElement, button(list, 'Session a'));
  assert.equal(list.focusSession('c'), true);
  same(doc.activeElement, button(list, 'Session c'));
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
