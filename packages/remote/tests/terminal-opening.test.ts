// The workstation sends again all the output that it kept, then the one of now: an opening ends with the second.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { BrowserFrame, BrowserRecord } from '../src/broker/protocol.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import type { MessageKey } from '../src/ui/i18n/messages.ts';
import { LATE_MS, SILENT_MS } from '../src/ui/terminal/opening.ts';
import { RETURN_PAUSE_MS } from '../src/ui/terminal/submission.ts';
import { openTerminal } from '../src/ui/terminal/view.ts';
import { address, browserFixture, button, opened } from './fixtures/ui/browser.ts';
import { same } from './fixtures/ui/same.ts';

const en = (key: MessageKey, percent?: number) => messages[key].en.replace('{percent}', String(percent));
/** The records from one number to another, in one: the site brings several at once. */
const kept = (firstSeq: number, lastSeq: number, more: object = {}) =>
  ({ ...address, t: 'term.out', firstSeq, lastSeq, seg: 0, segLast: true, dataB64: btoa(`${firstSeq}-${lastSeq} `), ...more });
const granted = { ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 };

/** A record on its way to the terminal: what the program can get from it by itself, and its end. */
interface Written { reply?(data: string): void; done(): void }

/** A terminal that opens on a program that has written forty records. With `writes`, what comes is on it once the test says so. */
function opening(t: TestContext, latestSeq = 40, writes?: Written[], more: Partial<Parameters<typeof openTerminal>[1]> = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = browserFixture();
  const sent: BrowserRecord[] = [];
  let input = false;
  const view = openTerminal(f.root, {
    ...address, nodeId: 'desk', title: () => 'Work', close() {}, nextChannel: () => 3,
    terminal: (host, callbacks) => Object.assign(f.terminal(host, callbacks), { setInputEnabled(on: boolean) { input = on; } }, writes && {
      write(_bytes: Uint8Array, reply: Written['reply'], done: () => void) { writes.push({ reply, done }); },
    }),
    send(record) { sent.push(record); return true; }, ...more,
  });
  t.after(async () => { view.dispose(); await f.window.happyDOM.close(); });
  const receive = (...frames: object[]) => { for (const frame of frames) view.receive({ ...frame, v: 1, s: 1 } as unknown as BrowserFrame); };
  const wait = () => f.root.querySelector<HTMLElement>('.remote-screen-wait')!;
  view.start();
  return {
    ...f, view, receive, sent, opens: (more: object = {}) => receive({ ...opened, latestSeq, ...more }),
    status: () => f.root.querySelector('[role=status]')!.textContent,
    blank: () => { const screen = f.root.querySelector<HTMLElement>('.remote-screen')!; return screen.hidden || screen.classList.contains('remote-screen-blank'); },
    /** What an opening that lasts says, if it says something. */
    far: () => wait().hidden ? undefined : wait().querySelector('p')!.textContent,
    shows: () => Buffer.concat(f.surfaces[0].chunks).toString(),
    /** What the page says of the output, above the screen. */
    said: () => f.root.querySelectorAll('p[role=status]')[1].textContent,
    /** The keyboard types in the terminal. */
    input: () => input,
    /** Everything that left for the program. */
    typed: () => sent.flatMap((record) => record.t === 'term.in' ? [Buffer.from(record.dataB64, 'base64').toString()] : []),
    /** The program has this one, and the next step of what is on its way leaves. */
    applied(inSeq: number) {
      receive({ t: 'term.in.ack', ch: 2, inSeq, result: 'applied' });
      t.mock.timers.tick(RETURN_PAUSE_MS);
    },
    lasts: (ms = LATE_MS) => t.mock.timers.tick(ms),
  };
}

test('an opening shows nothing of the past: it goes on until the output of now is there', (t) => {
  const { receive, opens, status, blank, shows, sent, root, far } = opening(t);
  opens();
  assert.deepEqual([status(), blank(), button(root, 'Take control').disabled], [en('terminal.opening'), true, false]);
  receive(kept(1, 30), kept(31, 39));
  assert.deepEqual([status(), blank()], [en('terminal.opening'), true]);
  assert.equal(sent.filter((record) => record.t === 'credit').length, 3, 'the page asks for the rest');
  receive(kept(40, 40, { segLast: false }));
  assert.equal(blank(), true, 'a part of the last record is not the present');
  receive(kept(40, 40, { seg: 1 }));
  assert.deepEqual([status(), blank(), far()], [en('control.released'), false, undefined]);
  assert.equal(shows(), '1-30 31-39 40-40 40-40 ', 'nothing of it is lost');
});

