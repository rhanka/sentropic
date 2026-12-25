import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { BrowserErrorCode } from '../src/broker/protocol.ts';
import { GONE_MS } from '../src/ui/catalogue/absence.ts';
import { readConnStateHint } from '../src/ui/catalogue/conn-state.ts';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import type { MessageKey } from '../src/ui/i18n/messages.ts';
import { AWAY_MS, OPEN_TIMEOUT_MS, openTerminal, RETRY_DELAYS_MS } from '../src/ui/terminal/view.ts';
import { address, browserFixture, button, opened, snapshotEnd, snapshotPart, work } from './fixtures/ui/browser.ts';

const en = (key: MessageKey) => messages[key].en;
// What each reason of the site leads to: the name of the button that helps, next to « Back to the list ». A stop ends the
// terminal instead, and the last one that is left out goes with the lock of a restart.
const WAYS: Readonly<Record<Exclude<BrowserErrorCode, 'killed' | 'recovery-required'>, string | undefined>> = {
  'not-available': 'Try again', capacity: 'Try again', 'stale-incarnation': undefined, excluded: undefined, 'not-controller': 'Take control again',
  'step-up-required': 'Confirm with your passkey', 'timebox-expired': 'Reconnect', 'node-quarantined': 'Try again',
  'audit-unavailable': 'Try again', 'broker-generation-unconfirmed': 'Try again', 'protocol-error': 'Reload the page',
};
const CONTROL = ['not-controller', 'step-up-required'];
/** The site comes back by itself from these ones: nothing else has to be said. */
const RESUMING = ['audit-unavailable', 'broker-generation-unconfirmed'];
const sentence = (code: string): MessageKey => RESUMING.includes(code) ? 'terminal.resuming' : `refused.${code}` as MessageKey;
const output = { ...address, t: 'term.out', firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: btoa('hello') } as const;

/** What the site says of itself: every two seconds while it is locked, then once. */
const site = (latch: 'killed' | 'quarantined' | undefined, stateGeneration: string, more: object = {}) => ({
  t: 'conn.state', ch: 0, mode: latch ? 'restricted' : 'full', control: latch ?? 'active', controlGrant: false, latches: latch ? [latch] : [],
  brokerFencePending: false, persisted: true, stateGeneration, ...more,
}) as never;
/** Its database is silent: it holds everything, and comes back by itself. */
const holds = { mode: 'restricted', reason: 'broker-generation-unconfirmed', brokerFencePending: true };

/** The whole page, with one session open on the site. */
function open(t: TestContext) {
  const f = browserFixture();
  const waits: (() => void)[] = [];
  const app = mountRemote(f.root, { ...f, autoReconnect: true, schedule(_ms, retry) { waits.push(retry); return () => {}; } });
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const list = (index: number) => {
    f.sockets[index].ready();
    f.sockets[index].emit(snapshotPart(1, 'desk', 'a', [work]));
    f.sockets[index].emit(snapshotEnd(2, 'desk', 'a'));
  };
  list(0);
  button(f.root, work.name!).click();
  const bar = f.root.querySelector<HTMLElement>('[slot=header-actions]')!;
  /** The buttons that a finger can reach: one that is hidden or closed is not among them. */
  const reachable = () => [...bar.querySelectorAll('button')].filter((node) => !node.closest('[hidden]') && !node.disabled);
  const offered = () => reachable().map((node) => node.textContent);
  return {
    ...f, list, offered, retry: () => waits.pop()!(),
    refuse: (code: string, retryable = false, ch = 2) => f.sockets.at(-1)!.emit({ t: 'err', ch, code, retryable } as never),
    said: () => bar.querySelector('[role=status]')!.textContent!.split(' · ')[0],
    tap(name: string) {
      const target = reachable().find(({ textContent }) => textContent === name);
      assert.ok(target, `${name}: not on screen, only ${offered()}`);
      target.click();
    },
    clock: () => { const node = bar.querySelector<HTMLElement>('[aria-hidden=true]')!; return node.hidden ? undefined : node.textContent; },
    screen: () => f.root.querySelector<HTMLElement>('.remote-screen')!,
    sent: (type: string, index = f.sockets.length - 1) => f.sockets[index].sent.filter((record) => record.t === type),
    /** The openings asked for on this connection, in order. */
    asked: () => f.sockets.at(-1)!.sent.filter((record) => record.t === 'term.open' || record.t === 'resume'),
    text: () => Buffer.concat(f.surfaces[0].chunks).toString(),
  };
}

test('each reason of the site has its own sentence and a way out, in both languages, and never its code', (t) => {
  for (const [code, way] of Object.entries(WAYS)) {
    const page = open(t);
    if (CONTROL.includes(code)) page.sockets[0].emit(opened);
    page.refuse(code);
    assert.equal(page.said(), en(sentence(code)));
    assert.ok(page.offered().includes(CONTROL.includes(code) ? 'Close terminal' : 'Back to the list'), code);
    if (way) assert.ok(page.offered().includes(way), `${code}: ${page.offered()}`);
    else assert.equal(page.offered().includes('Try again'), false, code);
    assert.equal(page.root.textContent!.includes(code), false, code);
  }
  for (const language of ['en', 'fr'] as const) {
    const sentences = Object.keys(WAYS).map((code) => messages[sentence(code)][language]);
    assert.equal(new Set(sentences).size, Object.keys(WAYS).length - RESUMING.length + 1);
  }
});

