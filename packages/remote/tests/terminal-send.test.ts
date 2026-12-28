import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { BrowserRecord } from '../src/broker/protocol.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import { RETURN_PAUSE_MS } from '../src/ui/terminal/submission.ts';
import { openTerminal } from '../src/ui/terminal/view.ts';
import { address, browserFixture, button, opened } from './fixtures/ui/browser.ts';

type Result = 'applied' | 'refused' | 'uncertain';

/** A terminal under control, and what its workstation answers. */
function controlled(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = browserFixture();
  const sent: BrowserRecord[] = [];
  const view = openTerminal(f.root, {
    ...address, nodeId: 'desk', title: () => 'Work', close() {}, nextChannel: () => 3, terminal: f.terminal,
    send(record) { sent.push(record); return true; },
  });
  t.after(async () => { view.dispose(); await f.window.happyDOM.close(); });
  view.start();
  view.receive({ ...opened, v: 1, s: 1 });
  view.acquire();
  view.receive({ ...address, v: 1, s: 2, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  const field = f.root.querySelector<HTMLInputElement>('input[aria-label="Send line to terminal"]')!;
  const typed = () => sent.filter((record) => record.t === 'term.in').map(({ dataB64 }) => Buffer.from(dataB64, 'base64'));
  return {
    ...f, view, field, typed, texts: () => typed().map(String),
    tap: () => button(f.root, 'Send').click(),
    pause: (ms = RETURN_PAUSE_MS) => t.mock.timers.tick(ms),
    answer: (inSeq: number, result: Result = 'applied') => view.receive({ v: 1, s: 9, t: 'term.in.ack', ch: 2, inSeq, result }),
    says: (key: keyof typeof messages) => f.root.textContent!.includes(messages[key].en),
  };
}

test('a session change and a submission cannot share the gap before Return', t => {
  const { view, pause, answer, surfaces, texts } = controlled(t);
  const busy = () => view.snapshot().inputBusy;
  const keys = surfaces[0].callbacks;
  keys.key('x');
  assert.equal(busy(), true);
  answer(1);
  assert.equal(busy(), false);
  assert.equal(view.submit('one', () => {}), true);
  answer(2);
  pause(RETURN_PAUSE_MS - 1);
  assert.equal(busy(), true);
  pause(1);
  answer(3);
  assert.equal(busy(), false);
  view.setChanging(true);
  keys.key('y');
  keys.paste('two');
  assert.equal(view.submit('three', () => {}), false);
  assert.equal(view.interrupt(() => {}), false);
  assert.equal(view.snapshot().canRelease, true);
  view.setChanging(false);
  pause();
  assert.deepEqual(texts(), ['x', 'one', '\r']);
  keys.paste('four');
  assert.equal(busy(), true);
});

test('one tap sends the text, then its return once the workstation has the text', (t) => {
  const { field, tap, pause, answer, texts, typed } = controlled(t);
  field.value = 'Écris trois lignes sur les paniers.';
  tap();
  assert.deepEqual(texts(), ['Écris trois lignes sur les paniers.'], 'a text and its return in one block read as a paste');
  pause(10 * RETURN_PAUSE_MS);
  assert.equal(typed().length, 1, 'the time of the link is not a pause');
  answer(1);
  pause(RETURN_PAUSE_MS - 1);
  assert.equal(typed().length, 1);
  pause(1);
  assert.deepEqual(texts().slice(1), ['\r']);
  assert.notEqual(field.value, '', 'kept until the workstation has the return');
  answer(2);
  assert.equal(field.value, '');
});

test('the return key of a keyboard sends as the button does, and a second one waits', (t) => {
  const { field, window, pause, answer, texts, surfaces, root } = controlled(t);
  const enter = () => field.form!.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }) as unknown as Event);
  field.value = 'one';
  enter();
  enter();
  surfaces[0].callbacks.key('x');
  button(root, 'Esc').click();
  assert.deepEqual(texts(), ['one'], 'nothing gets between a text and its return');
  answer(1);
  pause();
  field.value += ' and the next';
  answer(2);
  assert.equal(field.value, ' and the next', 'what is written meanwhile stays');
  surfaces[0].callbacks.key('x');
  assert.deepEqual(texts(), ['one', '\r', 'x']);
});

