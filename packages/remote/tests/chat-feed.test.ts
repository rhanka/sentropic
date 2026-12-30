import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { CLOSED_MS, LONGEST_MS, QUIET_MS, conversationFeed } from '../src/ui/chat/feed.ts';
import { reconcileEchoes, retireMissingEchoes } from '../src/ui/chat/delivery.ts';
import type { Delivery } from '../src/ui/chat/delivery.ts';
import { turnsOf } from '../src/ui/chat/model.ts';
import type { Message, Permission } from '../src/ui/chat/model.ts';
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

/** A turn that is too long for one reading: a call after each tenth day. */
const long = tape('long');
long.user('Check each day');
for (let day = 1; day <= 60; day++) {
  long.words(`On day ${day} the total was right.\n\n`);
  if (day % 10 === 0) long.tool('sum' + day, 'Read', { file_path: day + '.csv' }, 'ok');
}
/** Its events up to this day. */
const upTo = (day: number) => long.events.findIndex(({ data }, at) => data.delta === `${day + 1} ` && long.events[at - 1].data.delta === 'day ') - 2;
/** What a reading tells of it, from the first word of this day on. The workstation can give it another name: it has not read its question. */
const part = (from: number, to: number, streamId = 'long') => long.events.slice(upTo(from - 1), upTo(to)).map((event, index) => ({ ...event, streamId, sequence: index + 1 }));
const answerOf = (events: readonly ChatEvent[]) => readable(turnsOf(events).at(-1)!);
const readable = ({ blocks }: Message) => blocks.map((block) => block.type === 'text' ? block.text : block.type === 'tool-call' ? `${block.name} ${block.status}` : block.type);
const namesOf = ({ key, blocks }: Message) => [key, ...blocks.map((block) => block.key)];

async function opened(t: TestContext, ...ids: string[]) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const site = conversationSite();
  let changes = 0;
  const receipts: unknown[] = [];
  const said: string[] = [];
  const direct = new Map<string, string>();
  let sent = false;
  const feed = conversationFeed({ sid: 's', fetcher: site.fetch, changed: () => { changes++; }, receipt: (data) => { receipts.push(data); },
    said: (text) => { said.push(text); }, trackEarlyEcho: () => sent, directEcho: (id, key) => direct.set(id, key) });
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
  return { site, feed, wait, shown, receipts, said, direct, sent() { sent = true; }, changes: () => changes };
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