test('a reason that this page does not know still has a sentence, and can be tried again when the site says so', (t) => {
  const page = open(t);
  page.refuse('host-unavailable', true);
  assert.equal(page.said(), en('refused.unknown') + ' ' + en('refused.again'));
  assert.deepEqual(page.offered().slice(0, 2), ['Back to the list', 'Try again']);
  page.refuse('toString', false, 3);
  assert.deepEqual([page.said(), page.offered().includes('Try again')], [en('refused.unknown'), false]);
});

test('another try takes another channel, and what was written waits in its field', (t) => {
  const page = open(t);
  const field = page.root.querySelector<HTMLInputElement>('#terminal-panel form input')!;
  field.value = 'make report';
  page.refuse('capacity', true);
  assert.deepEqual(page.sent('term.close').map(({ ch }) => ch), [2], 'the site forgets the first one');
  assert.equal(page.root.querySelector('#conversation [role=status]')!.textContent, '', 'nothing is on its way any more');
  page.tap('Try again');
  assert.deepEqual([page.said(), page.sent('term.open').map(({ ch }) => ch)], ['Opening terminal…', [2, 3]]);
  assert.ok(page.offered().includes('Close terminal'));
  page.refuse('capacity', true);
  assert.equal(page.said(), 'Opening terminal…', 'a late answer to the first try says nothing of this one');
  page.sockets[0].emit({ ...opened, ch: 3 });
  assert.deepEqual([page.said(), field.value], ['Viewing only', 'make report']);
});

test('a refusal goes back to the list, on another connection or on a new page, as its button says', (t) => {
  const page = open(t);
  page.refuse('excluded');
  assert.equal(button(page.root, 'Back to the list').className.includes('primary'), true, 'the only way out is in evidence');
  page.tap('Back to the list');
  assert.equal(page.root.querySelector<HTMLElement>('#terminal-panel')!.hidden, true);

  const late = open(t);
  late.refuse('timebox-expired');
  late.tap('Reconnect');
  assert.equal(late.said(), 'Connecting…');
  late.sockets[1].ready();
  late.sockets[1].emit(site(undefined, '1'));
  late.list(1);
  assert.deepEqual([late.said(), late.sent('term.open').length], ['Opening terminal…', 1]);

  const old = open(t);
  let loaded = 0;
  Object.defineProperty(old.window.location, 'reload', { configurable: true, value: () => { loaded++; } });
  old.refuse('protocol-error');
  old.tap('Reload the page');
  assert.equal(loaded, 1);
});

test('who loses control without a cut keeps the terminal, and one tap asks for it again', (t) => {
  const page = open(t);
  const [socket] = page.sockets;
  socket.emit(opened);
  socket.emit(output);
  button(page.root, 'Take control').click();
  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  assert.equal(page.said(), 'You have control');
  page.refuse('not-controller');
  assert.equal(page.said(), en('refused.not-controller'));
  assert.equal(page.surfaces[0].disposed, false);
  assert.equal(page.sent('term.close').length, 0);
  page.tap('Take control again');
  assert.equal(page.sent('term.ctl').length, 2);
});

test('nothing dark is on the page before something is written on it, and a cut or a refusal keeps what was', (t) => {
  const page = open(t);
  const blank = () => page.screen().classList.contains('remote-screen-blank');
  assert.equal(blank(), true);
  page.refuse('not-available', true);
  assert.deepEqual([blank(), page.screen().hidden], [true, true], 'and no empty place under the sentence');
  page.tap('Try again');
  assert.equal(page.screen().hidden, false, 'its size is measured again');
  page.sockets[0].emit({ ...opened, ch: 3 });
  assert.equal(blank(), true);
  page.sockets[0].emit({ ...output, ch: 3 });
  assert.equal(blank(), false);
  page.refuse('not-available', true, 3);
  assert.deepEqual([blank(), page.screen().hidden, Buffer.concat(page.surfaces[0].chunks).toString()], [false, false, 'hello']);

  const silent = open(t);
  silent.sockets[0].emit(opened);
  button(silent.root, 'Take control').click();
  silent.sockets[0].emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  assert.equal(silent.screen().classList.contains('remote-screen-blank'), false, 'who types sees where');
});

test('a workstation that is gone says so from its first second, and a cut of the page how long it lasts', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 });
  const page = open(t);
  const [socket] = page.sockets;
  socket.emit(opened);
  socket.emit(output);
  assert.equal(page.clock(), undefined);
  socket.emit({ ...snapshotEnd(3, 'desk', 'cut'), partCount: 0, totalRows: 0, offline: true } as never);
  assert.deepEqual([page.said(), page.clock()], [en('workstation.gone'), undefined]);
  t.mock.timers.tick(GONE_MS - 1);
  assert.deepEqual([page.said(), page.clock()], [en('workstation.gone'), undefined]);
  t.mock.timers.tick(1);
  assert.deepEqual([page.said(), page.clock()], [en('workstation.late'), undefined]);

  // Then the page loses its own link: it comes back by itself, and says since when.
  socket.handlers.close();
  assert.deepEqual([page.said(), page.clock()], [en('terminal.resuming'), 'for 0 s']);
  t.mock.timers.tick(12_000);
  assert.equal(page.clock(), 'for 12 s');
  t.mock.timers.tick(110_000);
  assert.deepEqual([page.said(), page.clock()], [en('terminal.resuming'), 'for 2 min']);
  assert.equal(Buffer.concat(page.surfaces[0].chunks).toString(), 'hello', 'the content stays');
  page.retry();
  page.list(1);
  page.sockets[1].emit(opened);
  assert.deepEqual([page.said(), page.clock()], ['Viewing only', undefined]);
});

