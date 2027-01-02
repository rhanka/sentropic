import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { BrowserFrame, BrowserRecord } from '../src/broker/protocol.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import type { MessageKey } from '../src/ui/i18n/messages.ts';
import { RETURN_PAUSE_MS } from '../src/ui/terminal/submission.ts';
import { OPEN_TIMEOUT_MS, openTerminal } from '../src/ui/terminal/view.ts';
import { address, browserFixture, button, opened } from './fixtures/ui/browser.ts';

const says = (key: MessageKey) => messages[key].en;
const control = (state: string, epoch?: number) => ({ ...address, t: 'term.ctl.state', state, ...(epoch && { epoch }) });
const out = (seq: number, more: object = {}) => ({ ...address, t: 'term.out', firstSeq: seq, lastSeq: seq, seg: 0, segLast: true, dataB64: btoa('x'), ...more });
const synced = (through: number, evicted = false) => ({ ...address, t: 'term.in.synced', epoch: 1, syncedThroughInSeq: through, evicted });
const ack = (inSeq: number, result = 'applied', reason?: string) => ({ t: 'term.in.ack', ch: 2, inSeq, result, reason });
/** The workstation repairs the terminal: the key is lost, its number is not. */
const missed = (inSeq: number) => ack(inSeq, 'refused', 'channel-not-ready');
/** The records up to this one are lost: the terminal opens again, and its whole screen comes in the next record. */
const repair = (through: number) => [{ t: 'term.gap', ch: 2, fromSeq: through, toSeq: through }, { ...opened, gap: true, latestSeq: through + 1 }];

