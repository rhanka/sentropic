import assert from 'node:assert/strict';
import { test } from 'node:test';
import { messages } from '../src/ui/i18n/messages.ts';
import { button, speak, work } from './fixtures/ui/browser.ts';
import { settled, stopSite } from './fixtures/ui/stop-site.ts';

const writing = [messages['stop.writing'].en];
const done = [messages['stop.done'].en, messages['recover.reactivate'].en];
const doubt = messages['stop.noAnswer'].en;
const opens = /^(term\.open|resume)$/;
/** After a cut: the link of the page is asked for again before the stop is. */
const BETWEEN_MS = 10_500;

// Storage treats assignment to a named property as a stored item. Replace the window binding instead.
function refuseWrites(win: ReturnType<typeof stopSite>['window'], name: 'localStorage' | 'sessionStorage') {
  const storage = win[name];
  Object.defineProperty(win, name, { configurable: true, value: {
    get length() { return storage.length; },
    getItem: storage.getItem.bind(storage), removeItem: storage.removeItem.bind(storage),
    setItem() { throw new Error('refused'); },
  } });
  return () => Object.defineProperty(win, name, { configurable: true, value: storage });
}

test('should send the same stop to the next server before anything opens, when the first one dies just after Stop all', async (t) => {
  for (const again of ['the same page', 'the page loaded again', 'a browser with only tab storage', 'a server that had begun to write it'] as const) {
    const site = stopSite(t);
    const { root, window, log } = site;
    if (again === 'a browser with only tab storage') refuseWrites(window, 'localStorage');
    await site.load();
    button(root, work.name!).click();
    await settled();
    assert.deepEqual(log, ['term.open'], 'a terminal is open');

    site.fate = again === 'a server that had begun to write it' ? 'waits' : 'dies before it writes';
    await site.stop();
    site.die();
    const [, order] = log;
    assert.match(order, /^[\w-]{16,64}$/);
    assert.equal(site.receipts.size, 0, 'nothing is left of it on the site');
    assert.deepEqual(site.card, writing);
    // As long as no server answers, nothing says that it is done.
    await site.advance(BETWEEN_MS);
    assert.deepEqual([site.card, log.length], [writing, 2]);
    assert.ok(root.textContent!.includes(doubt));

    // The next server has never heard of it: it serves, and gives its list. The page asks it at once, whatever is left of its wait.
    site.serve();
    site.fate = 'written';
    if (again === 'the page loaded again') await site.load(); else await site.advance(500);
    assert.deepEqual(log.slice(2), [order], `${again}: the first thing that reaches the next server`);
    await site.advance(4_000);
    assert.deepEqual(log.filter((said) => opens.test(said)), ['term.open'], `${again}: nothing opened there`);
    assert.deepEqual([...site.receipts.keys()], [order]);
    assert.deepEqual(site.card, done);
    assert.equal(root.textContent!.includes(doubt), false);
    assert.equal(window.localStorage.length, 0, 'the page forgets it');

    // It is settled: nothing of it is sent again after the lift, and no terminal opens by itself.
    const before = log.length;
    site.lift();
    await site.advance(30_000);
    assert.deepEqual([site.card, log.slice(before)], [[], []]);
  }
});

test('should never say anything of a stop but where it is, from the tap to its record', async (t) => {
  const site = stopSite(t);
  await site.load();
  const seen: string[] = [];
  const look = () => {
    const said = site.card.join(' ');
    if (said !== seen.at(-1)) seen.push(said);
  };
  const watch = new site.window.MutationObserver(look);
  watch.observe(site.window.document.body, { childList: true, subtree: true, characterData: true, attributes: true });
  site.fate = 'waits';
  await site.stop();
  await site.advance(6_000);
  assert.deepEqual(site.card, writing, 'the site applies it, and has not written it');
  // Another server serves again, as if nothing had been asked.
  site.die();
  await site.advance(BETWEEN_MS);
  site.serve();
  site.fate = 'written';
  await site.advance(6_000);
  watch.disconnect();
  assert.deepEqual(seen, [writing.join(), done[0], done.join(' ')]);
});

test('should ask again after the time that the site asks for, and at once on a tap or on a new network', async (t) => {
  const site = stopSite(t);
  const { root, window, log } = site;
  await site.load();
  site.fate = 'waits';
  await site.stop();
  await site.advance(1_999);
  assert.equal(log.length, 1);
  await site.advance(1);
  assert.equal(log.length, 2);
  button(root, 'Stop all').click();
  await settled();
  assert.equal(log.length, 3);
  assert.equal(root.querySelector<HTMLElement>('[role="group"][aria-label="Confirm stop all"]')!.hidden, true, 'nothing is asked twice');
  // The network goes and comes back.
  site.die();
  await site.advance(1_000);
  site.serve();
  site.fate = 'written';
  window.dispatchEvent(new window.Event('online'));
  await settled();
  assert.equal(new Set(log).size, 1, 'one number for one gesture');
  assert.deepEqual([log.length, site.receipts.size], [4, 1]);
});