test('a quarantine keeps its reason and a way out at each of its announces, and the terminal comes back by itself after it', (t) => {
  const page = open(t);
  page.sockets[0].emit(opened);
  page.sockets[0].emit(output);
  page.sockets[0].emit(site('quarantined', '2'));
  // Another connection does not end it: until the site says so, nothing is asked for.
  page.sockets[0].handlers.close();
  page.retry();
  const [, socket] = page.sockets;
  socket.ready();
  assert.deepEqual([page.said(), page.asked().length], [en('terminal.resuming'), 0]);
  const doc = page.window.document;
  const lift = doc.body.appendChild(doc.createElement('button'));
  lift.focus();
  for (let time = 0; time < 3; time++) {
    socket.emit(site('quarantined', '2'));
    assert.deepEqual([page.said(), page.offered().slice(0, 2)], [en('refused.node-quarantined'), ['Back to the list', 'Try again']]);
    assert.equal(doc.activeElement, lift, 'who lifts it keeps their place');
  }
  assert.deepEqual([page.text(), page.asked().length], ['', 0], 'nothing of it stays on screen');

  // Someone lifts it. The workstation comes back later, and the first list already holds the session.
  socket.emit(site(undefined, '3'));
  assert.deepEqual([page.asked().length, page.said()], [0, en('workstation.gone')], 'before its workstation is there, the site could only refuse');
  page.list(1);
  assert.equal(page.asked().length, 1);
  const again = page.asked()[0] as { t: string; ch: number; afterSeq: number | null };
  assert.deepEqual([again.t, again.afterSeq], ['term.open', null], 'all of its output is asked for');
  socket.emit({ ...opened, ch: again.ch });
  socket.emit({ ...output, ch: again.ch });
  assert.deepEqual([page.said(), page.text(), button(page.root, 'Take control').disabled], ['Viewing only', 'hello', false]);
});

test('a try made during a quarantine is told the same reason, and nothing wakes before the site serves again', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = open(t);
  const [socket] = page.sockets;
  const why = en('refused.node-quarantined');
  socket.emit(opened);
  // Its refusal can come just before its announce.
  page.refuse('node-quarantined', true);
  socket.emit(site('quarantined', '2'));
  assert.deepEqual([page.said(), page.sent('term.close').map(({ ch }) => ch)], [why, [2]]);
  page.tap('Try again');
  socket.emit(site('quarantined', '2'));
  assert.deepEqual([page.said(), page.offered().includes('Try again')], [why, true]);
  page.tap('Try again');
  page.refuse('node-quarantined', true, page.asked().at(-1)!.ch);
  t.mock.timers.tick(60 * 60_000);
  assert.deepEqual([page.said(), page.asked().length], [why, 3], 'the page asks for nothing by itself');

  // It is lifted, and the site still makes sure of its place: nothing opens yet, and no quarantine is left to speak of.
  let count = page.asked().length;
  socket.emit(site(undefined, '3', holds));
  assert.deepEqual([page.asked().length, page.said(), page.offered().includes('Try again')], [count, en('terminal.resuming'), true]);
  socket.emit(site(undefined, '3'));
  assert.equal(page.asked().length, ++count, 'it opens once the site serves');
  // This page kept its link: no list tells it that the workstation left meanwhile. The first one that names the session is enough.
  const list = (s: number, id: string) => { socket.emit(snapshotPart(s, 'desk', id, [work])); socket.emit(snapshotEnd(s + 1, 'desk', id)); };
  page.refuse('not-available', true, page.asked().at(-1)!.ch);
  list(3, 'b');
  assert.equal(page.asked().length, ++count);
  page.refuse('not-available', true, page.asked().at(-1)!.ch);
  list(5, 'c');
  assert.equal(page.asked().length, count, 'the next ones say nothing new');
});

test('a silent database takes nothing from the screen: the page resumes by itself, once, at the right place', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = open(t);
  const [socket] = page.sockets;
  socket.emit(opened);
  socket.emit(output);
  socket.emit(site(undefined, '2'));
  // The lock of a restart is one more name that this page does not know: it holds, and says no more.
  for (const more of [holds, { mode: 'restricted', control: 'held', latches: ['held'], persisted: false }]) {
    socket.emit(site(undefined, '2', more));
    page.refuse('broker-generation-unconfirmed', true, page.asked().at(-1)!.ch);
    assert.deepEqual([page.said(), page.text(), page.offered().includes('Try again')], [en('terminal.resuming'), 'hello', true]);
    t.mock.timers.tick(RETRY_DELAYS_MS.at(-1)!);
  }
  page.refuse('broker-generation-unconfirmed', true, page.asked().at(-1)!.ch);
  const before = page.asked().length;
  socket.emit(snapshotPart(3, 'desk', 'b', [work]));
  socket.emit(snapshotEnd(4, 'desk', 'b'));
  assert.equal(page.asked().length, before, 'nothing wakes before the site serves');
  socket.emit(site(undefined, '2'));
  const [again, ...more] = page.asked().slice(before) as { t: string; ch: number; afterSeq: number | null }[];
  assert.deepEqual([again.t, again.afterSeq, more.length], ['resume', 1, 0]);
  socket.emit({ ...opened, ch: again.ch });
  assert.deepEqual([page.said(), page.text(), page.sent('term.in').length], ['Viewing only', 'hello', 0]);
});

