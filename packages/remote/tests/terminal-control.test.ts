import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { BrowserFrame, BrowserRecord } from '../src/broker/protocol.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import type { MessageKey } from '../src/ui/i18n/messages.ts';
import { openTerminal } from '../src/ui/terminal/view.ts';
import { address, browserFixture, button, opened } from './fixtures/ui/browser.ts';

const says = (key: MessageKey) => messages[key].en;
const control = (state: string, epoch?: number) => ({ ...address, t: 'term.ctl.state', state, ...(epoch && { epoch }) });
const out = (seq: number, more: object = {}) => ({ ...address, t: 'term.out', firstSeq: seq, lastSeq: seq, seg: 0, segLast: true, dataB64: btoa('x'), ...more });
const synced = (through: number, evicted = false) => ({ ...address, t: 'term.in.synced', epoch: 1, syncedThroughInSeq: through, evicted });
const ack = (inSeq: number, result = 'applied') => ({ t: 'term.in.ack', ch: 2, inSeq, result });

/** A terminal under control. After each event, what it says of the control is true. */
function terminal(t: TestContext) {
  const f = browserFixture();
  const sent: BrowserRecord[] = [];
  const view = openTerminal(f.root, {
    ...address, nodeId: 'desk', title: () => 'Work', close() {}, nextChannel: () => 3, terminal: f.terminal,
    send(record) { sent.push(record); return true; },
  });
  t.after(async () => { view.dispose(); await f.window.happyDOM.close(); });
  const status = () => f.root.querySelector('[role="status"]')!.textContent;
  const after = (run: () => void) => {
    run();
    if (status() === says('control.granted')) assert.equal(view.snapshot().writable, true, 'a key would arrive');
  };
  const receive = (...frames: object[]) => {
    for (const frame of frames) after(() => view.receive({ ...frame, v: 1, s: 1 } as unknown as BrowserFrame));
  };
  const type = (data: string) => f.surfaces[0].callbacks.key(data);
  const typed = () => sent.filter((record) => record.t === 'term.in').map(({ inSeq, dataB64 }) => [inSeq, atob(dataB64)]);
  view.start();
  receive(opened);
  view.acquire();
  receive(control('granted', 1));
  assert.equal(status(), says('control.granted'));
  return { ...f, view, status, after, receive, type, typed, asked: () => sent.filter((record) => record.t === 'term.ctl').length };
}

test('should open the typing again in one tap, once the person has looked at the terminal', (t) => {
  const { receive, status, type, typed, asked, root, view } = terminal(t);
  type('a');
  receive(opened, synced(0));
  assert.deepEqual([status(), view.snapshot().writable], [says('control.unsure'), false]);
  type('b');
  assert.equal(button(root, 'Send').disabled, true, 'what may have arrived is not sent twice by mistake');
  const requests = asked();
  button(root, says('control.checked')).click();
  assert.deepEqual([status(), asked()], [says('control.granted'), requests], 'the control never went');
  assert.equal(root.textContent!.includes(says('terminal.inputUncertain')), false);
  type('c');
  assert.deepEqual(typed(), [[1, 'a'], [1, 'c']], 'nothing goes twice, and the numbers follow the ones of the site');
  receive(ack(1, 'uncertain'), control('released', 1));
  assert.deepEqual([status(), button(root, says('control.checked')).disabled], [says('control.unsure'), false]);
  button(root, says('control.checked')).click();
  receive(control('granted', 2));
  assert.equal(status(), says('control.granted'));
});

