import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { siteHeader } from '../src/ui/shell/header.ts';
import { browserFixture, button, speak } from './fixtures/ui/browser.ts';

function mount(t: TestContext, options: { email?: string; organisation?: string; signOut?: () => Promise<boolean> } = {}) {
  const { root, window } = browserFixture();
  t.after(() => window.happyDOM.close());
  const calls: string[] = [];
  window.document.documentElement.lang = 'en';
  const header = siteHeader(root.ownerDocument, {
    email: options.email ?? 'marie.curie@example.org', organisation: options.organisation,
    stop() { calls.push('stop'); },
    localize() { calls.push('localize'); },
    signOut: options.signOut ?? (async () => { calls.push('signOut'); return false; }),
  });
  root.append(header.root);
  const opener = (id: string) => header.root.querySelector<HTMLButtonElement>(`button[aria-controls="${id}"]`)!;
  const panel = (id: string) => header.root.querySelector<HTMLElement>('#' + id)!;
  const send = (node: EventTarget, type: string, key?: string) => node.dispatchEvent(
    Object.assign(new window.Event(type, { bubbles: true }), key ? { key } : {}) as unknown as Event);
  return { calls, header, opener, panel, root, send, window };
}

test('the bar is one row: the brand on the left, then language and the person on the right', (t) => {
  const { header: { root } } = mount(t);
  assert.equal(root.querySelectorAll('.st-appHeader__bar').length, 1);
  const [left, right] = root.querySelector('.st-appHeader__bar')!.children;
  const seen = (part: Element) => [...part.querySelectorAll('a, button')].filter((node) => !node.closest('[hidden], .site-phone-trigger'));
  assert.deepEqual(seen(left).map((node) => node.getAttribute('aria-label')), ['Sentropic Remote']);
  assert.deepEqual(seen(right).map((node) => node.getAttribute('aria-label')), ['Language: EN', 'Account']);
  assert.deepEqual(seen(right).map((node) => node.textContent), ['EN', 'MC']);
  assert.ok(seen(right).every((node) => node.classList.contains('remote-touch')));
});

test('a language is chosen in the bar, and given back to the browser', (t) => {
  const { calls, header, opener, panel, root, window } = mount(t);
  const pressed = () => [...panel('language-choices').querySelectorAll('button')].map((line) => line.getAttribute('aria-pressed'));
  const { documentElement } = window.document;
  Object.defineProperty(window.navigator, 'languages', { value: ['en-US'], configurable: true });
  assert.deepEqual(pressed(), ['false', 'false', 'true'], 'a detected language is not a choice');
  speak(root, 'fr');
  assert.deepEqual([documentElement.lang, window.localStorage.getItem('locale'), opener('language-choices').textContent], ['fr', 'fr', 'FR']);
  assert.deepEqual(pressed(), ['true', 'false', 'false']);
  assert.equal(panel('language-choices').hidden, true);
  speak(root, 'browser');
  assert.deepEqual([documentElement.lang, window.localStorage.getItem('locale'), opener('language-choices').textContent], ['en', null, 'EN']);
  assert.deepEqual(calls, ['localize', 'localize']);
  header.dispose();
});

test('an account without an email uses the design system’s default initial', (t) => {
  const { opener } = mount(t, { email: '' });
  assert.equal(opener('account-actions').textContent, 'U');
});

test('a menu closes with Escape or a touch elsewhere, and gives the focus back', (t) => {
  const { opener, panel, root, send } = mount(t, { organisation: 'Sent Tech' });
  const menu = opener('account-actions');
  menu.click();
  assert.equal(menu.getAttribute('aria-expanded'), 'true');
  assert.match(panel('account-actions').textContent!, /^marie\.curie@example\.orgSent Tech.*Sign out$/);
  button(root, 'Sign out').focus();
  send(button(root, 'Sign out'), 'keydown', 'Escape');
  assert.deepEqual([panel('account-actions').hidden, menu.getAttribute('aria-expanded')], [true, 'false']);
  assert.equal(root.ownerDocument.activeElement === menu, true);
  menu.click();
  send(panel('account-actions'), 'pointerdown');
  assert.equal(panel('account-actions').hidden, false, 'a touch inside keeps it');
  send(root, 'pointerdown');
  assert.equal(panel('account-actions').hidden, true);
});

test('a sign-out that fails says so in the menu, and can be tried again', async (t) => {
  const answers: ((failed: boolean) => void)[] = [];
  const { opener, panel, root } = mount(t, { signOut: () => new Promise((resolve) => { answers.push(resolve); }) });
  opener('account-actions').click();
  const failure = panel('account-actions').querySelector<HTMLElement>('[role=alert]')!;
  const leave = button(root, 'Sign out');
  leave.click();
  leave.click();
  assert.equal(answers.length, 1, 'one request at a time');
  assert.equal(leave.getAttribute('aria-busy'), 'true');
  answers[0](true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual([failure.hidden, failure.textContent, leave.getAttribute('aria-busy')], [false, 'Sign-out failed. Try again.', 'false']);
  leave.click();
  assert.deepEqual([answers.length, failure.hidden], [2, true]);
});

test('the stop is never disabled: while one is sent, it leads to its progress', (t) => {
  const { calls, header, opener, panel, root } = mount(t);
  assert.equal(panel('account-actions').hidden, true);
  const stop = button(root, 'Stop all');
  opener('account-actions').click();
  stop.click();
  header.busy(true);
  opener('account-actions').click();
  stop.click();
  assert.deepEqual([calls, stop.disabled, stop.getAttribute('aria-busy')], [['stop', 'stop'], false, 'true']);
  header.busy(false);
  assert.equal(stop.getAttribute('aria-busy'), 'false');
});