/** After a stop, a terminal whose workstation is not back yet: the page waits for it like after any other absence. */
const waits = `${en('terminal.closedByStop')} ${en('workstation.gone')}`;

test('a stop ends every terminal, and nothing opens one again by itself after its lift', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ways: Record<string, (page: ReturnType<typeof open>) => void> = {
    'the site says it of an open one': (page) => { page.sockets[0].emit(opened); page.sockets[0].emit(output); },
    'and closes it first': (page) => {
      page.sockets[0].emit(opened);
      page.sockets[0].emit({ t: 'term.exit', ch: 2, sid: work.sid, reason: 'killed' } as never);
    },
    // Opened during the stop: the answer of the site can come before its announce.
    'one that was asked for': () => {},
    'one asked for during the stop': (page) => page.refuse('killed', true),
    'one that the page was asking for again': (page) => { page.refuse('not-available', true); },
    'one that waits for its workstation': (page) => {
      page.sockets[0].emit(opened);
      page.sockets[0].emit({ ...snapshotEnd(3, 'desk', 'cut'), partCount: 0, totalRows: 0, offline: true } as never);
    },
  };
  for (const [name, before] of Object.entries(ways)) {
    const page = open(t);
    const [socket] = page.sockets;
    socket.emit(site(undefined, '1'));
    before(page);
    for (const persisted of [false, true]) {
      socket.emit(site('killed', '2', { persisted }));
      assert.deepEqual([page.said(), page.text(), page.offered()[0], page.offered().includes('Try again')],
        [en('terminal.closedByStop'), '', 'Back to the list', false], name);
    }
    const count = page.asked().length;
    button(page.root, work.name!).click();
    assert.deepEqual([page.said(), page.asked().length], [en('terminal.closedByStop'), count], name + ': its row only leads back to it');
    socket.emit(site(undefined, '3'));
    const away = name === 'one that waits for its workstation';
    assert.deepEqual([page.said(), page.offered().includes('Open again'), page.offered().includes('Take control')],
      [away ? waits : en('terminal.closedByStop'), !away, false], name);
    t.mock.timers.tick(60 * 60_000);
    assert.equal(page.asked().length, count, name);
  }
});

test('after a stop a session opens again on a tap only once its workstation is back with the same share', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const page = open(t);
  const [socket] = page.sockets;
  const now = () => [page.said(), page.offered().includes('Open again')];
  socket.emit(opened);
  // The site cuts its workstation with the stop, and this one comes back after the lift.
  socket.emit({ ...snapshotEnd(3, 'desk', 'cut'), partCount: 0, totalRows: 0, offline: true } as never);
  socket.emit(site('killed', '2'));
  socket.emit(site(undefined, '3'));
  button(page.root, 'Back to the list').focus();
  assert.deepEqual(now(), [waits, false]);
  t.mock.timers.tick(GONE_MS);
  assert.deepEqual(now(), [`${en('terminal.closedByStop')} ${en('workstation.late')}`, false]);
  socket.emit(snapshotPart(4, 'desk', 'b', [work]));
  socket.emit(snapshotEnd(5, 'desk', 'b'));
  assert.deepEqual(now(), [en('terminal.closedByStop'), true]);
  socket.emit({ ...snapshotEnd(6, 'desk', 'cut'), partCount: 0, totalRows: 0, offline: true } as never);
  assert.deepEqual(now(), [waits, false], 'and it left again');
  socket.emit(snapshotPart(7, 'desk', 'c', [work]));
  socket.emit(snapshotEnd(8, 'desk', 'c'));
  assert.deepEqual(now(), [en('terminal.closedByStop'), true], 'the button is on screen again with it');
  assert.equal(page.asked().length, 1, 'nothing opens by itself');
  page.tap('Open again');
  const [, again] = page.asked() as { t: string; ch: number; afterSeq: number | null }[];
  assert.deepEqual([again.t, again.afterSeq, page.asked().length], ['term.open', null, 2]);
});

test('a final refusal keeps its reason during a lock and after it, and nothing is asked again', (t) => {
  for (const lock of ['killed', 'quarantined'] as const) {
    const page = open(t);
    page.refuse('stale-incarnation');
    for (const latch of [lock, lock, undefined]) {
      page.sockets[0].emit(site(latch, latch ? '2' : '3'));
      assert.deepEqual([page.said(), page.offered().includes('Try again'), page.asked().length], [en('refused.stale-incarnation'), false, 1], lock);
    }
  }
});

