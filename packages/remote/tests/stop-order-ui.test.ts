import assert from 'node:assert/strict';
import { test } from 'node:test';
import { messages } from '../src/ui/i18n/messages.ts';
import { button, openConversation, work } from './fixtures/ui/browser.ts';
import { settled, stopSite } from './fixtures/ui/stop-site.ts';

const writing = [messages['stop.writing'].en];
const done = [messages['stop.done'].en, messages['recover.reactivate.explain'].en, messages['recover.reactivate.short'].en];
const doubt = messages['stop.noAnswer'].en;
const opens = /^(term\.open|resume)$/;
/** After a cut: the link of the page is asked for again before the stop is. */
const BETWEEN_MS = 10_500;

test('should send the same stop to the next server before anything opens, when the first one dies just after Stop all', async (t) => {
  for (const again of ['the same page', 'the page loaded again', 'a browser that keeps nothing', 'a server that had begun to write it'] as const) {
    const site = stopSite(t);
    const { root, window, log } = site;
    if (again === 'a browser that keeps nothing') window.localStorage.setItem = () => { throw new Error('refused'); };
    await site.load();
    openConversation(root, work.name!).click();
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
  assert.equal(root.querySelector<HTMLElement>('[role="group"][aria-label="Disconnect Remote"]')!.hidden, true, 'nothing is asked twice');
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
    site.window.happyDOM.setInnerWidth(1280);
    await site.load();
    openConversation(root, work.name!).click();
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
    const session = openConversation(root, work.name!);
    assert.equal(session.closest('[hidden], [inert]'), null, 'the session is available in the list');
    session.click();
    assert.equal(log.at(-1), 'term.open', 'the person opens it again');
    assert.deepEqual(log.filter((said) => opens.test(said)), ['term.open', 'term.open']);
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