/** A terminal under control. After each event, what it says of the control is true. */
function terminal(t: TestContext, more: Partial<Parameters<typeof openTerminal>[1]> = {}) {
  const f = browserFixture();
  const sent: BrowserRecord[] = [];
  const view = openTerminal(f.root, {
    ...address, nodeId: 'desk', title: () => 'Work', close() {}, nextChannel: () => 3, terminal: f.terminal,
    send(record) { sent.push(record); return true; }, ...more,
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
  return {
    ...f, view, sent, status, after, receive, type, typed, asked: () => sent.filter((record) => record.t === 'term.ctl').length,
    said: (...keys: MessageKey[]) => keys.map((key) => f.root.textContent!.includes(says(key))),
  };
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

test('its status is at rest while it only says who has control, and each way out that only the bar gives is marked', (t) => {
  const { receive, view, root } = terminal(t);
  const marked = () => [...root.querySelectorAll<HTMLButtonElement>('button.remote-way')].filter((way) => !way.hidden).map((way) => way.textContent);
  const now = () => [view.snapshot().resting, ...marked()];
  assert.deepEqual(now(), [true], 'the person has control');
  receive({ t: 'term.gap', ch: 2, fromSeq: 2, toSeq: 8 });
  assert.deepEqual(now(), [false], 'a repair goes on by itself');
  receive({ ...opened, gap: true }, out(9), opened, synced(0, true));
  assert.deepEqual(now(), [false, says('control.checked')], 'a doubt closes the field until the person has looked');
  button(root, says('control.checked')).click();
  for (const state of ['released', 'taken-back', 'idle-released', 'lease-expired', 'clock-jump']) {
    receive(control(state, 1));
    assert.deepEqual(now(), [true], state);
    view.acquire();
    assert.deepEqual(now(), [false], 'control is asked for');
    receive(control('granted', 1));
  }
  receive(control('released', 1));
  view.acquire();
  receive(control('refused-held'));
  assert.deepEqual(now(), [false], 'who has it is news');
  receive({ t: 'err', ch: 2, code: 'capacity', retryable: true });
  assert.deepEqual(now(), [false, says('refused.toList'), says('terminal.retry')]);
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

test('during a repair of the terminal a Ctrl-C goes through, and nothing else that would reach the program', (t) => {
  const { receive, root, window, view, type, typed, sent, surfaces: [surface] } = terminal(t);
  let drawn = () => {};
  Object.assign(surface, { write(_bytes: Uint8Array, _reply: unknown, done: () => void) { drawn = done; } });
  const keys = () => [...root.querySelectorAll<HTMLButtonElement>('.st-filterBar[role=group] button')];
  const open = () => keys().filter((key) => !key.disabled).map((key) => key.textContent);
  const part = { ...out(9), segLast: false, dataB64: btoa('x'.repeat(16_384)) };
  const all = open();
  assert.equal(all.length, 11);
  receive(repair(8)[0]);
  type('\x03');
  assert.deepEqual([open(), typed()], [[], []], 'the site takes no key before the terminal is open again, nor its number');
  const steps: Record<string, object[]> = {
    'the terminal is open again': [repair(8)[1]],
    'its screen comes in parts': [part],
    'the page draws it': [{ ...part, seg: 1, segLast: true, dataB64: btoa('x') }],
    'more is lost meanwhile': repair(20),
  };
  for (const [name, frames] of Object.entries(steps)) {
    receive(...frames);
    const before = typed().length;
    assert.deepEqual([open(), view.snapshot().writable], [['Ctrl-C'], false], name);
    for (const data of ['a', '\r', '\x1b', '\x03\x03', 'a\x03']) type(data);
    surface.callbacks.paste('b');
    assert.deepEqual([view.submit('c', () => {}), view.interrupt(() => {})], [false, false], name);
    for (const key of keys()) key.dispatchEvent(new window.MouseEvent('click', { bubbles: true }) as unknown as Event);
    type('\x03');
    assert.deepEqual(typed().slice(before), [[before + 1, '\x03'], [before + 2, '\x03']], name + ': its button, then its key');
  }
  assert.deepEqual([...new Set(sent.map((record) => record.t === 'term.in' && record.origin + ' ' + record.dataB64))], [false, 'user Aw==']);
  receive(out(21));
  drawn();
  assert.deepEqual([open(), view.snapshot().writable], [all, true]);
});

test('a workstation that refuses the Ctrl-C of a repair takes this key alone away: control stays, and so does the link', (t) => {
  const { receive, type, typed, sent, status, said } = terminal(t);
  const others = () => sent.filter(({ t: kind }) => kind !== 'credit' && kind !== 'term.in').length;
  const before = others();
  // It can close its keys a few seconds before this page hears of what is lost.
  type('\x03');
  receive(...repair(8), missed(1));
  type('\x03');
  assert.deepEqual(said('terminal.interruptRefused'), [false], 'the words were about the one before');
  receive(missed(2));
  assert.deepEqual([said('terminal.interruptRefused'), status()], [[true], says('terminal.resuming')]);
  receive(out(9));
  assert.deepEqual([status(), others()], [says('control.granted'), before], 'nothing is given back nor opened again');
  type('\r');
  assert.deepEqual([typed().at(-1), said('terminal.interruptRefused')], [[3, '\r'], [false]]);
});

test('an endless scroll takes no key but a Ctrl-C, which goes without taking control again', (t) => {
  const { receive, type, typed, sent, status, said, view } = terminal(t);
  const others = () => sent.filter(({ t: kind }) => kind !== 'credit' && kind !== 'term.in').length;
  const before = others();
  // The workstation closes its keys at the first loss, and tells it only once the program is quiet.
  for (const data of 'ls') type(data);
  receive(missed(1), missed(2));
  assert.deepEqual([status(), view.snapshot().writable, said('terminal.inputMissed', 'terminal.inputRefused')],
    [says('terminal.resuming'), false, [true, false]]);
  type('\r');
  assert.deepEqual(typed(), [[1, 'l'], [2, 's']], 'the end of a line does not go without its beginning');
  type('\x03');
  assert.deepEqual([typed().at(-1), said('terminal.inputMissed')], [[3, '\x03'], [false]]);
  receive(ack(3), ...repair(8), out(9));
  type('p');
  assert.deepEqual([typed().at(-1), status(), others()], [[4, 'p'], says('control.granted'), before], 'nothing is given back nor asked for again');
});

test('a key that a repair took is told until its line is over, and closes nothing once the screen is there', (t) => {
  const { receive, type, typed, status, said } = terminal(t);
  type('l');
  receive(...repair(8), out(9), missed(1));
  assert.deepEqual([status(), said('terminal.inputMissed')], [says('control.granted'), [true]]);
  type('s');
  assert.deepEqual([typed().at(-1), said('terminal.inputMissed')], [[2, 's'], [true]], 'the line misses a letter');
  type('\r');
  assert.deepEqual([typed().at(-1), said('terminal.inputMissed')], [[3, '\r'], [false]]);
});

test('the keys that a repair closes before its word open again with its whole screen, and with nothing else: neither what the program writes nor control taken again', (t) => {
  const { receive, root, type, typed, view, status } = terminal(t);
  const open = () => view.snapshot().writable;
  type('a');
  receive(missed(1));
  for (const seq of [1, 2, 3]) {
    receive(out(seq));
    type('b');
    assert.deepEqual([open(), typed().length], [false, 1], 'no output says that the workstation takes a key again');
  }
  receive(...repair(8), { ...out(9), segLast: false, dataB64: btoa('x'.repeat(16_384)) });
  assert.equal(open(), false);
  receive({ ...out(9), seg: 1 });
  assert.equal(open(), true);
  type('b');
  receive(missed(2), out(10));
  assert.equal(open(), false);
  button(root, says('control.release')).click();
  receive(control('released', 1));
  button(root, says('control.take')).click();
  receive(control('granted', 2));
  type('c');
  assert.deepEqual([open(), status(), typed().at(-1)], [false, says('terminal.resuming'), [2, 'b']], 'the workstation would take none');
  receive(...repair(19), out(20));
  assert.deepEqual([open(), status()], [true, says('control.granted')]);
});

/** What a repair can wait for without an end, and what the page then asks of the workstation: the rest of its lines, or all of them. */
const endless: readonly [string, readonly object[], boolean, object][] = [
  ['the program never stops writing, and the workstation says nothing of what is lost', [missed(1)], true, { t: 'resume', afterSeq: 9 }],
  ['the terminal does not open again', [ack(1), repair(8)[0]], false, { t: 'term.open', afterSeq: null }],
  ['its whole screen has no end', [ack(1), ...repair(8), { ...out(9), segLast: false, dataB64: btoa('x'.repeat(16_384)) }], false, { t: 'term.open', afterSeq: null }],
];
for (const [why, frames, writes, request] of endless) test(`a repair that goes nowhere says so after ten seconds, and one tap opens the terminal again: ${why}`, (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { receive, root, type, typed, sent, status, view } = terminal(t);
  const retry = button(root, says('terminal.retry'));
  type('a');
  receive(...frames);
  for (let second = 1; second < 10; second++) {
    t.mock.timers.tick(1_000);
    if (writes) receive(out(second));
  }
  t.mock.timers.tick(999);
  assert.deepEqual([status(), retry.hidden], [says('terminal.resuming'), true]);
  t.mock.timers.tick(1);
  assert.deepEqual([status(), retry.hidden, view.snapshot().writable], [says('terminal.behindKeys'), false, false]);
  const before = sent.length;
  retry.click();
  assert.partialDeepStrictEqual(sent.slice(before), [{ t: 'term.close', ch: 2 }, { ...request, ch: 3 }, { t: 'credit', ch: 3 }]);
  assert.deepEqual([retry.hidden, view.snapshot().epoch], [true, undefined]);
  // On a new channel the workstation sends its screen at once.
  receive(...[...repair(19), out(20)].map((frame) => ({ ...frame, ch: 3 })));
  assert.equal(status(), says('control.released'), 'no cut took control away');
  button(root, says('control.take')).click();
  receive({ ...control('granted', 2), ch: 3 });
  type('b');
  assert.deepEqual([status(), typed().at(-1)], [says('control.granted'), [1, 'b']]);
});

test('the way out of a repair goes when its screen comes after all, and a screen that comes slowly is waited for', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { receive, root, type, status, view } = terminal(t);
  const retry = button(root, says('terminal.retry'));
  type('a');
  receive(missed(1));
  t.mock.timers.tick(OPEN_TIMEOUT_MS);
  assert.deepEqual([status(), retry.hidden], [says('terminal.behindKeys'), false]);
  receive(...repair(8), out(9));
  t.mock.timers.tick(OPEN_TIMEOUT_MS);
  assert.deepEqual([status(), retry.hidden, view.snapshot().writable], [says('control.granted'), true, true]);
  receive(...repair(19));
  for (let seg = 0; seg < 3; seg++) {
    t.mock.timers.tick(OPEN_TIMEOUT_MS - 1);
    receive({ ...out(20), seg, segLast: false, dataB64: btoa('x'.repeat(16_384)) });
  }
  assert.deepEqual([status(), retry.hidden], [says('terminal.resuming'), true]);
  t.mock.timers.tick(OPEN_TIMEOUT_MS);
  assert.deepEqual([status(), retry.hidden], [says('terminal.behindKeys'), false]);
});

test('who only looks is told of a repair that goes nowhere too, and what they asked for does not leave after it', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { receive, root, type, status, view, sent } = terminal(t);
  const retry = button(root, says('terminal.retry'));
  const told: string[] = [];
  type('a');
  receive(missed(1));
  button(root, says('control.release')).click();
  receive(control('released', 1), ...repair(8));
  t.mock.timers.tick(OPEN_TIMEOUT_MS);
  assert.deepEqual([status(), retry.hidden], [says('terminal.behind'), false]);
  receive(out(9));
  assert.deepEqual([status(), retry.hidden], [says('control.released'), true]);
  receive(...repair(19));
  t.mock.timers.tick(OPEN_TIMEOUT_MS);
  view.withControl(() => { told.push('left'); }, () => { told.push('dropped'); });
  retry.click();
  assert.deepEqual([told, sent.at(-1)?.ch], [['dropped'], 3]);
});

test('a cut speaks alone: a repair says nothing during it, and has all its time again after it', (t) => {
  for (const cut of ['hold', 'suspend'] as const) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { receive, root, type, status, view } = terminal(t);
    const retry = button(root, says('terminal.retry'));
    type('a');
    receive(missed(1));
    t.mock.timers.tick(OPEN_TIMEOUT_MS - 1);
    view[cut]();
    t.mock.timers.tick(OPEN_TIMEOUT_MS);
    assert.deepEqual([status(), retry.hidden], [says(cut === 'hold' ? 'workstation.gone' : 'terminal.resuming'), true]);
    if (cut === 'hold') view.back(); else { view.resume(); view.served(); }
    receive(...repair(8));
    t.mock.timers.tick(OPEN_TIMEOUT_MS - 1);
    assert.equal(retry.hidden, true);
    t.mock.timers.tick(1);
    assert.equal(retry.hidden, false);
    t.mock.timers.reset();
  }
});

test('what a person asks for during a repair never leaves by itself later: they have not seen what comes', (t) => {
  const { receive, root, type, typed, view } = terminal(t);
  const field = root.querySelector<HTMLInputElement>('form input')!;
  const send = root.querySelector<HTMLButtonElement>('form button')!;
  const told: string[] = [];
  field.value = 'yes';
  type('l');
  // The workstation takes no key any more, its program writes on, then it tells what is lost and opens the terminal again.
  for (const frame of [missed(1), out(1), ...repair(8)]) {
    receive(frame);
    view.withControl(() => { told.push('left'); }, () => { told.push('dropped'); });
    assert.deepEqual([send.disabled, send.textContent], [true, says('terminal.send')], 'control is there: nothing offers to take it');
    send.click();
  }
  receive(out(9));
  assert.deepEqual([told, typed(), field.value], [['dropped', 'dropped', 'dropped', 'dropped'], [[1, 'l']], 'yes'], 'each one is told at once');
  send.click();
  assert.deepEqual(typed().slice(1), [[2, 'yes']], 'the screen is there: the person knows what they send it to');
});

test('a repair after a cut offers control to nobody who has it, and no Ctrl-C leaves before the site has checked the last keys', (t) => {
  const { receive, root, type, typed, view } = terminal(t);
  const send = root.querySelector<HTMLButtonElement>('form button')!;
  const told: string[] = [];
  view.suspend();
  view.resume();
  view.served();
  receive(...repair(8));
  type('\x03');
  assert.deepEqual([send.textContent, send.disabled, typed()], [says('terminal.send'), true, []]);
  view.withControl(() => { told.push('left'); }, () => { told.push('dropped'); });
  assert.deepEqual(told, ['dropped'], 'it is told at once, not at the end of the check');
  receive(synced(0));
  type('\x03');
  receive(out(9));
  assert.deepEqual([typed(), send.disabled], [[[1, '\x03']], false]);
});

test('the return key says why a text stays while the button of its field is closed, and only as long as it is', (t) => {
  const { receive, root, window, typed, view } = terminal(t);
  const field = root.querySelector<HTMLInputElement>('form input')!;
  const enter = () => { field.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }) as unknown as Event); };
  const beside = () => root.querySelector('.st-chatComposer')!.previousElementSibling!.textContent;
  receive(...repair(8));
  enter();
  assert.equal(beside(), '', 'the field is empty');
  field.value = 'yes';
  enter();
  assert.equal(beside(), says('chat.late') + ' ' + says('terminal.send.refused'));
  receive(out(9));
  assert.deepEqual([beside(), typed(), field.value], ['', [], 'yes']);
  enter();
  assert.equal(beside(), '', 'the button is open: its form sends');
  view.suspend();
  enter();
  assert.equal(beside(), says('terminal.send.refused'));
});