test('an opening refused for now is asked again by itself, later each time and 30 seconds apart at most, for as long as it takes', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = open(t);
  const field = page.root.querySelector<HTMLElement>('#terminal-panel form input')!;
  field.focus();
  assert.ok(RETRY_DELAYS_MS.every((delay, at) => !at || delay > RETRY_DELAYS_MS[at - 1]));
  assert.equal(RETRY_DELAYS_MS.at(-1), 30_000);
  // Ten minutes and more: an outage lasts as long as it wants.
  [...RETRY_DELAYS_MS, ...Array<number>(20).fill(30_000)].forEach((delay, tries) => {
    page.refuse('not-available', true, page.asked().at(-1)!.ch);
    assert.deepEqual([page.said(), page.offered().includes('Try again')], [en('refused.not-available') + ' ' + en('refused.again'), true]);
    t.mock.timers.tick(delay - 1);
    assert.equal(page.asked().length, tries + 1);
    t.mock.timers.tick(1);
    assert.equal(page.asked().length, tries + 2);
    assert.equal(page.said(), en('refused.not-available') + ' ' + en('refused.again'), 'nothing moves for the eyes nor for the ears');
  });
  assert.equal(page.window.document.activeElement, field);

  // The person does not wait for the next one: it goes on again from the shortest wait, and opens.
  page.refuse('not-available', true, page.asked().at(-1)!.ch);
  page.tap('Try again');
  page.refuse('not-available', true, page.asked().at(-1)!.ch);
  t.mock.timers.tick(RETRY_DELAYS_MS[0]);
  page.sockets[0].emit({ ...opened, ch: page.asked().at(-1)!.ch });
  const count = page.asked().length;
  t.mock.timers.tick(60 * 60_000);
  assert.deepEqual([page.asked().length, page.said(), page.offered().includes('Try again')], [count, 'Viewing only', false]);
});

test('an opening that the page asks for again hides what a loss left on screen, until the output of now is there', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = open(t);
  const [socket] = page.sockets;
  const blank = () => page.screen().classList.contains('remote-screen-blank');
  socket.emit({ ...opened, latestSeq: 1 });
  socket.emit(output);
  // The site refuses before the whole screen has come again.
  socket.emit({ t: 'term.gap', ch: 2, fromSeq: 2, toSeq: 3 });
  page.refuse('not-available', true);
  t.mock.timers.tick(RETRY_DELAYS_MS[0]);
  const again = page.asked()[1] as { t: string; ch: number; afterSeq: number | null };
  assert.deepEqual([again.t, again.afterSeq], ['term.open', null]);
  socket.emit({ ...opened, ch: again.ch, latestSeq: 4 });
  assert.equal(blank(), true);
  socket.emit({ ...output, ch: again.ch, lastSeq: 4 });
  assert.deepEqual([blank(), page.text(), page.said()], [false, 'hello', 'Viewing only']);
});

test('a person who tries again during a try that goes on opens the terminal once', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = open(t);
  page.refuse('capacity', true);
  t.mock.timers.tick(RETRY_DELAYS_MS[0]);
  page.tap('Try again');
  assert.deepEqual([page.asked().map(({ ch }) => ch), page.sent('term.close').map(({ ch }) => ch)], [[2, 3, 4], [2, 3]]);
  page.sockets[0].emit({ ...opened, ch: 3 });
  assert.equal(page.said(), 'Opening terminal…');
  page.sockets[0].emit({ ...opened, ch: 4 });
  assert.equal(page.said(), 'Viewing only');
});

test('an opening that the site keeps for later is asked for once, and leaves a way out when it lasts', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = open(t);
  const [socket] = page.sockets;
  const kept = () => socket.emit({ t: 'err', ch: page.asked().at(-1)!.ch, code: 'not-available', retryable: true, resuming: true });
  const now = () => [page.said(), page.offered().includes('Try again')];
  page.refuse('not-available', true);
  t.mock.timers.tick(RETRY_DELAYS_MS[0]);
  kept();
  assert.deepEqual(now(), [en('terminal.opening'), false], 'nothing was open before: nothing resumes');
  t.mock.timers.tick(OPEN_TIMEOUT_MS - 1);
  assert.deepEqual(now(), [en('terminal.opening'), false]);
  t.mock.timers.tick(1);
  assert.deepEqual(now(), [en('terminal.resuming'), true]);
  t.mock.timers.tick(60 * 60_000);
  socket.emit(snapshotPart(3, 'desk', 'b', [work]));
  socket.emit(snapshotEnd(4, 'desk', 'b'));
  assert.equal(page.asked().length, 2, 'the site opens it by itself');
  socket.emit({ ...opened, ch: 3 });
  socket.emit({ ...output, ch: 3 });
  assert.deepEqual(now(), ['Viewing only', false]);

  // Its workstation is away: the page has said so, with how long it can last.
  socket.emit({ ...snapshotEnd(5, 'desk', 'cut'), partCount: 0, totalRows: 0, offline: true } as never);
  kept();
  t.mock.timers.tick(OPEN_TIMEOUT_MS);
  assert.deepEqual(now(), [en('workstation.gone'), false]);
  socket.emit(snapshotPart(6, 'desk', 'c', [work]));
  socket.emit(snapshotEnd(7, 'desk', 'c'));
  socket.emit({ ...opened, ch: 3 });
  assert.deepEqual(now(), ['Viewing only', false]);

  // The same for a terminal that was open. A tap asks for another one, and the site forgets the first.
  kept();
  assert.deepEqual(now(), [en('terminal.resuming'), false]);
  t.mock.timers.tick(OPEN_TIMEOUT_MS);
  page.tap('Try again');
  assert.deepEqual([page.asked().map(({ ch }) => ch), page.sent('term.close').map(({ ch }) => ch)], [[2, 3, 4], [2, 3]]);
  socket.emit({ ...opened, ch: 3 });
  assert.equal(page.said(), en('terminal.resuming'));
  socket.emit({ ...opened, ch: 4 });
  assert.deepEqual([page.said(), page.text()], ['Viewing only', 'hello']);
});