test('should never say that the person has control while the typing is closed', (t) => {
  const { receive, after, status, view, type } = terminal(t);
  receive({ t: 'term.gap', ch: 2, fromSeq: 2, toSeq: 8 });
  assert.equal(status(), says('terminal.resuming'));
  receive({ ...opened, gap: true }, out(9), opened, synced(0), out(10));
  assert.equal(status(), says('control.granted'));
  after(() => view.hold());
  receive(opened, synced(0));
  after(() => view.back());
  assert.equal(status(), says('control.granted'));
  after(() => view.suspend());
  after(() => { view.resume(); view.served(); });
  receive(opened);
  assert.equal(status(), says('terminal.inputChecking'));
  receive(synced(0));
  type('a');
  receive(ack(1, 'uncertain'));
  assert.equal(status(), says('control.unsure'));
});

test('a text sent while the whole screen comes again never leaves by itself later: the person has not seen it', (t) => {
  const { receive, root, typed, view } = terminal(t);
  const field = root.querySelector<HTMLInputElement>('form input')!;
  const send = root.querySelector<HTMLButtonElement>('form button')!;
  const names: unknown[] = [];
  const press = () => { names.push(send.disabled, send.textContent); send.click(); };
  field.value = 'yes';
  receive({ t: 'term.gap', ch: 2, fromSeq: 2, toSeq: 8 }, { ...opened, gap: true, latestSeq: 9 });
  press();
  receive(out(9));
  assert.deepEqual([typed(), field.value], [[], 'yes']);

  // The page itself was cut. The site can check the last keys after the screen is there.
  view.suspend();
  view.resume();
  view.served();
  receive({ ...opened, gap: true, latestSeq: 20 });
  press();
  receive(out(20), synced(0));
  assert.deepEqual([typed(), field.value], [[], 'yes']);
  assert.deepEqual(names, [true, says('terminal.send'), true, says('terminal.send')], 'control is there: nothing offers to take it');
  send.click();
  assert.deepEqual(typed(), [[1, 'yes']], 'the screen is there: the person knows what they send it to');
});

test('should lead back to the last line who reads above it, and say that something came there', (t) => {
  const { receive, root, surfaces: [surface], type } = terminal(t);
  const end = root.querySelector<HTMLButtonElement>('.remote-screen-end')!;
  const shown = () => end.hidden ? '' : end.textContent;
  const read = (atEnd: boolean) => { Object.assign(surface, { atEnd }); surface.callbacks.scrolled(); };
  Object.assign(surface, { toEnd: () => read(true) });
  receive(out(2));
  assert.equal(shown(), '', 'the last line is on screen');
  read(false);
  assert.equal(shown(), says('terminal.toEnd'));
  receive(out(3));
  assert.equal(shown(), says('terminal.newOutput'));
  end.click();
  assert.equal(shown(), '');
  read(false);
  assert.equal(shown(), says('terminal.toEnd'), 'what came was read');
  type('a');
  assert.equal(shown(), '', 'who writes reads the answer');
});

test('should bring the place of the next letter in sight once the program has drawn what a person wrote, unless they move the lines', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const { receive, root, window, surfaces: [surface], type } = terminal(t);
  let moves = 0;
  Object.assign(surface, { toColumn() { moves++; } });
  let seq = 1;
  /** How many times the lines went sideways to the cursor, while the program draws this many times, with this long after each one. */
  const during = (times: number, pause: number) => {
    const before = moves;
    for (let at = 0; at < times; at++) { receive(out(++seq)); t.mock.timers.tick(pause); }
    return moves - before;
  };
  assert.equal(during(1, 1_000), 0, 'nobody wrote');
  type('a long line, said at once');
  assert.deepEqual([during(3, 20), during(1, 100)], [0, 1], 'between two steps of a drawing the cursor can be anywhere');
  assert.equal(during(1, 1_000), 1);
  assert.equal(during(1, 1_000), 0, 'what comes a second later is not for what the person wrote');
  type('b');
  assert.equal(during(100, 20), 1, 'a program that never rests makes nobody wait for more than a second');
  for (const sign of ['wheel', 'pointercancel']) {
    type('c');
    receive(out(++seq));
    root.querySelector('#terminal-output')!.dispatchEvent(new window.Event(sign, { bubbles: true }) as unknown as Event);
    assert.equal(during(1, 1_000), 0, 'the lines stay where a finger has put them: ' + sign);
  }
});