test('should keep a stop that was asked for without a network', async (t) => {
  const site = stopSite(t);
  await site.load();
  site.die();
  await site.stop();
  assert.deepEqual([site.card, site.log], [writing, []]);
  assert.equal(site.window.localStorage.length, 1);
  site.serve();
  await site.advance(4_000);
  assert.deepEqual([site.card, site.receipts.size, site.log.some((said) => opens.test(said))], [done, 1, false]);
});

test('should take the word of the next server for a stop that was written before its answer was lost', async (t) => {
  for (const lifted of [false, true]) {
    const site = stopSite(t);
    const { root, log } = site;
    await site.load();
    button(root, work.name!).click();
    await settled();
    site.fate = 'dies before it answers';
    await site.stop();
    assert.deepEqual(site.card, writing);
    site.serve();
    site.fate = 'written';
    // From another screen, before this page is back.
    if (lifted) site.lift();
    await site.advance(6_000);
    assert.equal(site.receipts.size, 1);
    assert.deepEqual(site.card, lifted ? [] : done);
    assert.equal(root.textContent!.includes(messages['stop.lifted'].en), lifted);
    const [, order, ...after] = log;
    assert.deepEqual([...new Set(after)], [order], 'it is not stopped again under another number, and nothing opens by itself');
    if (!lifted) continue;
    button(root, messages['terminal.reopen'].en).click();
    assert.equal(log.at(-1), 'term.open', 'the person opens it again');
  }
});

test('should say that the site refused a stop whose number it knows for something else, and not send it again', async (t) => {
  const site = stopSite(t);
  const { root, log, receipts } = site;
  await site.load();
  site.fate = 'dies before it writes';
  await site.stop();
  receipts.set(log[0], true);
  site.serve();
  await site.advance(30_000);
  assert.equal(log.length, 2);
  assert.deepEqual(site.card, []);
  assert.ok(root.textContent!.includes(messages['stop.refused'].en));
  site.fate = 'written';
  await site.stop();
  assert.notEqual(log.at(-1), log[0], 'a new gesture has a new number');
  assert.equal(root.textContent!.includes(messages['stop.refused'].en), false);
});

test('should keep a stop until its owner has signed in again', async (t) => {
  const site = stopSite(t);
  const redirects: string[] = [];
  site.window.location.replace = (url) => { redirects.push(String(url)); };
  await site.load();
  site.signedOut = true;
  await site.stop();
  assert.deepEqual([redirects, site.log.length, site.receipts.size], [['/auth/login'], 1, 0]);
  await site.advance(30_000);
  assert.equal(site.log.length, 1, 'nothing leaves without a session');
  site.signedOut = false;
  await site.load();
  await site.advance(2_000);
  assert.deepEqual([site.card, [...site.receipts.keys()]], [done, [site.log[0]]]);
});

const retry = [messages['stop.unconfirmed'].en, messages['session.retry'].en];

test('should bound unnumbered replies across reloads, leave Reopen available and retry only on request', async (t) => {
  const site = stopSite(t);
  site.legacy = true;
  await site.load();
  await site.stop();
  await site.load();
  await site.advance(30_000);
  assert.equal(site.log.length, 3);
  assert.deepEqual(site.card, [...retry, messages['recover.reactivate'].en]);
  assert.equal(button(site.root, messages['recover.reactivate'].en).disabled, false);
  assert.equal(site.root.textContent!.includes(doubt), false);
  assert.equal(site.window.localStorage.length, 0);
  site.legacy = false;
  button(site.root, retry[1]).click();
  await settled();
  await site.advance(3_000);
  assert.equal(site.log.length, 4);
  assert.deepEqual(site.card, done);
});

test('a lift on another device after an unnumbered stop stays lifted', async (t) => {
  const site = stopSite(t);
  site.legacy = true;
  await site.load();
  await site.stop();
  await site.advance(6_000);
  site.lift();
  site.window.dispatchEvent(new site.window.Event('online'));
  await site.advance(30_000);
  assert.deepEqual(site.card, []);
  assert.equal(site.log.length, 3);
});

test('should forget undated and future orders before the first socket can send them', async (t) => {
  for (const placedAt of [undefined, Date.now() + 600_000]) {
    const site = stopSite(t);
    site.window.localStorage.setItem('stop-order:["sentropic","owner-1"]', JSON.stringify({
      orderId: 'previous-order-id', placedAt, misses: 0, revokeKey: false,
    }));
    await site.load();
    await site.advance(30_000);
    assert.deepEqual(site.log, []);
    assert.equal(site.window.localStorage.length, 0);
    assert.deepEqual(site.card, retry);
  }
});

test('another tab settling a shared order clears the wait immediately', async (t) => {
  const site = stopSite(t);
  await site.load();
  site.fate = 'waits';
  await site.stop();
  const { window } = site;
  const key = window.localStorage.key(0)!;
  window.localStorage.removeItem(key);
  window.dispatchEvent(Object.assign(new window.Event('storage'), { key }));
  assert.equal(button(site.root, 'Stop all').getAttribute('aria-busy'), 'false');
  await site.advance(10_000);
  assert.equal(site.log.length, 1);
});