test('an opening that lasts says how far it is, and shows what it has to who does not want to wait', (t) => {
  const { receive, opens, status, blank, far, lasts, root } = opening(t, 140);
  // The oldest records are gone already: the first one that is left counts as the start.
  opens();
  receive(kept(41, 60));
  lasts(LATE_MS - 1);
  assert.equal(far(), undefined, 'a short one says nothing more');
  lasts(1);
  assert.equal(far(), en('terminal.past', 20));
  receive(kept(61, 90));
  assert.deepEqual([far(), blank()], [en('terminal.past', 50), true]);
  button(root, en('terminal.pastShow')).click();
  assert.deepEqual([blank(), far(), status()], [false, en('terminal.pastSeen', 50), en('terminal.opening')], 'these lines are not the ones of now yet');
  receive(kept(91, 139));
  assert.deepEqual([far(), status()], [en('terminal.pastSeen', 99), en('terminal.opening')]);
  receive(kept(140, 141));
  assert.deepEqual([far(), status(), blank()], [undefined, en('control.released'), false]);
});

test('an opening where nothing comes is not silent either', (t) => {
  const { opens, far, lasts, root, blank } = opening(t);
  opens();
  lasts();
  assert.equal(far(), en('terminal.past', 0));
  button(root, en('terminal.pastShow')).click();
  assert.deepEqual([far(), blank()], [en('terminal.pastSeen', 0), false]);
});

test('a long opening is heard once, not at each record, and its share goes from 0 to 100', (t) => {
  const { receive, opens, far, lasts, root } = opening(t);
  const heard = () => { const words = root.querySelector('.remote-screen-wait > p')!; return [words.getAttribute('role'), words.getAttribute('aria-live')]; };
  opens();
  // Parts of a record beyond the place where the page goes on: nothing of what it waits for is there.
  receive(kept(21, 21, { segLast: false }));
  lasts();
  assert.deepEqual([far(), heard()], [en('terminal.past', 0), ['status', 'polite']]);
  receive(kept(21, 30, { seg: 1 }));
  assert.deepEqual([far(), heard()], [en('terminal.past', 50), ['status', 'off']]);
  button(root, en('terminal.pastShow')).click();
  assert.deepEqual([far(), heard()], [en('terminal.pastSeen', 50), ['status', 'polite']], 'that its lines are old is another sentence');
  receive(kept(31, 35));
  assert.deepEqual([far(), heard()], [en('terminal.pastSeen', 75), ['status', 'off']]);
  t.mock.timers.reset();
  const last = opening(t);
  last.opens();
  last.receive(kept(41, 41, { segLast: false }));
  last.lasts();
  assert.equal(last.far(), en('terminal.past', 0));
});

test('the name of a terminal keeps the focus while its screen is blank, and gives it back to its lines', (t) => {
  const { receive, opens, lasts, root, view } = opening(t);
  const here = () => root.ownerDocument.activeElement;
  const name = root.querySelector('h2');
  opens();
  lasts();
  button(root, en('terminal.pastShow')).focus();
  view.suspend();
  same(here(), name, 'a blank screen takes no focus');
  view.resume();
  view.served();
  opens();
  receive(kept(1, 40));
  assert.equal(here()!.id, 'terminal-output');
  receive({ t: 'term.gap', ch: 2, fromSeq: 41, toSeq: 41 });
  view.suspend();
  same(here(), name, 'a cut in the middle of a loss leaves nothing on the terminal that the person reads');
  view.resume();
  view.served();
  opens({ latestSeq: 42 });
  receive(kept(1, 42));
  assert.equal(here()!.id, 'terminal-output');
});

test('the keyboard comes to the terminal at the end of its opening, and stays with who went elsewhere meanwhile', (t) => {
  for (const elsewhere of [false, true]) {
    const { receive, opens, root, view, surfaces, window } = opening(t);
    window.happyDOM.setInnerWidth(1280);
    const here = () => root.ownerDocument.activeElement as HTMLElement;
    opens();
    view.acquire();
    receive(granted);
    same(here(), root.querySelector('h2'), 'control came: the name of the terminal waits for its screen');
    if (elsewhere) here().blur();
    receive(kept(1, 40));
    assert.equal(surfaces[0].focusCount, elsewhere ? 0 : 1, String(elsewhere));
    if (elsewhere) same(here(), root.ownerDocument.body, 'nor do its lines take the focus');
    t.mock.timers.reset();
  }
});