test('who comes to answer a request during a repair has the keyboard in the terminal once its screen is there, unless they went elsewhere', (t) => {
  for (const elsewhere of [false, true]) {
    const { receive, type, view, window, root, surfaces: [surface] } = terminal(t);
    window.happyDOM.setInnerWidth(1280);
    type('a');
    receive(missed(1));
    view.answer();
    if (elsewhere) root.querySelector<HTMLInputElement>('form input')!.focus();
    receive(...repair(8));
    const before = surface.focusCount;
    receive(out(9));
    assert.equal(surface.focusCount - before, elsewhere ? 0 : 1);
  }
});

test('a key refused while the terminal opens again closes the keys until the output of now is there, and nothing once it is', (t) => {
  // The screen stays during a cut. What the program wrote meanwhile comes on it, and no key is taken before its end.
  for (const [frames, open] of [
    [[missed(1), out(4), out(5)], [false, false, true]],
    [[out(4), out(5), missed(1)], [true, true, true]],
  ] as const) {
    const { receive, root, type, view } = terminal(t);
    view.suspend();
    view.resume();
    view.served();
    receive({ ...opened, latestSeq: 5 }, synced(0));
    type('a');
    assert.deepEqual(frames.map((frame) => { receive(frame); return !button(root, '1').disabled; }), open);
  }
});

