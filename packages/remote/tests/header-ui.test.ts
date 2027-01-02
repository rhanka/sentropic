import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { flushSync } from '#remote-shell';
import { siteHeader } from '../src/ui/shell/header.ts';
import { browserFixture, button, speak } from './fixtures/ui/browser.ts';

function mount(t: TestContext, options: { email?: string; organisation?: string; signOut?: () => Promise<boolean> } = {}) {
  const { root, window } = browserFixture();
  t.after(() => window.happyDOM.close());
  const calls: string[] = [];
  let restore: (reopen: boolean) => void;
  window.document.documentElement.lang = 'en';
  const header = siteHeader(root, {
    email: options.email ?? 'marie.curie@example.org', organisation: options.organisation,
    stop(back) { restore = back; calls.push('stop'); },
    localize() { calls.push('localize'); },
    signOut: options.signOut ?? (async () => { calls.push('signOut'); return false; }),
  });
  t.after(() => { header.dispose(); header.shell.dispose(); });
  const bar = header.shell.chrome;
  const opener = (id: string) => bar.querySelector<HTMLButtonElement>(`button[aria-controls="${id}"]`)!;
  const panel = (id: string) => bar.querySelector<HTMLElement>('#' + id)!;
  const send = (node: EventTarget, type: string, key?: string) => node.dispatchEvent(
    Object.assign(new window.Event(type, { bubbles: true }), key ? { key } : {}) as unknown as Event);
  return { restore: (reopen: boolean) => restore(reopen), calls, bar, header, opener, panel, root, send, window };
}

test('the bar is one row: the brand on the left, then language and the person on the right', (t) => {
  const { root } = mount(t);
  assert.equal(root.querySelectorAll('.st-appHeader__bar').length, 1);
  const brand = root.querySelector('.st-appHeader__logo a')!;
  assert.equal(brand.getAttribute('aria-label'), 'Sentropic Remote');
  const controls = [...root.querySelectorAll('.st-appHeader__actions button.site-control')];
  assert.deepEqual(controls.map(node => node.getAttribute('aria-label')), ['Light', 'Change language', 'Account']);
  assert.deepEqual(controls.map(node => node.textContent?.trim()), ['', 'EN', 'MC']);
  assert.equal(root.querySelector('[data-header-pin], [aria-keyshortcuts], [role=tooltip]'), null);
});

test('a language is chosen in the bar, and given back to the browser', (t) => {
  const { calls, header, opener, panel, root, window } = mount(t);
  const pressed = () => [...panel('language-choices').querySelectorAll('button')].map((line) => line.getAttribute('aria-pressed'));
  const { documentElement } = window.document;
  Object.defineProperty(window.navigator, 'languages', { value: ['en-US'], configurable: true });
  assert.deepEqual(pressed(), ['true', 'false', 'false'], 'a detected language is not a choice');
  window.localStorage.setItem('locale', 'en');
  speak(root, 'fr');
  assert.deepEqual([documentElement.lang, window.localStorage.getItem('sentropic.remote.locale'), opener('language-choices').textContent?.trim()], ['fr', 'fr', 'FR']);
  assert.deepEqual(pressed(), ['false', 'true', 'false']);
  assert.equal(panel('language-choices').hidden, true);
  speak(root, 'browser');
  assert.deepEqual([documentElement.lang, window.localStorage.getItem('sentropic.remote.locale'), opener('language-choices').textContent?.trim()], ['en', null, 'EN']);
  assert.equal(window.localStorage.getItem('locale'), 'en', 'Pages keeps its own choice');
  assert.deepEqual(calls, ['localize', 'localize']);
  header.dispose();
});

test('an account without an email uses the design system’s default initial', (t) => {
  const { opener } = mount(t, { email: '' });
  assert.equal(opener('account-actions').textContent?.trim(), 'U');
});

test('a menu closes with Escape or a touch elsewhere, and gives the focus back', (t) => {
  const { opener, panel, root, send } = mount(t, { organisation: 'Sent Tech' });
  const menu = opener('account-actions');
  menu.click(); flushSync();
  assert.equal(menu.getAttribute('aria-expanded'), 'true');
  assert.match(panel('account-actions').textContent!, /^marie\.curie@example\.org\s*Sent Tech.*Sign out$/);
  button(root, 'Sign out').focus();
  send(button(root, 'Sign out'), 'keydown', 'Escape'); flushSync();
  assert.deepEqual([panel('account-actions').hidden, menu.getAttribute('aria-expanded')], [true, 'false']);
  assert.equal(root.ownerDocument.activeElement === menu, true);
  menu.click(); flushSync();
  send(panel('account-actions'), 'pointerdown');
  assert.equal(panel('account-actions').hidden, false, 'a touch inside keeps it');
  send(root, 'pointerdown'); flushSync();
  assert.equal(panel('account-actions').hidden, true);
});

test('a sign-out that fails says so in the menu, and can be tried again', async (t) => {
  const answers: ((failed: boolean) => void)[] = [];
  const { opener, root } = mount(t, { signOut: () => new Promise((resolve) => { answers.push(resolve); }) });
  opener('account-actions').click();
  const failure = () => root.querySelector<HTMLElement>('[role=alert]');
  const leave = button(root, 'Sign out');
  leave.click(); flushSync();
  leave.click();
  assert.equal(answers.length, 1, 'one request at a time');
  assert.equal(leave.getAttribute('aria-busy'), 'true');
  answers[0](true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual([!failure(), failure()?.textContent, leave.getAttribute('aria-busy')], [false, 'Sign-out failed. Try again.', 'false']);
  leave.click(); flushSync();
  assert.deepEqual([answers.length, !failure()], [2, true]);
});

test('cancelling an order can restore the menu or the account trigger', async (t) => {
  const { header, opener, panel, root, restore } = mount(t);
  const trigger = opener('account-actions');
  trigger.click();
  button(root, 'Disconnect Remote').click();
  flushSync();
  assert.equal(panel('account-actions').hidden, true);
  restore(true);
  flushSync();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(panel('account-actions').contains(root.ownerDocument.activeElement), true);
  assert.equal(header.closeTopMenu(), true);
  assert.equal(header.closeTopMenu(), false);
  restore(false);
  assert.equal(root.ownerDocument.activeElement, trigger);
  trigger.click();
  header.closeMenus();
  flushSync();
  assert.equal(panel('account-actions').hidden, true);
});

test('the stop is never disabled: while one is sent, it leads to its progress', (t) => {
  const { calls, header, opener, panel, root } = mount(t);
  assert.equal(panel('account-actions').hidden, true);
  const stop = button(root, 'Disconnect Remote');
  assert.equal(stop.textContent?.trim(), 'Disconnect');
  assert.equal(stop.previousElementSibling?.textContent, 'Cuts remote access here. To reopen it, you will need your passkey.');
  opener('account-actions').click();
  stop.click();
  header.busy(true);
  opener('account-actions').click();
  stop.click();
  assert.deepEqual([calls, stop.disabled, stop.getAttribute('aria-busy')], [['stop', 'stop'], false, 'true']);
  header.busy(false);
  assert.equal(stop.getAttribute('aria-busy'), 'false');
});

test('signOutFailed surfaces and clears the sign-out error in the account menu', (t) => {
  const { header, opener, root } = mount(t);
  opener('account-actions').click(); flushSync();
  assert.equal(root.querySelector('[role=alert]'), null);
  header.signOutFailed(true);
  assert.equal(root.querySelector('[role=alert]')?.textContent, 'Sign-out failed. Try again.');
  header.signOutFailed(false);
  assert.equal(root.querySelector('[role=alert]'), null);
});