test('only a new question that comes live is told as such: no first reading, no older page and no turn told again', async (t) => {
  const { site, feed, wait, shown, said } = await opened(t, 'b');
  site.next.pages = [{ events: pageOf(turn('a')), before: null, partial: false }];
  await feed.askOlder();
  assert.deepEqual([shown(), said], ['a b', []]);
  const { place } = feed;
  await site.tell(turn('c'));
  assert.deepEqual([said, feed.place === place], [['Ask c'], true]);
  feed.open('v2');
  await flow();
  await site.say(capabilities);
  await site.tell(turns('c', 'd'));
  await wait(QUIET_MS);
  assert.deepEqual([shown(), said, feed.place === place], ['a b c d', ['Ask c'], false]);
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

test('replayed echoes match confirmed sends once and in order after their anchor', () => {
  const messages = turnsOf(turns('same', 'anchor', 'one', 'two', 'three').map(event => event.data.state === 'user_message' ? {
    ...event, data: { ...event.data, message: { content: 'OK' } },
  } : event));
  const place = {};
  const deliveries: Delivery[] = (['unconfirmed', 'applied', 'applied', 'unconfirmed'] as const).map((status, id) => ({
    id, content: 'OK', after: 'assistant:anchor', place, status,
  }));
  const resumed = {};
  reconcileEchoes(deliveries, messages, resumed);
  reconcileEchoes(deliveries, messages, resumed);
  assert.deepEqual(deliveries.map(({ echo, status }) => [echo, status]), [
    [undefined, 'unconfirmed'], ['user:one', 'applied'], ['user:two', 'applied'], [undefined, 'unconfirmed'],
  ]);
});

test('a replayed prompt supplies a transcript key without a live echo or receipt', async (t) => {
  const { site, feed, shown, said, receipts, direct } = await opened(t, 'a');
  feed.open(undefined);
  const [event, ...answer] = pageOf(turn('b')).map((row, index) => ({ ...row, sequence: index + 1 }));
  site.next.bootstrap = { continued: true, events: [{ ...event, data: { ...event.data, inputId: 'uncertain' } }, ...answer] };
  feed.open('v2');
  await flow();
  assert.deepEqual([shown(), said], ['a b', []]);
  assert.equal(receipts.some(data => (data as { inputId?: string }).inputId === 'uncertain'), false);
  assert.equal(direct.get('uncertain'), 'user:b');
});

test('live input reaches its send while the first reading is still buffered', async (t) => {
  const { site, feed, wait, shown, said, receipts, sent } = await opened(t);
  await site.say(capabilities);
  sent();
  const [event, ...answer] = turn('direct');
  await site.tell([{ ...event, data: { ...event.data, inputId: 'first-send', truncated: true } }, ...answer, ...turn('typed')]);
  assert.equal(feed.reading, true);
  assert.equal(shown(), '');
  assert.deepEqual(receipts.flatMap(data => (data as { inputId?: string }).inputId ?? []), ['first-send']);
  assert.deepEqual(said, ['Ask typed']);
  await wait(QUIET_MS);
  assert.equal(shown(), 'direct typed');
});

test('typed echoes start past the announced history even when the wait expires', async (t) => {
  const { site, feed, wait, shown, said, sent } = await opened(t);
  const history = turn('old');
  await site.say({ ...capabilities, liveBoundary: 1 + history.length });
  await wait(LONGEST_MS);
  assert.equal(feed.catchingUp, false);
  sent();
  await site.tell(history);
  await wait(QUIET_MS);
  assert.deepEqual([shown(), said], ['old', []]);
  await site.tell(turn('new'));
  assert.deepEqual(said, ['Ask new']);
});

test('a direct send can retire when its echo and anchor are evicted before drawing', async (t) => {
  const { site, feed, direct } = await opened(t, 'anchor');
  const [event, ...answer] = turn('direct');
  const noise = tape('noise');
  for (let i = 0; i < 24; i++) noise.emit('content_delta', { delta: 'x'.repeat(50_000) });
  await site.tell([{ ...event, data: { ...event.data, inputId: 'posted' } }, ...answer, ...noise.events]);
  assert.equal(feed.messages.some(({ key }) => key === 'user:direct' || key === 'assistant:anchor'), false);
  const deliveries: Delivery[] = [{ id: 1, content: 'Ask direct', status: 'applied', inputId: 'posted', echo: direct.get('posted'), after: 'assistant:anchor' }];
  retireMissingEchoes(deliveries, feed.messages);
  assert.deepEqual(deliveries, []);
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

test('an answer that goes on is told again with all its words, or keeps those on screen for 3 s', async (t) => {
  const { site, feed, wait } = await opened(t, 'a');
  const [question, ...words] = turn('b', 'All of b').slice(0, -1);
  await site.tell([question, ...words]);
  const answer = () => feed.messages.at(-1)?.blocks.map((block) => block.type === 'text' ? block.text : block.type);
  feed.open('v2');
  await flow();
  await site.say(capabilities);
  await site.tell([...turn('a'), question]);
  await wait(QUIET_MS);
  assert.deepEqual(answer(), ['All of b'], 'the question alone does not take the words off the screen');
  await site.tell(words.slice(0, 1));
  await wait(QUIET_MS);
  assert.deepEqual([answer(), feed.reading], [['All of b'], true], 'nor does the beginning of the answer');
  await site.tell(words.slice(1));
  await wait(QUIET_MS);
  assert.deepEqual([answer(), feed.reading], [['All of b'], false]);
  feed.open('v3');
  await flow();
  await site.say(capabilities);
  await site.tell([...turn('a'), question]);
  await wait(LONGEST_MS);
  assert.deepEqual(answer(), [], 'a source that says no more is believed');
});

test('what is told again has the last call of the message, and needs neither its request that is over nor its older page', async (t) => {
  const { site, feed, wait } = await opened(t, 'a');
  const written = (asks: boolean) => {
    const one = tape('b');
    one.words('I look. ');
    if (asks) {
      one.emit('status', { state: 'approval_required', displayId: 'x', toolName: 'Bash', detail: 'Bash', target: 'ls', scope: 'ls', expiresAt: 1 });
      one.emit('status', { state: 'approval_resolved', displayId: 'x', outcome: 'cancelled' });
    }
    one.words('Then I read.');
    one.tool('c', 'Read', { file_path: 'a.ts' });
    return one.events;
  };
  await site.tell(written(true));
  const last = () => feed.messages.at(-1)!.blocks.map((block) => block.type === 'text' ? block.text : block.type);
  assert.deepEqual(last(), ['I look. ', 'permission', 'Then I read.', 'tool-call']);
  const again = written(false);
  feed.open('v2');
  await flow();
  await site.say(capabilities);
  await site.tell(again.slice(0, -2));
  await wait(QUIET_MS);
  assert.equal(feed.reading, true, 'its call has not come yet');
  await site.tell(again.slice(-2));
  await wait(QUIET_MS);
  assert.deepEqual([last(), feed.reading], [['I look. Then I read.', 'tool-call'], false]);
  const before = tape('b');
  before.user('Ask b');
  before.words('The site has not kept this. ');
  site.next.pages = [{ events: pageOf(before.events), before: null, partial: false }];
  await feed.askOlder();
  assert.deepEqual(last(), ['The site has not kept this. I look. Then I read.', 'tool-call']);
  feed.open('v3');
  await flow();
  await site.say(capabilities);
  await site.tell(again);
  await wait(QUIET_MS);
  assert.deepEqual([last(), feed.reading], [['The site has not kept this. I look. Then I read.', 'tool-call'], false], 'what the older page brought stays');
});

test('an answer that is told again from its middle keeps its beginning, and each part of it keeps its name', async (t) => {
  for (const name of ['long', 'its-middle']) {
    const { site, feed, wait, shown } = await opened(t, 'a');
    await site.tell(long.events.slice(0, upTo(35)));
    const before = namesOf(feed.messages.at(-1)!);
    feed.open('v2');
    await flow();
    await site.say(capabilities);
    await site.tell(part(17, 35, name));
    await wait(QUIET_MS);
    assert.deepEqual([shown(), feed.reading], ['a long', false], name);
    assert.deepEqual(readable(feed.messages.at(-1)!), answerOf(long.events.slice(0, upTo(35))));
    assert.deepEqual(namesOf(feed.messages.at(-1)!), before);
    await site.tell(part(17, 50, name).slice(part(17, 35).length));
    assert.deepEqual(readable(feed.messages.at(-1)!), answerOf(long.events.slice(0, upTo(50))), 'and it goes on');
    assert.equal(feed.messages.some(({ gap }) => gap), false);
    feed.dispose();
    t.mock.timers.reset();
  }
});

test('an answer that went on for too long says where a part of it is missing, until older pages bring it', async (t) => {
  const { site, feed, wait, shown } = await opened(t, 'a');
  await site.tell(long.events.slice(0, upTo(15)));
  const before = namesOf(feed.messages.at(-1)!);
  const parts = () => feed.messages.slice(3).map((message) => [message.gap === true, ...readable(message)]);
  for (const [view, name] of [['v2', 'long'], ['v3', 'its-end']]) {
    feed.open(view);
    await flow();
    await site.say(capabilities);
    await site.tell(part(33, 40, name));
    await wait(LONGEST_MS);
    assert.deepEqual(parts(), [[false, ...answerOf(part(1, 15))], [true, ...answerOf(part(33, 40))]], 'what was read stays, and the hole is said');
    assert.equal(new Set(feed.messages.map(({ key }) => key)).size, 5, 'two parts, two names');
    assert.deepEqual(namesOf(feed.messages[3]), before);
  }
  site.next.pages = [[28, 32], [23, 27], [18, 22], [13, 17]].map(([from, to]) => ({ events: pageOf(part(from, to, 'part-' + from)), before: from > 13 ? place(from) : null, partial: false }));
  await feed.askOlder();
  assert.deepEqual([shown(), ...parts()], ['a long', [false, ...answerOf(long.events.slice(0, upTo(40)))]]);
  assert.deepEqual(namesOf(feed.messages[3]).slice(0, before.length), before);
});

test('older pages bring the whole of an answer once, wherever each of them begins', async (t) => {
  const { site, feed, wait, shown } = await opened(t);
  for (const [view, from, to] of [['v2', 5, 15], ['v3', 33, 40]] as const) {
    feed.open(view);
    await flow();
    await site.say(capabilities);
    await site.tell(part(from, to, 'from-' + from));
    await wait(LONGEST_MS);
  }
  assert.deepEqual(feed.messages.map(({ gap }) => gap === true), [false, true]);
  // The last but one begins a few words after the first of the screen.
  site.next.pages = [[28, 32], [23, 27], [18, 22], [13, 17], [10, 12], [6, 9]].map(([from, to]) => ({ events: pageOf(part(from, to, 'part-' + from)), before: place(from), partial: false }));
  site.next.pages.push({ events: pageOf(long.events.slice(0, upTo(5))), before: null, partial: false });
  await feed.askOlder();
  assert.deepEqual([shown(), feed.messages.length, feed.older], ['long', 2, 'none']);
  assert.deepEqual(readable(feed.messages[1]), answerOf(long.events.slice(0, upTo(40))));
});

test('older pages that are asked for again after a cut take no word away, and tell none twice', async (t) => {
  const { site, feed, wait } = await opened(t);
  await site.say(capabilities);
  await site.tell(part(33, 40));
  await wait(QUIET_MS);
  // They do not begin at the same places any more.
  for (const [from, top] of [[32, 32], [28, 28], [31, 28]]) {
    site.next.pages = [{ events: pageOf(part(from, 32, 'from-' + from)), before: place(from), partial: false }, 504];
    await feed.askOlder();
    assert.deepEqual(feed.messages.map((message) => [message.gap === true, ...readable(message)]), [[false, ...answerOf(part(top, 40))]], 'from day ' + from);
    site.next.bootstrap = { continued: true, events: [] };
    feed.open('after-' + from);
    await flow();
  }
});

test('the text that follows a request keeps its name once the request is over, and is not told again', async (t) => {
  const { site, feed, wait } = await opened(t, 'a');
  const written = (asks: boolean) => {
    const one = tape('b');
    one.user('Ask b');
    one.emit('tool_call_start', { tool_call_id: 'c', name: 'Bash', args: '{"command":"ls"}' });
    if (asks) {
      one.emit('status', { state: 'approval_required', displayId: 'x', toolName: 'Bash', detail: 'Bash', target: 'ls', scope: 'ls', expiresAt: 1 });
      one.emit('status', { state: 'approval_resolved', displayId: 'x', outcome: 'cancelled' });
    }
    one.emit('tool_call_result', { tool_call_id: 'c', result: { status: 'completed', output: 'days.csv' } });
    one.words('There is one file.');
    return one.events;
  };
  await site.tell(written(true));
  const last = () => feed.messages.at(-1)!.blocks.filter(({ type }) => type !== 'permission').map(({ key }) => key);
  const before = last();
  feed.open('v2');
  await flow();
  await site.say(capabilities);
  await site.tell([...turn('a'), ...written(false)]);
  await wait(QUIET_MS);
  assert.deepEqual([feed.reading, last()], [false, before]);
});

test('as many other words do not take the ones on screen away', async (t) => {
  const { site, feed, wait } = await opened(t, 'a');
  await site.tell(turn('b', 'All of b is here').slice(0, -1));
  feed.open('v2');
  await flow();
  await site.say(capabilities);
  await site.tell(turns('a').concat(turn('b', 'None of it is there').slice(0, -1)));
  await wait(QUIET_MS);
  assert.deepEqual([readable(feed.messages.at(-1)!), feed.reading], [['All of b is here'], true]);
  await wait(LONGEST_MS);
  assert.deepEqual([readable(feed.messages.at(-1)!), feed.reading], [['None of it is there'], false], 'a source that says no more is believed');
});

test('something is missing where nothing was read, and nowhere else', async (t) => {
  const { site, feed, wait, shown } = await opened(t, 'a', 'b');
  /** The same words can come in one piece. */
  const whole = (id: string) => { const one = tape(id); one.user('Ask ' + id); one.emit('content_delta', { delta: 'Say ' + id }); one.done(); return one.events; };
  const read = async (view: string, truncated: boolean, events: readonly ChatEvent[]) => {
    site.next.bootstrap = { truncated, events: events.map(({ type, ...event }) => ({ ...event, eventType: type })) };
    feed.open(view);
    await flow();
    await wait(LONGEST_MS);
  };
  await read('v2', true, ['b', 'c'].flatMap(whole));
  assert.equal(shown(), 'a b c', 'the site has lost what the page still has');
  await read('v3', true, ['x', 'y'].flatMap(whole));
  assert.equal(shown(), 'a b c ?x y');
  await read('v4', false, turns('x', 'y', 'z'));
  assert.equal(shown(), 'a b c ?x y z', 'nothing came to fill it meanwhile');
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

test('an empty or silent reading erases nothing, and nobody waits for it', async (t) => {
  const { site, feed, wait, shown, changes } = await opened(t, 'a');
  feed.open('v2');
  await flow();
  await site.say(capabilities);
  assert.deepEqual([feed.coming, feed.older], [true, 'none']);
  await wait(LONGEST_MS);
  assert.deepEqual([feed.state, shown(), feed.coming, feed.unseen, feed.catchingUp, feed.older], ['live', 'a', false, false, false, 'unknown']);
  site.next.pages = [{ events: pageOf(turns('z', 'a')), before: null, partial: false }];
  await feed.askOlder();
  assert.equal(shown(), 'z a', 'older turns come, and none twice');
  const before = changes();
  await site.tell(turn('a'));
  assert.deepEqual([shown(), feed.coming, changes()], ['z a', true, before + 1], 'the first turn starts a wait, and that is drawn');
  await site.tell(turn('b'));
  await wait(QUIET_MS);
  assert.deepEqual([shown(), feed.coming, feed.unseen], ['z a b', false, false]);
});

test('a quiet resume keeps the last turn on screen when a full replay was cut before it', async (t) => {
  const { site, feed, wait, shown } = await opened(t, 'a', 'b', 'c');
  assert.equal(shown(), 'a b c');
  feed.open('v2');
  await flow();
  await site.say(capabilities);
  await site.tell(turns('a', 'b'));
  await wait(LONGEST_MS - 100);
  await site.cut();
  await wait(100);
  assert.deepEqual([feed.state, shown(), feed.coming], ['offline', 'a b c', false]);
  await wait(150);
  assert.equal(feed.state, 'live', 'stream readiness resumes the reading');
  assert.equal(site.asked('bootstrap').length, 2, 'the page resumes from its replay cursor');
  await site.signal('ping', { data: {} });
  await wait(LONGEST_MS);
  await site.signal('ping', { data: {} });
  assert.equal(shown(), 'a b c');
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

test('requires a live handle, digest and qualified revision before offering an answer', async (t) => {
  const { feed, site, wait } = await opened(t);
  const qualified = { ...capabilities, permissionResponse: 'installed-qualified', completePermissionContext: 'installed-qualified' };
  const card = { approvalId: 'handle', argsDigest: 'a'.repeat(64), request: '{"command":"date"}' };
  const request: Permission = { type: 'permission', key: 'one', tool: 'Bash', target: card.request,
    detail: 'date', scope: 'once', expiresAt: Date.now() + 60_000, cut: false, card };
  await site.say(qualified);
  assert.equal(feed.takes(request), false);
  await site.say({ state: 'approval_required', ...card, displayId: 'one', toolName: request.tool,
    target: request.target, detail: request.detail, scope: request.scope, expiresAt: request.expiresAt });
  await wait(QUIET_MS);
  assert.equal(feed.takes(request), true);
  assert.equal(feed.takes({ ...request, expiresAt: Date.now() }), false);
  assert.equal(feed.takes({ ...request, card: { ...card, argsDigest: 'missing' } }), false);
  for (const revision of [undefined, '4', -1, 1.5]) {
    await site.say({ ...qualified, revision });
    assert.equal(feed.takes(request), false);
  }
  await site.say({ ...qualified, revision: 5 });
  assert.equal(feed.takes(request), true);
  await site.say({ ...qualified, permissionResponse: undefined });
  assert.equal(feed.takes(request), false);
});