test('after a cut, the keys that a repair had closed open with the last line that the workstation owes', (t) => {
  for (const [latestSeq, frames, open] of [
    [5, [synced(1), out(4), out(5)], [false, false, false, true]],
    [0, [synced(1)], [false, true]],
  ] as const) {
    const { receive, root, type, view } = terminal(t);
    type('a');
    receive(missed(1));
    view.suspend();
    view.resume();
    view.served();
    assert.deepEqual([{ ...opened, latestSeq }, ...frames].map((frame) => { receive(frame); return !button(root, '1').disabled; }), open);
  }
});

test('what the terminal answers to an output of before a repair does not reach the program after it', (t) => {
  const { receive, typed, surfaces: [surface] } = terminal(t);
  const replies: ((data: string) => void)[] = [];
  Object.assign(surface, { write(_bytes: Uint8Array, reply: ((data: string) => void) | undefined, done: () => void) { if (reply) replies.push(reply); done(); } });
  receive(out(1), ...repair(8), out(9), out(10));
  const [before, now] = replies;
  before('\x1b[1;1R');
  assert.deepEqual(typed(), []);
  now('\x1b[2;1R');
  assert.deepEqual(typed(), [[1, '\x1b[2;1R']]);
});

test('a text that a repair refuses stays here without its return, and what the terminal answers by itself is not told', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { receive, typed, status, said, view, surfaces: [surface] } = terminal(t);
  const outcomes: string[] = [];
  view.submit('ls', (outcome) => outcomes.push(outcome));
  receive(missed(1));
  t.mock.timers.tick(RETURN_PAUSE_MS);
  assert.deepEqual([outcomes, typed(), said('terminal.send.refused', 'terminal.inputMissed')], [['refused'], [[1, 'ls']], [true, false]]);
  receive(...repair(8), out(9));
  Object.assign(surface, { write(_bytes: Uint8Array, reply: ((data: string) => void) | undefined, done: () => void) { reply?.('\x1b[1;1R'); done(); } });
  receive(out(10), missed(2));
  assert.deepEqual([typed().at(-1), status(), said('terminal.send.refused', 'terminal.inputMissed')], [[2, '\x1b[1;1R'], says('terminal.resuming'), [true, false]]);
});