test('a workstation that does not say where the output of now begins is not waited for, and the page says that its lines can be old', (t) => {
  for (const latestSeq of [undefined, null, NaN, '40', 40.5, -1]) {
    const { receive, opens, status, blank, said } = opening(t);
    opens({ latestSeq });
    assert.deepEqual([status(), said()], [en('control.released'), en('terminal.outputUnmarked')], String(latestSeq));
    receive(kept(1, 1));
    assert.equal(blank(), false);
    t.mock.timers.reset();
  }
});

test('a filled screen recovers without a loss warning and a later real gap still warns', t => {
  const { receive, opens, said, shows } = opening(t);
  opens();
  receive(kept(1, 40), { t: 'term.gap', ch: 2, fromSeq: 41, toSeq: 46, filled: true });
  assert.equal(said(), '');
  opens({ gap: true, latestSeq: 47 });
  receive(kept(47, 47));
  assert.equal(shows(), '47-47 ');
  assert.equal(said(), '');
  receive({ t: 'term.gap', ch: 2, fromSeq: 48, toSeq: 49, filled: false });
  assert.equal(said(), en('terminal.outputLost'));
  opens({ gap: true, latestSeq: 50 });
  assert.equal(said(), en('terminal.outputGap'));
});

test('after a loss at its start, an opening still goes on until the output of now is there', (t) => {
  const { receive, opens, status, blank } = opening(t);
  receive({ t: 'term.gap', ch: 2, fromSeq: 1, toSeq: 30 });
  opens({ gap: true });
  receive(kept(31, 31));
  assert.deepEqual([status(), blank()], [en('terminal.opening'), true], 'the first record that is left is the oldest one');
  receive(kept(32, 40));
  assert.deepEqual([status(), blank()], [en('control.released'), false]);
});

/** Everything here that types in the terminal: its keys, a text of its field, the keyboard and a paste. What it wrote. */
function types({ root, surfaces, sent }: ReturnType<typeof opening>) {
  const [{ callbacks }] = surfaces;
  const from = sent.length;
  const field = root.querySelector('form input') as HTMLInputElement;
  const send = root.querySelector<HTMLButtonElement>('form button')!;
  button(root, '1').click();
  callbacks.key('y');
  callbacks.paste('yes');
  button(root.querySelector<HTMLElement>(`[role="group"][aria-label="${en('terminal.pasteTitle')}"]`)!, en('confirmation.confirm')).click();
  field.value = 'Yes';
  send.click();
  return sent.slice(from).flatMap((record) => record.t === 'term.in' ? [Buffer.from(record.dataB64, 'base64').toString()] : []);
}

/** Whether the keys are closed, and the button of the field. */
const doors = (root: HTMLElement) => [button(root, '1'), root.querySelector<HTMLButtonElement>('form button')!];
const shut = (root: HTMLElement) => doors(root).map(({ disabled }) => disabled);

test('while an opening shows nothing, nothing can be typed there: control opens the keys with the screen of now', (t) => {
  const page = opening(t);
  const { receive, opens, status, blank, view, root } = page;
  opens();
  view.acquire();
  receive(granted, kept(1, 20));
  assert.deepEqual([types(page), blank()], [[], true], 'a question of another hour can be on its way');
  assert.deepEqual([status(), page.input(), shut(root)], [en('terminal.opening'), false, [true, true]]);
  receive(kept(21, 40));
  assert.deepEqual([status(), blank(), page.input(), shut(root)], [en('control.granted'), false, true, [false, false]]);
  assert.deepEqual(types(page), ['1', 'y', 'yes', 'Yes']);
});

test('a text of the terminal asks for control once the person sees where it goes', (t) => {
  const page = opening(t);
  const { opens, receive, root, sent } = page;
  const asked = () => sent.filter((record) => record.t === 'term.ctl').length;
  opens();
  types(page);
  const words = doors(root)[1].textContent;
  assert.deepEqual([asked(), shut(root), words], [0, [true, true], en('terminal.takeSend')]);
  receive(kept(1, 40));
  assert.deepEqual([shut(root), doors(root)[1].textContent], [[true, false], words], 'other words would move the keys when the screen comes');
  types(page);
  assert.equal(asked(), 1);
  receive(granted);
  assert.deepEqual(sent.flatMap((record) => record.t === 'term.in' ? [Buffer.from(record.dataB64, 'base64').toString()] : []), ['Yes']);
});

