// The workstation sends again all the output that it kept, then the one of now: an opening ends with the second.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { BrowserFrame, BrowserRecord } from '../src/broker/protocol.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import type { MessageKey } from '../src/ui/i18n/messages.ts';
import { LATE_MS, SILENT_MS } from '../src/ui/terminal/opening.ts';
import { openTerminal } from '../src/ui/terminal/view.ts';
import { address, browserFixture, button, opened } from './fixtures/ui/browser.ts';

const en = (key: MessageKey, percent?: number) => messages[key].en.replace('{percent}', String(percent));
/** The records from one number to another, in one: the site brings several at once. */
const kept = (firstSeq: number, lastSeq: number, more: object = {}) =>
  ({ ...address, t: 'term.out', firstSeq, lastSeq, seg: 0, segLast: true, dataB64: btoa(`${firstSeq}-${lastSeq} `), ...more });
const granted = { ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 };

/** A terminal that opens on a program that has written forty records. With `writes`, what comes is on it once the test says so. */
function opening(t: TestContext, latestSeq = 40, writes?: (() => void)[]) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = browserFixture();
  const sent: BrowserRecord[] = [];
  let input = false;
  const view = openTerminal(f.root, {
    ...address, nodeId: 'desk', title: () => 'Work', close() {}, nextChannel: () => 3,
    terminal: (host, callbacks) => Object.assign(f.terminal(host, callbacks), { setInputEnabled(on: boolean) { input = on; } }, writes && {
      write(_bytes: Uint8Array, _reply: unknown, done: () => void) { writes.push(done); },
    }),
    send(record) { sent.push(record); return true; },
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
  assert.deepEqual([blank(), far(), status()], [false, undefined, en('terminal.opening')], 'these lines are not the ones of now yet');
  receive(kept(91, 139));
  assert.equal(status(), en('terminal.opening'));
  receive(kept(140, 141));
  assert.deepEqual([status(), blank()], [en('control.released'), false]);
});

test('an opening where nothing comes is not silent either', (t) => {
  const { opens, far, lasts, root, blank } = opening(t);
  opens();
  lasts();
  assert.equal(far(), en('terminal.past', 0));
  button(root, en('terminal.pastShow')).click();
  assert.deepEqual([far(), blank()], [undefined, false]);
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
  button(root, en('terminal.pasteSend')).click();
  field.value = 'Yes';
  send.click();
  return sent.slice(from).flatMap((record) => record.t === 'term.in' ? [Buffer.from(record.dataB64, 'base64').toString()] : []);
}

/** Whether the keys are closed, and the button of the field. */
const shut = (root: HTMLElement) => [button(root, '1'), root.querySelector<HTMLButtonElement>('form button')!].map(({ disabled }) => disabled);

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
  assert.deepEqual([asked(), shut(root)], [0, [true, true]]);
  receive(kept(1, 40));
  types(page);
  assert.equal(asked(), 1);
  receive(granted);
  assert.deepEqual(sent.flatMap((record) => record.t === 'term.in' ? [Buffer.from(record.dataB64, 'base64').toString()] : []), ['Yes']);
});

test('who has control and asks to see an opening before its end can type there', (t) => {
  const page = opening(t);
  const { receive, opens, status, blank, view, root, lasts } = page;
  opens();
  view.acquire();
  receive(granted, kept(1, 20));
  lasts();
  button(root, en('terminal.pastShow')).click();
  assert.deepEqual([status(), blank(), page.input()], [en('terminal.opening'), false, true], 'the page still says that these lines are not the ones of now');
  assert.deepEqual(types(page), ['1', 'y', 'yes', 'Yes']);
  receive(kept(21, 40));
  assert.equal(status(), en('control.granted'));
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
  assert.deepEqual([status(), blank(), said()], [en('terminal.offline'), true, '']);
  view.resume();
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
  view.acquire();
  receive(granted);
  assert.deepEqual([status(), blank()], [en('control.granted'), false]);
  assert.deepEqual(types(page), ['1', 'y', 'yes', 'Yes']);
  receive(kept(41, 41, { segLast: false }));
  assert.equal(page.shows(), '41-41 ', 'what the program writes from now on shows as it comes');
});

test('a text of the conversation does not wait for the lines of a terminal that nobody looks at', (t) => {
  const { receive, opens, blank, view, sent } = opening(t);
  const left: string[] = [];
  opens();
  view.withControl(() => { view.submit('Now the month', (outcome) => left.push(outcome)); }, () => left.push('dropped'));
  assert.equal(view.snapshot().send, 'asking');
  receive(granted);
  assert.deepEqual([blank(), view.snapshot().writable, left], [true, true, []]);
  assert.deepEqual(sent.flatMap((record) => record.t === 'term.in' ? [Buffer.from(record.dataB64, 'base64').toString()] : []), ['Now the month']);
});

test('a cut during an opening says the cut alone, then the opening goes on from where it was', (t) => {
  const { receive, opens, status, blank, far, lasts, view } = opening(t);
  opens();
  receive(kept(1, 20));
  lasts();
  assert.equal(far(), en('terminal.past', 50));
  view.suspend();
  assert.deepEqual([status(), far(), blank()], [en('terminal.offline'), undefined, true]);
  view.resume();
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
  for (const reason of [undefined, 'opt-out']) {
    const writes: (() => void)[] = [];
    const { opens, receive, blank } = opening(t, 40, writes);
    opens();
    receive(kept(1, 40), { ...address, t: 'term.exit', reason });
    writes.forEach((done) => done());
    assert.equal(blank(), !!reason);
    t.mock.timers.reset();
  }
});

test('a cut takes nothing off a screen that is there: what came meanwhile is written on it', (t) => {
  const { receive, opens, status, blank, view } = opening(t, 0);
  opens();
  assert.deepEqual([status(), blank()], [en('control.released'), true], 'a program that has written nothing is open at once');
  receive(kept(1, 1));
  view.suspend();
  view.resume();
  opens({ latestSeq: 9 });
  assert.deepEqual([status(), blank()], [en('control.released'), false]);
});
