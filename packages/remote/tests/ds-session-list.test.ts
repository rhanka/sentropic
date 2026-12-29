import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { sessionPane } from '../src/ui/catalogue/pane.ts';
import { paintSession } from '../src/ui/ds/chat-session-list.ts';
import type { ChatSession, SessionListProperties } from '../src/ui/ds/contract.ts';
import { defineElements } from '../src/ui/ds/elements.ts';
import { browserFixture, button, openConversation } from './fixtures/ui/browser.ts';
import { same, sameAll } from './fixtures/ui/same.ts';

const session = (id: string, more: Partial<ChatSession> = {}): ChatSession => ({ id, title: 'Session ' + id, ...more });

function mounted(t: TestContext) {
  const { root, window } = browserFixture();
  t.after(() => window.happyDOM.close());
  const doc = root.ownerDocument;
  defineElements(doc.defaultView!);
  const selected: string[] = [];
  const pane = sessionPane(root, key => selected.push(key), paintSession);
  t.after(() => pane.dispose());
  const list = root.querySelector<HTMLElement>('[data-zone=tree]')!;
  const draw = (groups: SessionListProperties['groups'], more: Partial<SessionListProperties> = {}) => pane.assign({
    label: 'Sessions', groups, activeId: undefined, controlled: true, statusLabels: { waiting: 'waits for you', working: 'at work' },
    statusTones: { waiting: 'error', working: 'info' }, statusSigns: { working: 'play' }, locale: 'en', emptyLabel: 'Nothing here', legend: '',
    labels: { unread: 'New', progress: 'last progress', pending: (count) => `${count} requests`, omitted: (count) => `${count} more` }, ...more,
  });
  const only = (...sessions: ChatSession[]) => draw([{ id: 'all', label: '', sessions }]);
  return { doc, list, draw, only, selected, pane };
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
  assert.equal(row.getAttribute('aria-label')!.split(' · ').at(-1), 'waits for you');
  assert.deepEqual(said, ['out of tokens', 'Opus 5.6', 'served by GPT-5.4', 'Atelier', 'context left: 62%', 'quota left: 57%', 'Which version?',
    'last progress 14:20', '2 requests', 'New']);
  assert.equal(row.dataset.tool, '0');
  assert.doesNotMatch(row.textContent!, /waits for you|Claude/, 'a sign has no word next to it');
  assert.equal(row.querySelector('.st-visually-hidden')!.textContent, 'last progress ', 'nor has the hour');
  only(session('a'));
  assert.equal(row.querySelector('.st-chatSessionList__title')!.textContent, 'Session a');
  assert.equal(row.querySelectorAll('[data-session-detail]:not(:empty)').length, 0);
  assert.deepEqual([row.hasAttribute('aria-describedby'), row.hasAttribute('title')], [false, false], 'nothing is named that is not there');
});

test('a sign has a name and a shape: a dot in its colour, or a drawing', (t) => {
  const { list, only } = mounted(t);
  only(session('a', { status: 'waiting' }), session('b', { status: 'working' }), session('c', { status: 'rebooting' }));
  const [waiting, working, other] = ['a', 'b', 'c'].map((id) => button(list, 'Session ' + id));
  const sign = (row: Element) => row.querySelector('.st-chatSessionList__sign[role="img"]')!;
  assert.deepEqual([waiting, working, other].map((row) => sign(row).getAttribute('aria-label')), ['waits for you', 'at work', 'rebooting']);
  assert.deepEqual([waiting, working, other].map((row) => row.closest<HTMLElement>('[title]')!.title), ['waits for you', 'at work', 'rebooting'], 'a mouse has its name too');
  assert.equal(sign(waiting).getAttribute('data-glyph'), '●');
  assert.equal(sign(working).getAttribute('data-glyph'), '▶');
  assert.equal(sign(waiting).childElementCount, 0, 'one mark without a second ring');
  assert.ok(sign(other).classList.contains('st-chatSessionList__sign--neutral'), 'an unknown word stays neutral');
});

test('a text of a session is never markup', (t) => {
  const { list, draw } = mounted(t);
  const markup = '<img src=x onerror=alert(1)>';
  const texts = { title: markup, note: markup, agent: markup, model: markup, served: markup, detail: markup, preview: markup, relativeTime: markup };
  draw([{ id: 'all', label: '', sessions: [session('a', { status: markup, facts: [markup], ...texts })] }], { legend: markup });
  same(list.querySelector('img'), null);
  assert.equal(list.textContent!.split(markup).length - 1, 9);
  assert.equal(list.querySelectorAll('[data-tool]').length, 0, 'unknown tools cannot supply an image');
});

test('what holds for the figures of all sessions is said once, under them, and only while a row has some', (t) => {
  const { list, draw } = mounted(t);
  const groups = [{ id: 'others', label: '', sessions: [session('a')], omittedCount: 3 }];
  draw(groups, { legend: 'Read every 30 seconds.' });
  assert.match(list.textContent!.trim(), /Session a\s*3 more\s*Read every 30 seconds\.$/);
  draw(groups);
  assert.match(list.textContent!.trim(), /Session a\s*3 more$/);
  same(list.querySelector('.st-chatSessionList__legend'), null);
});

test('groups only a published identity on one workstation, never a matching label', t => {
  const { list, only } = mounted(t);
  const one = { stationId: 'desk', workspaceName: 'Studio', workspaceId: 'verified' };
  only(session('a', one), session('b', one), session('c', { ...one, stationId: 'other' }),
    session('d', { workspaceName: 'Studio' }), session('e', { workspaceName: 'Studio' }));
  assert.equal(list.querySelectorAll('[data-session-id]').length, 5);
  assert.equal([...list.querySelectorAll('button')].filter(b => b.textContent?.trim() === 'Studio').length, 4);
  only();
  assert.match(list.textContent!.trim(), /Nothing here/);
});

test('a row stays the same button through updates and opening is a separate capability', (t) => {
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
  assert.throws(() => openConversation(list, 'Session b'));
  assert.deepEqual(selected, ['a']);
  draw([{ id: 'all', label: '', sessions: [session('a'), session('b')] }], { activeId: 'b' });
  sameAll([...list.querySelectorAll('[aria-current]')], [button(list, 'Session b')]);
});

test('the focus follows its row to another group, and stays in the list when the row goes away', (t) => {
  const { doc, list, draw, only, pane } = mounted(t);
  only(session('a'), session('b'));
  button(list, 'Session b').focus();
  draw([{ id: 'first', label: 'Yours', sessions: [session('b')] }, { id: 'others', label: 'Others', sessions: [session('a')] }]);
  same(doc.activeElement, button(list, 'Session b'));
  only(session('a'), session('c'));
  same(doc.activeElement, button(list, 'Session a'));
  assert.equal(pane.focusSession('c'), true);
  same(doc.activeElement, button(list, 'Session c'));
  only(session('c', { disabled: true }));
  assert.equal(pane.focusSession('c'), false);
});

test('restoring focus to the active session reveals it under a folded conductor', t => {
  const { list, draw, pane, doc } = mounted(t);
  draw([{ id: 'all', label: '', sessions: [
    session('a', { role: 'conductor' }), session('b', { role: 'reviewer', parentId: 'a' }),
  ] }], { activeId: 'b' });
  list.querySelector<HTMLButtonElement>('.st-agentRow__toggle')!.click();
  assert.throws(() => button(list, 'reviewer · Session b'));
  assert.ok(pane.focusSession('b'));
  same(doc.activeElement, button(list, 'reviewer · Session b'));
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
  assert.equal(win.customElements.get('st-chat-session-list'), undefined);
});