test('who has control and asks to see an opening before its end types nothing there until the output of now', (t) => {
  const page = opening(t);
  const { receive, opens, status, blank, far, view, root, lasts, surfaces, window } = page;
  window.happyDOM.setInnerWidth(1280);
  opens();
  view.acquire();
  receive(granted, kept(1, 20));
  lasts();
  button(root, en('terminal.pastShow')).focus();
  button(root, en('terminal.pastShow')).click();
  assert.deepEqual(types(page), [], 'one of these lines can be a question of another hour');
  assert.deepEqual([page.input(), shut(root), surfaces[0].focusCount], [false, [true, true], 0]);
  assert.deepEqual([status(), blank(), far()], [en('terminal.opening'), false, en('terminal.pastSeen', 50)]);
  view.suspend();
  assert.deepEqual([blank(), far()], [false, en('terminal.pastSeen', 50)], 'nor are they the ones of now during a cut');
  view.resume();
  view.served();
  opens();
  receive({ t: 'term.in.synced', ch: 2, sid: address.sid, epoch: 1, syncedThroughInSeq: 0, evicted: false }, kept(21, 39));
  assert.deepEqual([types(page), far()], [[], en('terminal.pastSeen', 97)]);
  root.querySelector<HTMLElement>('#terminal-output')!.focus();
  receive(kept(40, 40));
  assert.deepEqual([status(), far(), page.input(), shut(root)], [en('control.granted'), undefined, true, [false, false]]);
  assert.equal(surfaces[0].focusCount, 1, 'who was on its lines has the keyboard');
  assert.deepEqual(types(page), ['1', 'y', 'yes', 'Yes']);
});

test('whatever came of an opening, and whether the person looks at it or not, what closes its keys ends by itself', (t) => {
  // Nothing at all, some records, then all of them but the end of the last one.
  for (const came of [[], [kept(1, 20)], [kept(1, 39), kept(40, 40, { segLast: false })]]) for (const looks of [false, true]) {
    const page = opening(t);
    const { receive, opens, status, far, view, root, lasts, said } = page;
    opens();
    view.acquire();
    receive(granted, ...came);
    lasts();
    if (looks) button(root, en('terminal.pastShow')).click();
    lasts(SILENT_MS - LATE_MS - 1);
    assert.deepEqual([types(page), shut(root)], [[], [true, true]]);
    lasts(1);
    assert.deepEqual([status(), far(), said(), shut(root)], [en('control.granted'), undefined, en('terminal.outputPartial'), [false, false]]);
    assert.deepEqual(types(page), ['1', 'y', 'yes', 'Yes'], `${came.length} records, ${looks}`);
    t.mock.timers.reset();
  }
});

test('an opening whose last record never ends shows what came once nothing more comes, and says that its end can be missing', (t) => {
  const page = opening(t);
  const { receive, opens, status, blank, far, lasts, said, view, shows } = page;
  opens();
  view.acquire();
  receive(granted, kept(1, 20));
  lasts(SILENT_MS - 1);
  // The end of this one is lost, and the program waits at its prompt.
  receive(kept(21, 39), kept(40, 40, { segLast: false }));
  lasts(SILENT_MS - 1);
  assert.deepEqual([blank(), said()], [true, ''], 'it is not over while something comes');
  lasts(1);
  assert.deepEqual([status(), blank(), far(), said()], [en('control.granted'), false, undefined, en('terminal.outputPartial')]);
  assert.deepEqual(types(page), ['1', 'y', 'yes', 'Yes'], 'the person sees where, and knows what can be missing');
  receive(kept(40, 40, { seg: 1 }));
  assert.deepEqual([said(), shows()], ['', '1-20 21-39 40-40 40-40 '], 'its end came after all');
});

test('who looks at an opening before its end is told too that its end can be missing', (t) => {
  const { receive, opens, status, lasts, said, root } = opening(t);
  opens();
  receive(kept(1, 39));
  lasts();
  button(root, en('terminal.pastShow')).click();
  lasts(SILENT_MS);
  assert.deepEqual([status(), said()], [en('control.released'), en('terminal.outputPartial')]);
});