test('while the site makes sure of its place, the page says that it waits, and offers control only when it is back', (t) => {
  const page = open(t);
  const [socket] = page.sockets;
  const pause = site(undefined, '2', holds);
  const now = () => [page.said(), page.offered().filter((name) => name!.startsWith('Take control'))];
  socket.emit(opened);
  socket.emit(pause);
  assert.deepEqual(now(), [en('terminal.resuming'), []]);
  socket.emit(site(undefined, '2', { controlGrant: true }));
  assert.deepEqual(now(), ['Viewing only', ['Take control']]);
  page.tap('Take control');
  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  assert.equal(page.said(), 'You have control');
  for (let time = 0; time < 2; time++) {
    socket.emit(pause);
    assert.deepEqual(now(), [en('terminal.resuming'), []]);
  }
  socket.emit(site(undefined, '2'));
  assert.deepEqual(now(), [en('control.revoked'), ['Take control again']]);
});

const PAUSE = site(undefined, '2', holds);
const SERVES = site(undefined, '2');
/** The list of the site says that the workstation is absent. A number out of order would cut the link of the page instead. */
const lost = (catSeq: number) => ({ ...snapshotEnd(catSeq, 'desk', 'cut'), partCount: 0, totalRows: 0, offline: true }) as never;
const LOST = lost(3);

// Each order of the frames is forced. The site does not send its list again when it serves again.
for (const [name, during, frames] of [
  ['a pause while the session opens, then a loss: the workstation is gone', false, [PAUSE, opened, SERVES, LOST]],
  ['a pause that the site says twice, then a loss: the workstation is gone', false, [opened, PAUSE, PAUSE, SERVES, LOST]],
  ['a loss during a pause: the session resumes', true, [opened, PAUSE, LOST]],
  ['a loss during a pause, then its end: the session still resumes', true, [opened, PAUSE, LOST, SERVES]],
  ['a loss during a pause, said again after its end: the session still resumes', true, [PAUSE, opened, LOST, SERVES, lost(4)]],
] as const) test(name, (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const page = open(t);
  for (const frame of frames) page.sockets[0].emit(frame);
  const control = () => page.offered().filter((label) => label!.startsWith('Take control'));
  assert.deepEqual([page.said(), page.clock(), control()], during ? [en('terminal.resuming'), 'for 0 s', []] : [en('workstation.gone'), undefined, []]);
  t.mock.timers.tick(AWAY_MS);
  assert.deepEqual([page.said(), control(), page.sockets.length], [en('workstation.gone'), [], 1]);
});

for (const [name, answered, frames] of [
  ['before the terminal opens again', false, [SERVES]],
  ['after the terminal opened again', true, [SERVES]],
  ['after a pause on the new link', false, [PAUSE, SERVES]],
] as const) test(`a site that restarts and does not have the workstation yet says that it resumes, ${name}`, (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const page = open(t);
  for (const frame of [opened, PAUSE]) page.sockets[0].emit(frame);
  page.sockets[0].handlers.close();
  page.retry();
  const [, next] = page.sockets;
  next.ready();
  for (const frame of frames) next.emit(frame);
  if (answered) next.emit({ ...opened, ch: page.asked().at(-1)!.ch as number });
  next.emit(lost(1));
  assert.equal(page.said(), en('terminal.resuming'));
  t.mock.timers.tick(AWAY_MS);
  assert.deepEqual([page.said(), page.sockets.length], [en('workstation.gone'), 2]);
});

test('a stop and its lift on the same link, then a loss: a terminal that only the list opens again says that it resumes', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const page = open(t);
  const [socket] = page.sockets;
  socket.emit(opened);
  page.refuse('stale-incarnation');
  for (const frame of [site('killed', '2'), site('killed', '2'), site(undefined, '3')]) {
    socket.emit(frame);
    assert.equal(page.said(), en('refused.stale-incarnation'));
  }
  // The stop cut the workstations too: this one can still be on its way back.
  socket.emit(LOST);
  assert.deepEqual([page.said(), page.clock()], [en('terminal.resuming'), 'for 0 s']);
  t.mock.timers.tick(AWAY_MS);
  assert.deepEqual([page.said(), page.sockets.length], [en('workstation.gone'), 1]);
});