test('a key refused for any other reason still ends the control', (t) => {
  for (const reason of [undefined, 'not-controller', 'log-full']) {
    const { receive, type, sent, said } = terminal(t);
    type('a');
    receive(ack(1, 'refused', reason));
    assert.deepEqual([sent.at(-1), said('terminal.inputRefused')], [{ ...address, t: 'term.ctl', action: 'release', epoch: 1 }, [true]], reason);
  }
});

test('the stop of a session stays within reach during a repair, also between its two taps', async (t) => {
  const stopped: string[] = [];
  const { receive, root, view, surfaces: [surface] } = terminal(t, { stopIfIncarnation: async ({ sid }) => { stopped.push(sid); return 'stopped'; } });
  const stop = button(root, says('terminal.stop'));
  const [stopPanel, pastePanel] = (['terminal.stopLabel', 'terminal.pasteTitle'] as const)
    .map(key => root.querySelector<HTMLElement>(`[role="group"][aria-label="${says(key)}"]`)!);
  const confirm = button(stopPanel, says('confirmation.confirm'));
  const paste = button(pastePanel, says('confirmation.confirm'));
  const asks = (choice: HTMLElement) => !choice.closest('[hidden]');
  surface.callbacks.paste('b');
  assert.equal(asks(paste), true);
  receive(...repair(8));
  assert.deepEqual([asks(paste), stop.disabled], [false, false]);
  stop.click();
  assert.deepEqual([...stopPanel.querySelectorAll('button')].map(button => button.textContent), ['Confirm', 'Cancel']);
  assert.ok(confirm.classList.contains('st-button--danger'));
  assert.ok(root.ownerDocument.activeElement === button(stopPanel, 'Cancel'));
  const [lost, back] = repair(12);
  receive(lost);
  assert.equal(asks(confirm), true);
  confirm.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([stopped, root.textContent!.includes(says('terminal.stopped'))], [[address.sid], true]);
  receive(back);
  stop.click();
  view.suspend();
  assert.deepEqual([asks(confirm), stop.disabled], [false, true], 'a cut closes it');
});