test('a Ctrl-C that meets a text on its way says that it did not leave, and goes when it is asked for again', (t) => {
  const { field, tap, pause, answer, texts, says, surfaces, root } = controlled(t);
  const chip = button(root, 'Ctrl-C');
  field.value = 'one';
  tap();
  chip.click();
  assert.deepEqual([texts(), says('terminal.interruptBehind')], [['one'], true]);
  answer(1);
  pause();
  surfaces[0].callbacks.key('\x03');
  assert.deepEqual(texts(), ['one', '\r'], 'nothing gets between a text and its return');
  answer(2);
  assert.equal(texts().length, 2, 'nor leaves by itself behind them');
  chip.click();
  assert.deepEqual([texts().at(-1), says('terminal.interruptBehind')], ['\x03', false]);
});

test('a long text goes in several records, never cut inside a character', (t) => {
  const { field, tap, pause, answer, typed, texts } = controlled(t);
  const text = 'a' + '👋'.repeat(2_500);
  field.value = text;
  tap();
  assert.deepEqual(typed().map(({ length }) => length), [4_093, 4_096, 1_812]);
  for (const part of texts()) assert.doesNotMatch(part, /\ufffd/);
  assert.equal(texts().join(''), text);
  answer(1);
  answer(2);
  pause();
  assert.equal(typed().length, 3, 'the return waits for the last one');
  answer(3);
  pause();
  assert.equal(texts().at(-1), '\r');
});

for (const [name, lose, sentence] of [
  ['refused', ({ answer }) => answer(1, 'refused'), 'terminal.send.refused'],
  ['without an answer', ({ answer }) => answer(1, 'uncertain'), 'terminal.send.uncertain'],
  ['cut before its return', ({ answer, view }) => { answer(1); view.suspend(); }, 'terminal.send.uncertain'],
  ['cut from the workstation', ({ view }) => view.hold(), 'terminal.send.uncertain'],
  ['whose control goes', ({ answer, view }) => {
    answer(1);
    view.receive({ ...address, v: 1, s: 5, t: 'term.ctl.state', state: 'taken-back', epoch: 1 });
  }, 'terminal.send.uncertain'],
] as [string, (terminal: ReturnType<typeof controlled>) => void, 'terminal.send.refused' | 'terminal.send.uncertain'][]) {
  test(`a text ${name} stays in the field, and nothing goes by itself`, (t) => {
    const terminal = controlled(t);
    terminal.field.value = 'Keep me';
    terminal.tap();
    lose(terminal);
    terminal.pause();
    assert.deepEqual([terminal.field.value, terminal.texts()], ['Keep me', ['Keep me']]);
    assert.ok(terminal.says(sentence));
  });
}

test('a text that cannot fit says so and stays', (t) => {
  const { field, tap, typed, says } = controlled(t);
  field.value = 'a'.repeat(16_384);
  tap();
  assert.equal(typed().length, 0);
  assert.equal(field.value.length, 16_384);
  assert.ok(says('terminal.tooLong'));
});

test('several lines are one paste for a program that can tell it, and a stop leaves its input area empty', (t) => {
  const { view, surfaces, texts, answer, pause, says } = controlled(t);
  const ends: string[] = [];
  const submit = (text: string) => view.submit(text, (outcome) => { ends.push(outcome); });
  submit('one\ntwo');
  assert.deepEqual(texts(), ['one\ntwo'], 'without that mode the lines leave as they are');
  answer(1);
  pause();
  answer(2);
  Object.assign(surfaces[0], { pasteMode: true });
  submit('three\nfour');
  assert.equal(texts()[2], '\x1b[200~three\nfour\x1b[201~');
  answer(3);
  pause();
  answer(4);
  assert.equal(submit('three\x1b[201~\rrm'), false, 'a text never carries a key');
  assert.ok(says('terminal.send.blocked'));
  assert.equal(view.interrupt((outcome) => { ends.push(outcome); }), true);
  assert.equal(submit('four'), false, 'one thing at a time');
  answer(5);
  pause();
  assert.equal(ends.length, 2, 'the space is still there');
  answer(6);
  assert.deepEqual([ends, texts().slice(4)], [['sent', 'sent', 'sent'], [' \x1b', '\x7f']]);
});
