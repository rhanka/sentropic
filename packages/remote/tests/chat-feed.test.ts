import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { CLOSED_MS, QUIET_MS, conversationFeed } from '../src/ui/chat/feed.ts';
import type { ChatEvent } from '../src/ui/chat/reader.ts';
import { capabilities, conversationSite, flow } from './fixtures/ui/site.ts';
import { pageOf, tape } from './fixtures/ui/tape.ts';

const place = (n: number) => String(n).padStart(16, '0');
/** One turn: a question and its answer. */
const turn = (id: string, words = 'Say ' + id): ChatEvent[] => {
  const one = tape(id);
  one.user('Ask ' + id);
  one.words(words);
  one.done();
  return one.events;
};
const turns = (...ids: string[]) => ids.flatMap((id) => turn(id));

async function opened(t: TestContext, ...ids: string[]) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const site = conversationSite();
  let changes = 0;
  const receipts: unknown[] = [];
  const feed = conversationFeed({ sid: 's', fetcher: site.fetch, changed: () => { changes++; }, receipt: (data) => { receipts.push(data); } });
  t.after(() => feed.dispose());
  const wait = async (ms: number) => { t.mock.timers.tick(ms); await flow(); };
  /** The answers on screen, « ? » where something is missing before one. */
  const shown = () => feed.messages.filter(({ role }) => role === 'user').map(({ key, gap }) => (gap ? '?' : '') + key.slice(5)).join(' ');
  feed.open('v1');
  await flow();
  if (ids.length) {
    await site.say(capabilities);
    await site.tell(turns(...ids));
    await wait(QUIET_MS);
  }
  return { site, feed, wait, shown, receipts, changes: () => changes };
}

test('the first reading shows at once and whole, before the source stops talking', async (t) => {
  const { site, feed, wait, shown } = await opened(t);
  assert.equal(feed.state, 'connecting', 'the source has not said a word');
  await site.say(capabilities);
  await site.tell(turns('a', 'b'));
  assert.equal(shown(), '', 'not one message after the other');
  await wait(QUIET_MS);
  assert.deepEqual([feed.state, shown(), feed.older], ['live', 'a b', 'unknown'], 'nobody said whether something came before');
  await site.tell(turn('c'));
  assert.equal(shown(), 'a b c', 'then each event as it comes');
});

test('a source that never stops talking shows after 1 s', async (t) => {
  const { site, wait, shown } = await opened(t);
  await site.say(capabilities);
  for (let step = 0; step < 9; step++) {
    await wait(100);
    assert.equal(shown(), '');
    await site.tell(turn('t' + step));
  }
  await wait(100);
  assert.equal(shown().split(' ').length, 9);
});

test('a cut leaves the conversation on screen, and the page goes on from its place', async (t) => {
  const { site, feed, shown } = await opened(t, 'a', 'b');
  feed.open(undefined);
  assert.deepEqual([feed.state, shown(), feed.older], ['offline', 'a b', 'none']);
  site.next.bootstrap = { continued: true, events: pageOf(turn('c')).map((event, index) => ({ ...event, sequence: index + 1 })) };
  feed.open('v2');
  await flow();
  assert.deepEqual([feed.state, shown()], ['live', 'a b c']);
  const [, again] = site.asked('bootstrap');
  assert.deepEqual([again.headers.get('x-remote-view'), again.headers.get('last-event-id')], ['v2', 'c' + (turns('a', 'b').length + 1)]);
});

test('after a long absence the last turns take their place under the older ones, in one drawing', async (t) => {
  const { site, feed, wait, shown, changes } = await opened(t, 'a', 'b', 'c');
  feed.open('v2');
  await flow();
  await site.say(capabilities);
  const before = changes();
  await site.tell(turn('b', 'Say b again'));
  await wait(QUIET_MS);
  assert.equal(shown(), 'a b c', 'it has not come back to the last message');
  await site.tell(turns('c', 'd'));
  assert.deepEqual([shown(), changes()], ['a b c', before], 'nothing moves until it is whole');
  await wait(QUIET_MS);
  assert.deepEqual([shown(), changes()], ['a b c d', before + 1]);
  assert.match(JSON.stringify(feed.messages), /Say b again/);
});

test('turns that do not meet the former ones say that something is missing', async (t) => {
  const { site, feed, wait, shown } = await opened(t, 'a', 'b');
  feed.open('v2');
  await flow();
  await site.say(capabilities);
  await site.tell(turns('x', 'y'));
  await wait(QUIET_MS);
  assert.equal(shown(), 'a b');
  await wait(3000);
  assert.equal(shown(), 'a b ?x y');
});

test('an empty or silent reading erases nothing', async (t) => {
  const { site, feed, wait, shown } = await opened(t, 'a');
  feed.open('v2');
  await flow();
  await site.say(capabilities);
  await wait(5000);
  assert.deepEqual([feed.state, shown()], ['live', 'a']);
});