test('should say nothing of the control that a cut ended, unless the last message can be missing, and offer to take it again', (t) => {
  const { receive, status, view, root, type } = terminal(t);
  const cut = (...said: object[]) => {
    view.hold();
    const before = status();
    receive(...said);
    assert.equal(status(), before, 'the sentence of the cut stays');
    view.back();
    receive(opened);
  };
  type('a');
  cut(ack(1, 'refused'), control('lost-link', 1));
  assert.deepEqual([status(), button(root, says('control.takeAgain')).disabled], [says('control.released'), false]);
  button(root, says('control.takeAgain')).click();
  receive(control('granted', 2));
  type('b');
  cut(control('lost-link', 2));
  assert.deepEqual([status(), button(root, says('control.checked')).disabled], [says('control.unsure'), false], 'nothing says that it arrived');
  button(root, says('control.checked')).click();
  receive(control('granted', 3));
  cut(control('lost-link', 3));
  assert.equal(status(), says('control.released'), 'the person has looked');
  button(root, says('control.takeAgain')).click();
  receive(control('granted', 4));
  button(root, says('control.release')).click();
  receive(control('released', 4));
  assert.deepEqual([status(), button(root, says('control.take')).disabled], [says('control.released'), false], 'who gives it back knows why');
});

test('should say after a cut that the site still keeps the control of this page, as long as it can', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { receive, status, view, asked } = terminal(t);
  const refused = () => { view.acquire(); receive(control('refused-held')); return status(); };
  const cut = (...said: object[]) => { view.suspend(); view.resume(); view.served(); receive(opened, ...said); };
  cut(control('released', 1));
  const before = asked();
  view.acquire();
  assert.equal(asked(), before, 'the site would not answer yet');
  receive({ ...synced(0), epoch: 2 }, { ...control('released', 2), syncEnded: true });
  assert.equal(asked(), before, 'an answer for another epoch cannot send the request');
  receive(synced(0));
  assert.equal(asked(), before + 1);
  receive(control('refused-held'));
  assert.equal(status(), says('control.refused-kept'));
  assert.equal(asked(), before + 1, 'a request leaves once');
  cut();
  assert.equal(refused(), says('control.refused-kept'), 'a second cut changes nothing');
  t.mock.timers.tick(30_000);
  assert.equal(refused(), says('control.refused-held'), 'another page has it by now');
  view.acquire();
  receive(control('granted', 2));
  cut(control('lost-link', 2), { ...synced(0), epoch: 2 });
  assert.equal(refused(), says('control.refused-held'), 'it ended during the cut');
});

test('should hold a request for control until the site answers one, whatever comes meanwhile', (t) => {
  const { receive, view, asked } = terminal(t);
  view.suspend();
  view.resume();
  view.served();
  receive(opened, control('released', 1));
  const before = asked();
  // The workstation has not confirmed the last keys yet: some output is lost, then its link is cut.
  receive({ t: 'term.gap', ch: 2, fromSeq: 1, toSeq: 8 }, { ...opened, gap: true }, out(9));
  view.hold();
  receive(opened);
  view.back();
  view.acquire();
  assert.equal(asked(), before);
  receive(synced(0));
  assert.equal(asked(), before + 1);
});

test('should tell a gesture that another one took its place, and nothing to the same one made again', (t) => {
  const { view, receive } = terminal(t);
  receive(control('released', 1));
  const said: string[] = [];
  const [run, first, second] = ['run', 'first', 'second'].map((word) => () => { said.push(word); });
  view.withControl(run, first);
  view.withControl(run, first);
  assert.deepEqual(said, []);
  view.withControl(run, second);
  assert.deepEqual(said, ['first']);
  receive(control('granted', 2));
  assert.deepEqual(said, ['first', 'run']);
});