test('a cut gives no opening up: the rest can come after it', (t) => {
  const { receive, opens, status, blank, lasts, said, view } = opening(t);
  opens();
  receive(kept(1, 20));
  view.suspend();
  lasts(3 * SILENT_MS);
  assert.deepEqual([status(), blank(), said()], [en('terminal.resuming'), true, '']);
  view.resume();
  view.served();
  opens();
  lasts(SILENT_MS - 1);
  assert.deepEqual([status(), blank(), said()], [en('terminal.opening'), true, '']);
  view.hold();
  opens();
  lasts(2 * SILENT_MS);
  assert.deepEqual([blank(), said()], [true, ''], 'nor while the list has not named the session again');
  view.back();
  lasts(SILENT_MS);
  assert.deepEqual([status(), blank(), said()], [en('control.released'), false, en('terminal.outputPartial')]);
});

test('a loss that takes the last record too leaves nothing to wait for: the terminal is open, and says what it lost', (t) => {
  const page = opening(t);
  const { receive, opens, status, blank, said, view, root } = page;
  opens();
  receive(kept(1, 39), { t: 'term.gap', ch: 2, fromSeq: 40, toSeq: 40 });
  opens({ gap: true });
  assert.deepEqual([status(), said(), button(root, en('control.take')).disabled], [en('control.released'), en('terminal.outputGap'), false]);
  assert.equal(blank(), false, 'an empty terminal is what there is to see');
  view.acquire();
  receive(granted);
  assert.deepEqual([status(), blank()], [en('control.granted'), false]);
  assert.deepEqual(types(page), ['1', 'y', 'yes', 'Yes']);
  receive(kept(41, 41, { segLast: false }));
  assert.equal(page.shows(), '41-41 ', 'what the program writes from now on shows as it comes');
});

test('the terminal says nothing by itself to its program before the output of now is there', (t) => {
  const writes: Written[] = [];
  const { receive, opens, view, typed } = opening(t, 40, writes);
  opens();
  view.acquire();
  // The end of the last old record is lost: the opening goes on up to the end of the first new one.
  receive(granted, kept(1, 39), kept(40, 40, { segLast: false }), kept(41, 41), kept(42, 42));
  // In each of them, the program asks the terminal whether it is there.
  const answers = writes.map(({ reply, done }) => { reply?.('\x1b[0n'); done(); return typed().length; });
  assert.deepEqual(answers, [0, 0, 0, 1]);
});

test('a text of the conversation does not wait for the lines of a terminal that nobody looks at, and answers nothing that Claude asks meanwhile', (t) => {
  for (const asks of [false, true]) {
    const all: string[] = [];
    const { receive, opens, blank, view, typed, applied } = opening(t, 40, undefined, { questions: () => ({ shown: [], all, coming: false, cut: false }) });
    const left: string[] = [];
    opens();
    view.withControl(() => { view.submit('Now the month', (outcome) => left.push(outcome)); }, () => left.push('dropped'));
    assert.equal(view.snapshot().send, 'asking');
    receive(granted);
    assert.deepEqual([blank(), view.snapshot().writable, left, typed()], [true, true, [], ['Now the month']]);
    if (asks) all.push('Do you want to save it?');
    applied(1);
    if (!asks) applied(2);
    assert.deepEqual([blank(), left, typed().slice(1)], [true, [asks ? 'uncertain' : 'sent'], asks ? [] : ['\r']], 'its return would answer');
    t.mock.timers.reset();
  }
});

test('what the conversation sends too early for the workstation closes its way as a key does, until the output of now is there: when it never comes, the page leaves a way out', (t) => {
  for (const asks of ['a text', 'a stop']) for (const comes of [true, false]) {
    const { receive, opens, view, typed, lasts, status, said, root } = opening(t);
    const left: string[] = [];
    const done = (outcome: string) => { left.push(outcome); };
    const send = () => asks === 'a stop' ? view.interrupt(done) : view.submit('Now the month', done);
    opens();
    view.acquire();
    receive(granted, kept(1, 20));
    assert.equal(send(), true);
    receive({ t: 'term.in.ack', ch: 2, inSeq: 1, result: 'refused', reason: 'channel-not-ready' }, kept(21, 30));
    assert.deepEqual([send(), view.snapshot().writable, left, typed().length], [false, false, ['refused'], 1], asks);
    if (comes) receive(kept(31, 40)); else lasts(SILENT_MS);
    assert.deepEqual([send(), view.snapshot().writable, typed().length], comes ? [true, true, 2] : [false, false, 1], asks);
    if (!comes) {
      assert.deepEqual([status(), said(), button(root, en('terminal.retry')).hidden], [en('terminal.behindKeys'), en('terminal.outputPartial'), false]);
    }
    t.mock.timers.reset();
  }
});