test('should recover the same order after reload when shared storage refuses writes', async (t) => {
  const site = stopSite(t);
  refuseWrites(site.window, 'localStorage');
  await site.load();
  site.fate = 'dies before it writes';
  await site.stop();
  assert.equal(site.window.sessionStorage.length, 1);
  site.serve();
  site.fate = 'written';
  await site.load();
  await site.advance(3_000);
  assert.deepEqual(site.log, [site.log[0], site.log[0]]);
  assert.equal(site.window.sessionStorage.length, 0);
  assert.deepEqual(site.card, done);
});

test('should warn before reload if both stores refuse writes and keep retrying in memory', async (t) => {
  const site = stopSite(t);
  refuseWrites(site.window, 'localStorage');
  refuseWrites(site.window, 'sessionStorage');
  await site.load();
  site.fate = 'waits';
  await site.stop();
  assert.deepEqual(site.card, [...writing, messages['stop.volatile'].en]);
  site.fate = 'written';
  await site.advance(4_000);
  assert.deepEqual(site.log, [site.log[0], site.log[0]]);
  assert.deepEqual(site.card, done);
});

test('a lift between legacy replies cancels the next automatic stop', async (t) => {
  const site = stopSite(t);
  site.legacy = true;
  await site.load();
  await site.stop();
  site.lift();
  await site.advance(10_000);
  assert.deepEqual([site.log.length, site.card], [1, []]);
});

test('a tab backup cannot replay a settled stop when shared storage recovers', async (t) => {
  const site = stopSite(t);
  const allowWrites = refuseWrites(site.window, 'localStorage');
  site.legacy = true;
  await site.load();
  await site.stop();
  allowWrites();
  await site.advance(2_000);
  site.legacy = false;
  await site.advance(2_000);
  assert.deepEqual(site.card, done);
  await site.load();
  assert.equal(site.log.length, 3);
});

const expiredCard = ['The stop was not confirmed. Sessions may still be reachable.', 'Stop', 'Reopen'];
test('should keep the warning across reloads until the owner chooses to reopen', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const site = stopSite(t);
  await site.load();
  site.fate = 'dies before it writes';
  await site.stop();
  t.mock.timers.tick(600_000);
  site.serve();
  await site.load();
  assert.deepEqual(site.card, expiredCard);
  await site.load();
  assert.deepEqual(site.card, expiredCard);
  speak(site.root, 'fr');
  assert.deepEqual(site.card, ['L’arrêt n’a pas été confirmé. Les sessions sont peut-être encore accessibles.', 'Arrêter', 'Rouvrir']);
  speak(site.root, 'en');
  button(site.root, 'Reopen').click();
  await settled();
  assert.deepEqual(site.card, []);
  assert.equal(site.window.localStorage.getItem('stop-order:["sentropic","owner-1"]'), null);
  button(site.root, work.name!).click();
  await settled();
  assert.deepEqual(site.log.slice(1), ['term.open']);
});
test('should block opening before and after expiry until a choice is made', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const site = stopSite(t);
  await site.load();
  button(site.root, work.name!).click();
  await settled();
  site.fate = 'dies before it writes';
  await site.stop();
  const id = site.log[1];
  t.mock.timers.tick(599_999);
  site.serve();
  await site.advance(2_000);
  assert.deepEqual(site.log, ['term.open', id, id]);
  t.mock.timers.tick(1);
  site.serve();
  await site.advance(10_000);
  assert.deepEqual(site.log, ['term.open', id, id]);
  assert.deepEqual(site.card, expiredCard);
  await site.load();
  button(site.root, work.name!).click();
  await settled();
  assert.deepEqual(site.log, ['term.open', id, id]);
});
test('should check elapsed wall time on wake and reuse the lost receipt on explicit retry', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const site = stopSite(t);
  await site.load();
  site.fate = 'dies before it answers';
  await site.stop();
  t.mock.timers.tick(610_000);
  site.serve();
  site.window.dispatchEvent(new site.window.Event('pageshow'));
  assert.deepEqual(site.card, expiredCard);
  await site.advance(5_000);
  assert.equal(site.log.length, 1);
  button(site.root, 'Stop').click();
  await settled();
  assert.deepEqual(site.log, [site.log[0], site.log[0]]);
  assert.equal(site.receipts.size, 1);
  assert.deepEqual(site.card, done);
});

test('should report corrupt shared data unless tab storage recovers the stop', async (t) => {
  const key = 'stop-order:["sentropic","owner-1"]';
  for (const backup of [true, false]) {
    const site = stopSite(t);
    site.window.localStorage.setItem(key, '{');
    if (backup) site.window.sessionStorage.setItem(key, JSON.stringify({
      orderId: 'previous-order-id', placedAt: Date.now(), misses: 0, revokeKey: false,
    }));
    await site.load();
    await site.advance(3_000);
    assert.equal(site.window.localStorage.length, 0);
    assert.deepEqual(site.card, backup ? done : retry);
  }
});

test('should honor a lift after an empty legacy success', async (t) => {
  const site = stopSite(t);
  site.legacy = 'empty';
  await site.load();
  await site.stop();
  site.lift();
  await site.advance(5_000);
  assert.equal(site.log.length, 1);
});