for (const change of ['suspend', 'resume', 'restrict', 'hold'] as const) test(`the end of a pause gives nothing back after ${change}()`, async (t) => {
  const f = browserFixture();
  let state = readConnStateHint(SERVES);
  const view = openTerminal(f.root, {
    ...address, nodeId: 'desk', title: () => 'Work', close() {}, nextChannel: () => 3, terminal: f.terminal, send: () => true, getConnState: () => state,
  });
  t.after(async () => { view.dispose(); await f.window.happyDOM.close(); });
  const hint = (frame: typeof SERVES) => { state = readConnStateHint(frame); view.hintUpdated(); };
  view.start();
  view.receive({ ...opened, v: 1, s: 1 } as never);
  hint(PAUSE);
  if (change === 'restrict') view.restrict('node-quarantined'); else view[change]();
  // A refusal ends the wait, and the workstation is still absent.
  if (change === 'hold') view.receive({ t: 'err', ch: 2, code: 'capacity', retryable: true, v: 1, s: 1 } as never);
  hint(SERVES);
  view.served();
  if (change === 'restrict') view.receive({ ...opened, ch: 3, v: 1, s: 1 } as never);
  view.hold();
  assert.equal(f.root.querySelector('[role=status]')!.textContent!.split(' · ')[0], en('terminal.resuming'));
});

/** A terminal that was open, and the last thing that the site says of it. */
function ended(t: TestContext, more: object) {
  const page = open(t);
  page.sockets[0].emit(opened);
  page.sockets[0].emit(output);
  page.sockets[0].emit({ t: 'term.exit', ch: 2, sid: work.sid, ...more } as never);
  return page;
}

test('only the record of the workstation says that the session is over', (t) => {
  // It names the life that ended. What the site writes by itself never does: the session can go on.
  assert.equal(ended(t, { incarnation: work.incarnation, exitCode: 0 }).said(), en('terminal.ended'));
  for (const more of [{}, { reason: 'tomorrow' }, { reason: 'toString', incarnation: work.incarnation }]) {
    const page = ended(t, more);
    assert.deepEqual([page.said(), page.offered()[0]], [en('refused.unknown'), 'Back to the list']);
  }
});

test('once the cause of its end has passed, a closed terminal no longer tells it, and one tap opens the session again', (t) => {
  for (const [reason, latch, after] of [['node-quarantined', 'quarantined', 'terminal.closedByQuarantine'],
    ['restrictive-pending', undefined, 'terminal.closedBySite'], ['timebox-expired', undefined, 'terminal.closedBySite'],
    ['session-expired', undefined, 'terminal.closedBySite']] as const) {
    const page = ended(t, { reason });
    const cause = page.said();
    // The next link finds the site as it is.
    page.sockets[0].handlers.close();
    page.retry();
    const [, next] = page.sockets;
    next.ready();
    const shut = site(latch, '2', { mode: 'restricted' });
    next.emit(shut);
    assert.deepEqual([page.said(), page.offered()[0], page.offered().includes('Open again')], [cause, 'Back to the list', false], reason);
    next.emit(site(undefined, '3'));
    assert.deepEqual([page.said(), page.offered().slice(0, 2)], [en(after), ['Back to the list', 'Open again']], reason);

    // Nothing could open it during another lock or a cut: what is said stays true, and the button comes back after them.
    button(page.root, 'Open again').focus();
    next.emit(shut);
    assert.deepEqual([page.said(), page.offered().includes('Open again')], [en(after), false], reason);
    assert.equal(page.window.document.activeElement?.textContent, 'Back to the list');
    next.emit(site(undefined, '4'));
    next.handlers.close();
    assert.deepEqual([page.said(), page.offered().includes('Open again')], [en(after), false], reason);
    page.retry();
    page.list(2);
    assert.equal(page.offered().includes('Open again'), false, 'the site has not said yet that it serves');
    page.sockets[2].emit(site(undefined, '4'));
    page.tap('Open again');
    const [again, ...more] = page.asked() as { t: string; ch: number; afterSeq: number | null }[];
    assert.deepEqual([again.t, again.afterSeq, more.length], ['term.open', null, 0], 'all of its output is asked for, once');
    page.sockets[2].emit({ ...opened, ch: again.ch });
    assert.deepEqual([page.said(), page.offered().includes('Open again'), page.offered().includes('Take control')], ['Viewing only', false, true]);
  }
});

test('an end whose cause does not pass offers nothing but the list', (t) => {
  for (const more of [{ incarnation: work.incarnation, exitCode: 0 }, {}, { reason: 'opt-out' }, { reason: 'not-opted-in' },
    { reason: 'stale-incarnation' }, { reason: 'public-key-revoked' }]) {
    const page = ended(t, more);
    const cause = page.said();
    page.sockets[0].emit(site(undefined, '2'));
    assert.deepEqual([page.said(), page.offered()[0], page.offered().includes('Open again')], [cause, 'Back to the list', false], JSON.stringify(more));
  }
});

test('a terminal that another server of the site takes over is asked for once, when the list names it', (t) => {
  for (const meanwhile of ['nothing', 'a silence', 'a quarantine']) {
    const locked = meanwhile === 'a quarantine';
    const page = open(t);
    page.sockets[0].emit(opened);
    page.sockets[0].emit(output);
    page.sockets[0].emit({ t: 'err', ch: 2, code: 'broker-superseded', retryable: true, resuming: true });
    page.sockets[0].handlers.close();
    page.retry();
    const [, next] = page.sockets;
    next.ready();
    assert.deepEqual([page.said(), page.text()], [en('terminal.resuming'), 'hello']);
    if (meanwhile !== 'nothing') {
      next.emit(locked ? site('quarantined', '2') : site(undefined, '2', holds));
      assert.deepEqual([page.said(), page.text()], locked ? [en('refused.node-quarantined'), ''] : [en('terminal.resuming'), 'hello']);
    }
    next.emit(site(undefined, '3'));
    assert.equal(page.asked().length, 0);
    page.list(1);
    const [again] = page.asked() as { t: string; ch: number; afterSeq: number | null }[];
    // Its lines are still there, and it goes on after them. A quarantine takes them away: all of them are asked for.
    assert.deepEqual([again.t, again.afterSeq], locked ? ['term.open', null] : ['resume', 1]);
    next.emit({ ...opened, ch: again.ch });
    assert.deepEqual([page.said(), page.asked().length], ['Viewing only', 1]);
  }
});