test('a stop goes through while an opening goes on, from the conversation and from the terminal', async (t) => {
  const stopped: string[] = [];
  const page = opening(t, 40, undefined, { stopIfIncarnation: async ({ sid }) => { stopped.push(sid); return 'stopped'; } });
  const { receive, opens, view, root, typed, applied, status } = page;
  const left: string[] = [];
  opens();
  view.withControl(() => { view.interrupt((outcome) => left.push(outcome)); }, () => left.push('dropped'));
  receive(granted, kept(1, 20));
  applied(1);
  applied(2);
  assert.deepEqual([types(page), typed(), left], [[], [' \x1b', '\x7f'], ['sent']]);
  button(root, en('terminal.stop')).click();
  button(root.querySelector<HTMLElement>(`[role="group"][aria-label="${en('terminal.stopLabel')}"]`)!, en('confirmation.confirm')).click();
  assert.deepEqual([stopped, status()], [[address.sid], en('terminal.opening')]);
});

test('a cut during an opening says the cut alone, then the opening goes on from where it was', (t) => {
  const { receive, opens, status, blank, far, lasts, view } = opening(t);
  opens();
  receive(kept(1, 20));
  lasts();
  assert.equal(far(), en('terminal.past', 50));
  view.suspend();
  assert.deepEqual([status(), far(), blank()], [en('terminal.resuming'), undefined, true]);
  view.resume();
  view.served();
  opens({ latestSeq: 80 });
  receive(kept(21, 60));
  assert.deepEqual([status(), blank()], [en('terminal.opening'), true], 'the program went on meanwhile');
  lasts();
  assert.equal(far(), en('terminal.past', 75));
  receive(kept(61, 80));
  assert.deepEqual([status(), blank(), far()], [en('control.released'), false, undefined]);
});

test('a session that ends during its opening shows what came of it, and one that is withdrawn shows nothing', (t) => {
  for (const reason of [undefined, 'opt-out']) {
    const { opens, receive, status, blank, far, lasts } = opening(t);
    opens();
    receive(kept(1, 20));
    lasts();
    receive({ ...address, t: 'term.exit', reason });
    assert.deepEqual([status(), blank(), far()], [en(reason ? 'terminal.optOut' : 'terminal.ended'), !!reason, undefined]);
    t.mock.timers.reset();
  }
});

test('what comes last is on its way to the terminal when the session ends: it shows, unless the session is withdrawn', (t) => {
  for (const last of [kept(1, 40), kept(1, 1, { segLast: false })]) for (const reason of [undefined, 'opt-out']) {
    const writes: Written[] = [];
    const { opens, receive, blank } = opening(t, 40, writes);
    opens();
    receive(last, { ...address, t: 'term.exit', reason });
    writes.forEach(({ done }) => done());
    assert.equal(blank(), !!reason);
    t.mock.timers.reset();
  }
});

test('a cut takes nothing off a screen that is there: what came meanwhile is written on it', (t) => {
  const { receive, opens, status, blank, view, shows } = opening(t, 0);
  const seen = () => [status(), blank(), shows()];
  opens();
  assert.deepEqual(seen(), [en('control.released'), true, ''], 'a program that has written nothing is open at once');
  receive(kept(1, 1));
  view.suspend();
  assert.deepEqual(seen(), [en('terminal.resuming'), false, '1-1 ']);
  view.resume();
  view.served();
  opens({ latestSeq: 9 });
  assert.deepEqual(seen(), [en('control.released'), false, '1-1 ']);
  for (let at = 2; at <= 9; at++) {
    receive(kept(at, at));
    assert.deepEqual([blank(), shows().endsWith(`${at}-${at} `)], [false, true], 'each one shows as it comes');
  }
  assert.equal(shows(), '1-1 2-2 3-3 4-4 5-5 6-6 7-7 8-8 9-9 ');
});