test('the same turns told again do not move the thread', async (t) => {
  const { site, feed, shown } = await opened(t, 'a', 'b');
  const [first] = feed.messages;
  site.next.bootstrap = { events: pageOf(turns('a', 'b')).map((event, index, all) => ({ ...event, sequence: index % (all.length / 2) + 1 })) };
  feed.open('v2');
  await flow();
  assert.equal(shown(), 'a b');
  assert.equal(feed.messages[0].version, first.version);
});

test('a conflict freezes the screen until the conversation is read again', async (t) => {
  const { site, feed, wait, shown } = await opened(t, 'a', 'b');
  await site.tell([{ ...turn('b')[1], sequence: 9 }]);
  assert.deepEqual([feed.state, shown()], ['offline', 'a b']);
  await wait(250);
  assert.equal(site.asked('bootstrap')[1].headers.get('last-event-id'), null, 'from the start');
  await site.say(capabilities);
  await site.tell(turns('b', 'c'));
  await wait(QUIET_MS);
  assert.deepEqual([feed.state, shown()], ['live', 'a b c']);
});

test('a view that the site closes erases the conversation, unless another one follows', async (t) => {
  const { site, feed, wait, shown } = await opened(t, 'a');
  site.next.bootstrap = 403;
  feed.open('v2');
  await flow();
  await wait(CLOSED_MS - 1);
  assert.deepEqual([feed.state, shown()], ['offline', 'a']);
  site.next.bootstrap = {};
  feed.open('v3');
  await flow();
  await wait(CLOSED_MS);
  assert.equal(shown(), 'a');
  site.next.bootstrap = 403;
  feed.open('v4');
  await flow();
  await wait(CLOSED_MS);
  assert.deepEqual([feed.state, shown()], ['closed', '']);
});

test('each receipt is told once, and nothing comes after the end', async (t) => {
  const { site, feed, receipts, shown } = await opened(t, 'a');
  receipts.length = 0;
  await site.say({ state: 'delivery', inputId: 'k', disposition: 'applied' });
  assert.deepEqual(receipts, [{ state: 'delivery', inputId: 'k', disposition: 'applied' }]);
  feed.close();
  assert.deepEqual([feed.state, shown()], ['closed', '']);
  await site.tell(turn('b'));
  assert.equal(shown(), '');
});

test('a request that the person made in a closed session is not shown in the next one', async (t) => {
  const { site, feed, wait } = await opened(t, 'b');
  const silence = () => { site.next.pages = [new Promise<number>(() => {})]; };
  silence();
  void feed.askOlder();
  assert.equal(feed.older, 'loading');
  feed.close();
  feed.open('v2');
  await flow();
  await site.say(capabilities);
  await site.tell(turn('c'));
  await wait(QUIET_MS);
  silence();
  void feed.askOlder(false);
  assert.deepEqual([site.asked('history').length, feed.older], [2, 'unknown'], 'this one is asked for by the top of the thread alone');
});

test('older turns come on demand, one request at a time, until the start', async (t) => {
  const { site, feed, shown } = await opened(t, 'd');
  site.next.pages = [{ events: pageOf(turns('b', 'c')), before: place(1), partial: false }, { events: [], before: place(2), partial: false },
    { events: pageOf(turn('a')), before: null, partial: false }];
  const asking = feed.askOlder();
  assert.equal(feed.older, 'loading');
  void feed.askOlder();
  await asking;
  assert.deepEqual([shown(), feed.older, site.asked('history').length], ['b c d', 'offered', 1]);
  await feed.askOlder();
  assert.deepEqual([shown(), feed.older], ['a b c d', 'none'], 'an empty page is not the start');
  assert.deepEqual(site.asked('history').map(({ query }) => query), ['', '?before=' + place(1), '?before=' + place(2)]);
  await site.tell(turn('e'));
  assert.equal(shown(), 'a b c d e', 'the live turns never wait for them');
});

test('older turns that do not come can be asked for again, or say that they cannot be read', async (t) => {
  const { site, feed, shown } = await opened(t, 'c');
  site.next.pages = [504, { events: pageOf(turn('b')), before: place(1), partial: false }, 404];
  await feed.askOlder();
  assert.deepEqual([shown(), feed.older], ['c', 'failed']);
  await feed.askOlder();
  assert.deepEqual([shown(), feed.older], ['b c', 'offered']);
  await feed.askOlder();
  assert.deepEqual([shown(), feed.older], ['b c', 'refused']);
  await feed.askOlder();
  assert.equal(site.asked('history').length, 3);
});