test('a terminal that waits for the list of another server leaves a way out when it lasts, and still comes back by itself', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const page = open(t);
  page.sockets[0].emit(opened);
  page.sockets[0].emit(output);
  page.sockets[0].emit({ t: 'err', ch: 2, code: 'broker-superseded', retryable: true, resuming: true });
  page.sockets[0].handlers.close();
  page.retry();
  const [, next] = page.sockets;
  next.ready();
  next.emit(site(undefined, '2'));
  const now = () => [page.said(), page.offered().includes('Try again'), page.asked().length, page.text()];
  t.mock.timers.tick(OPEN_TIMEOUT_MS - 1);
  assert.deepEqual(now(), [en('terminal.resuming'), false, 0, 'hello']);
  t.mock.timers.tick(1);
  assert.deepEqual(now(), [en('terminal.resuming'), true, 0, 'hello']);

  // The person asks. The site says that it has no such workstation: this page waits for it, and says so.
  page.tap('Try again');
  assert.deepEqual(now(), [en('terminal.resuming'), false, 1, 'hello']);
  page.refuse('not-available', true, page.asked()[0].ch);
  assert.deepEqual(now(), [en('terminal.resuming'), false, 1, 'hello']);
  t.mock.timers.tick(AWAY_MS);
  assert.deepEqual(now(), [en('workstation.gone'), false, 1, 'hello']);
  t.mock.timers.tick(GONE_MS);
  assert.deepEqual(now(), [en('workstation.late'), false, 1, 'hello']);
  page.list(1);
  next.emit({ ...opened, ch: page.asked()[1].ch });
  assert.deepEqual([now(), page.offered().includes('Take control')], [['Viewing only', false, 2, 'hello'], true]);
});

test('a terminal that opens on a tap before the list of another server came can be used at once', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = open(t);
  page.sockets[0].emit(opened);
  page.sockets[0].emit({ t: 'err', ch: 2, code: 'broker-superseded', retryable: true, resuming: true });
  page.sockets[0].handlers.close();
  page.retry();
  page.sockets[1].ready();
  page.sockets[1].emit(site(undefined, '2'));
  t.mock.timers.tick(OPEN_TIMEOUT_MS);
  page.tap('Try again');
  page.sockets[1].emit({ ...opened, ch: page.asked()[0].ch });
  assert.deepEqual([page.said(), page.offered().includes('Take control')], ['Viewing only', true]);
});

test('a session that closed opens again from its row in the list, and the row of an open one asks for nothing', (t) => {
  const refused = open(t);
  refused.refuse('stale-incarnation');
  for (const page of [ended(t, { reason: 'restrictive-pending' }), refused]) {
    button(page.root, work.name!).click();
    assert.equal(page.asked().length, 2);
    page.sockets[0].emit({ ...opened, ch: page.asked()[1].ch });
    assert.equal(page.said(), 'Viewing only');
    button(page.root, work.name!).click();
    assert.equal(page.asked().length, 2);
  }
});

test('nothing is asked again after a final refusal, nor once the person or the link has left', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ends: Record<string, (page: ReturnType<typeof open>) => void> = {
    'a final refusal': (page) => page.refuse('excluded', false, page.asked().at(-1)!.ch),
    'a stop': (page) => page.refuse('killed', false, page.asked().at(-1)!.ch),
    'the end of the session': (page) => page.sockets[0].emit({ t: 'term.exit', ch: page.asked().at(-1)!.ch, sid: work.sid }),
    'the way back to the list': (page) => page.tap('Back to the list'),
    'a cut of the page': (page) => page.sockets[0].handlers.close(),
  };
  for (const [name, end] of Object.entries(ends)) {
    const page = open(t);
    page.refuse('not-available', true);
    t.mock.timers.tick(RETRY_DELAYS_MS[0]);
    if (name.startsWith('the way')) page.refuse('not-available', true, 3);
    end(page);
    const count = page.asked().length;
    t.mock.timers.tick(60 * 60_000);
    assert.equal(page.asked().length, count, name);
  }

  // A site that opens and refuses in turn is asked later each time too: at most once in 30 seconds after six of them.
  const page = open(t);
  for (let time = 0; time < 20; time++) {
    const { ch } = page.asked().at(-1)!;
    page.sockets[0].emit({ ...opened, ch });
    page.refuse('capacity', true, ch);
    t.mock.timers.tick(RETRY_DELAYS_MS[Math.min(time, 5)] - 1);
    assert.equal(page.asked().length, time + 1);
    t.mock.timers.tick(1);
    assert.equal(page.asked().length, time + 2);
  }
});