test('older turns that did not come before a cut are still said after it, and can be asked for again', async (t) => {
  const { site, feed, wait, shown } = await opened(t, 'b');
  const cut = async (view: string) => {
    feed.open(undefined);
    feed.open(view);
    await flow();
    await site.say(capabilities);
    await site.tell(turns('b', 'c'));
    await wait(QUIET_MS);
  };
  site.next.pages = [504, new Promise(() => {}), { events: pageOf(turn('a')), before: null, partial: false }];
  await feed.askOlder(false);
  await cut('v2');
  assert.deepEqual([shown(), feed.older], ['b c', 'failed'], 'the site had refused');
  void feed.askOlder();
  await cut('v3');
  assert.deepEqual([shown(), feed.older], ['b c', 'failed'], 'the site had not answered yet');
  await feed.askOlder();
  assert.deepEqual([shown(), feed.older], ['a b c', 'none']);
});

test('without a gesture nothing is said before the answer, and what does not come is said', async (t) => {
  const { site, feed, shown } = await opened(t, 'c');
  site.next.pages = [504, { events: pageOf(turn('b')), before: place(1), partial: false }, { events: [], before: null, partial: false }];
  const quiet = feed.askOlder(false);
  assert.equal(feed.older, 'unknown', 'nothing came before, perhaps');
  await quiet;
  assert.deepEqual([shown(), feed.older], ['c', 'failed']);
  const again = feed.askOlder(false);
  assert.equal(feed.older, 'loading', 'the way to ask again was there');
  await again;
  assert.deepEqual([shown(), feed.older], ['b c', 'offered'], 'now something did');
  await feed.askOlder(false);
  assert.deepEqual([shown(), feed.older], ['b c', 'none']);
});

test('a gesture shows the request that the page made by itself, and makes no other', async (t) => {
  const { site, feed } = await opened(t, 'c');
  const quiet = feed.askOlder(false);
  void feed.askOlder();
  assert.equal(feed.older, 'loading');
  await quiet;
  assert.deepEqual([feed.older, site.asked('history').length], ['none', 1]);
});

test('a site that cannot give older turns is asked once, also through a cut', async (t) => {
  const { site, feed, wait, shown } = await opened(t, 'c');
  site.next.pages = [404];
  await feed.askOlder(false);
  assert.equal(feed.older, 'refused');
  feed.open('v2');
  await flow();
  await site.say(capabilities);
  await site.tell(turns('c', 'd'));
  await wait(QUIET_MS);
  assert.deepEqual([shown(), feed.older], ['c d', 'refused']);
  await feed.askOlder();
  assert.equal(site.asked('history').length, 1);
});

test('only a conversation that began under the eyes of the person has nothing before it', async (t) => {
  type Case = [what: string, before: 'unsupported' | 'silent' | 'told', written: number | undefined, ids: string[], older: string];
  const cases: Case[] = [
    ['the first question', 'unsupported', 1, ['a'], 'none'],
    ['the first question, after the site said nothing at all', 'silent', 1, ['a'], 'none'],
    ['two turns that came together, since the first question', 'unsupported', 1, ['a', 'b'], 'none'],
    ['a long conversation shared late: its last turn', 'unsupported', turn('a').length, ['a'], 'refused'],
    ['a conversation shared late', 'unsupported', turns('a', 'b').length, ['a', 'b'], 'refused'],
    ['a session opened just after a question', 'told', 1, ['a'], 'refused'],
    ['a workstation that does not say what was written before', 'unsupported', undefined, ['a'], 'refused'],
  ];
  for (const [what, before, written, ids, older] of cases) {
    const { site, feed, wait, shown } = await opened(t);
    if (before === 'unsupported') await site.signal('ping', { data: { reason: 'unsupported' } });
    if (before === 'silent') feed.silence();
    await site.say({ ...capabilities, ...(written === undefined ? {} : { liveBoundary: 1 + written }) });
    await site.tell(turns(...ids));
    await wait(QUIET_MS);
    site.next.pages = [404];
    const [before404, known] = [feed.older, older === 'none'];
    await feed.askOlder(false);
    assert.deepEqual([shown(), before404, feed.older], [ids.join(' '), known ? 'none' : 'unknown', older], what);
    assert.equal(site.asked('history').length, known ? 0 : 1, what);
    feed.dispose();
    t.mock.timers.reset();
  }
});

test('after another view the older turns stay, and the next gesture brings what is above them', async (t) => {
  const { site, feed, wait, shown } = await opened(t, 'd');
  site.next.pages = [{ events: pageOf(turns('b', 'c')), before: place(1), partial: false }];
  await feed.askOlder();
  feed.open('v2');
  await flow();
  await site.say(capabilities);
  await site.tell(turns('d', 'e'));
  await wait(QUIET_MS);
  assert.deepEqual([shown(), feed.older], ['b c d e', 'unknown']);
  site.next.pages = [{ events: pageOf(turn('c')), before: place(7), partial: false }, 400, { events: pageOf(turn('c')), before: place(8), partial: false },
    { events: pageOf(turns('a', 'b')), before: place(9), partial: false }];
  await feed.askOlder();
  assert.equal(shown(), 'a b c d e', 'one gesture, whatever the page already shows, and one new start');
  assert.deepEqual(site.asked('history').slice(1).map(({ query }) => query), ['', '?before=' + place(7), '', '?before=' + place(8)]);
});
