import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { flushSync } from '#remote-shell';
import { STOP_MS } from '../src/ui/chat/commands.ts';
import { LONGEST_MS, QUIET_MS } from '../src/ui/chat/feed.ts';
import type { ChatEvent } from '../src/ui/chat/reader.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import { address, button, opened, work } from './fixtures/ui/browser.ts';
import { conversation, readOnly } from './fixtures/ui/conversation.ts';
import { same } from './fixtures/ui/same.ts';
import { capabilities } from './fixtures/ui/site.ts';
import { saveMenuTest, tape, menuReview } from './fixtures/ui/tape.ts';

const says = (key: keyof typeof messages) => messages[key].en;
const nameOf = (node: Element) => node.getAttribute('aria-label');

test('the composer offers files only while the workstation advertises them', async t => {
  const { root, window, field, site, main, wait } = await conversation(t, { story: menuReview() });
  const add = () => root.querySelector('button[aria-label="Add a file"]');
  assert.equal(add(), null);
  await site.say({ state: 'session_options', revision: 1, files: { types: ['text'], maxFiles: 4, maxBytes: 10485760 } });
  await wait();
  assert.ok(add());
  assert.equal(root.querySelector('input[type=file]')?.getAttribute('accept'), '.txt,.md,.csv,.json,.log');
  const paste = new window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(paste, 'clipboardData', { value: { files: [new File(['added'], 'notes.txt')] } });
  field.dispatchEvent(paste as unknown as Event);
  await wait();
  assert.equal(paste.defaultPrevented, true);
  assert.equal(main().disabled, false);
  assert.equal(site.asked('files').length, 0);
  assert.match(root.querySelector('[data-testid=chat-composer-attachment-band]')?.textContent ?? '', /notes\.txt/);
  button(root, says('chat.files.remove')).click();
  await wait();
  assert.equal(main().disabled, true);
  await site.say({ state: 'session_options', revision: 2 });
  await wait();
  assert.equal(add(), null);
  assert.equal(root.querySelector('input[type=file]'), null);
  await site.say({ state: 'session_options', revision: 3, files: { types: [], maxFiles: 4, maxBytes: 10485760 } });
  await wait();
  assert.equal(add(), null);
});

/** Hold the browser frame until all the events have reached the session. No timer or second paint can repair Send. */
async function oneFrame(t: TestContext, field: HTMLTextAreaElement, deliver: () => Promise<void>) {
  const win = field.ownerDocument.defaultView!;
  const frames: FrameRequestCallback[] = [];
  const schedule = t.mock.method(win, 'requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  // Every session draw cancels its frame on entry, including a synchronous redraw.
  const cancel = t.mock.method(win, 'cancelAnimationFrame', () => {});
  await deliver();
  assert.equal(frames.length, 1, 'the events share a frame');
  frames[0](0);
  flushSync();
  assert.equal(cancel.mock.callCount(), 1, 'only one draw');
  assert.equal(frames.length, 1, 'publishing the request count does not schedule another draw');
  schedule.mock.restore();
  cancel.mock.restore();
}

test('should enable Send with the draft when cancellation and turn end share one frame', async (t) => {
  const turn = tape('save');
  turn.user('Save the menu focus test.');
  turn.emit('status', saveMenuTest().at(-1)!.data);
  const { main, field, site, write, grant, applied, fieldReason } = await conversation(t, { story: menuReview() });
  assert.ok(field.closest('.compose'), 'the Svelte composer is mounted');
  write('Yes');
  assert.equal(main().disabled, false);
  await oneFrame(t, field, () => site.tell(turn.events));
  assert.deepEqual([nameOf(main()), fieldReason()], [says('chat.stop'), says('chat.approval')]);
  main().click();
  grant();
  await applied(1);
  await applied(2);
  write('Now the month');
  assert.equal(nameOf(main()), says('chat.stopping'));

  const told = turn.events.length;
  turn.emit('status', { state: 'approval_resolved', displayId: 'save', outcome: 'cancelled' });
  turn.done('cancelled');
  await oneFrame(t, field, () => site.tell(turn.events.slice(told)));
  assert.deepEqual([nameOf(main()), field.value, main().disabled, fieldReason()], [says('chat.send'), 'Now the month', false, '']);
});

test('should disable Send in the first frame of a new workstation question', async (t) => {
  const { main, field, list, write, typed, site } = await conversation(t, { story: menuReview() });
  write('Keep this draft');
  assert.equal(main().disabled, false);
  await oneFrame(t, field, async () => {
    await site.tell(menuReview('next'));
    list(3, 'waiting');
  });
  assert.deepEqual([nameOf(main()), field.value, main().disabled], [says('chat.send'), 'Keep this draft', true]);
  main().click();
  assert.deepEqual(typed(), []);
});

const iconOf = (node: HTMLButtonElement) => node.dataset.icon ??
  (node.querySelector('svg rect') ? 'stop' : node.querySelector('svg path') ? 'send' : '');
/** A turn that goes on. */
const working = () => { const turn = tape('go'); turn.user('Check the menu focus.'); turn.words('I am reading the file.'); return turn; };

test('one tap takes control and writes in the terminal, where this session is answered', async (t) => {
  const { field, main, write, delivery, grant, typed, applied, site, socket, root } = await conversation(t, { story: menuReview() });
  assert.deepEqual([field.disabled, nameOf(main()), main().disabled], [false, says('chat.send'), true], 'nothing to send yet');
  const thread = root.querySelector<HTMLElement>('#conversation [role=log]')!;
  Object.defineProperty(thread, 'scrollHeight', { configurable: true, value: 800 });
  thread.scrollTop = 120;
  write('Now the month');
  main().focus();
  assert.equal(thread.scrollTop, 120);
  main().click();
  assert.equal(thread.scrollTop, 800);
  await Promise.resolve();
  assert.equal(nameOf(main()), says('chat.sending'));
  assert.equal(socket.sent.filter((record) => record.t === 'term.ctl').length, 1);
  grant();
  assert.deepEqual([typed(), field.value, thread.scrollTop], [['Now the month'], 'Now the month', 800], 'who writes reads the answer');
  await applied(1);
  await applied(2);
  assert.deepEqual([typed(), field.value, delivery('Now the month')], [['Now the month', '\r'], '', says('chat.received')]);
  assert.equal(root.ownerDocument.activeElement?.tagName, 'TEXTAREA', 'the next text can be written');
  assert.deepEqual(site.asked('messages'), []);
  same(button(root, 'Send message'), main());
  assert.equal(main().textContent, '', 'an arrow says it');
});

test('the input has a stable accessible name without leaking the host provider', async (t) => {
  const { field, socket, wait } = await conversation(t);
  const expected = field.closest('.compose') ? 'Write a message…' : 'Message to Codex';
  assert.deepEqual([field.placeholder, nameOf(field)], [expected, expected]);
  socket.emit({ t: 'cat.delta', ch: 1, catSeq: 3, nodeId: 'desk', removes: [], upserts: [{ ...work, cliHost: undefined }] });
  await wait();
  const generic = field.closest('.compose') ? 'Write a message…' : says('chat.message');
  assert.deepEqual([field.placeholder, nameOf(field)], [generic, generic]);
});

test('the field has one row until its text needs more, also where the sheet cannot do it', async (t) => {
  const { field, main, write, grant, applied, resized } = await conversation(t, { old: true });
  const rows = () => Number(field.rows);
  let line = 24;
  Object.defineProperties(field, { clientHeight: { get: () => rows() * line }, scrollHeight: { get: () => Math.ceil(field.value.length / 10) * line } });
  assert.equal(rows(), 1);
  for (const [letters, height] of [[25, 3], [90, 5], [3, 1]] as const) {
    write('a'.repeat(letters));
    assert.equal(rows(), height, `${letters} letters, ten in a row`);
  }
  // A text comes back in its field while the terminal is on screen.
  line = 0;
  write('a'.repeat(15));
  assert.equal(rows(), 1);
  line = 24;
  resized();
  assert.equal(rows(), 2, 'back in sight it has its height');
  main().click();
  grant();
  await applied(1);
  await applied(2);
  assert.deepEqual([field.value, rows()], ['', 1], 'a text that left keeps no place');
});

test('several lines leave as one paste when the program can tell it, and never submit before their return', async (t) => {
  const { write, enter, grant, typed, applied, surfaces, main, field } = await conversation(t, { says: capabilities });
  write('one\ntwo');
  main().click();
  grant();
  assert.deepEqual(typed(), ['one\ntwo'], 'the route of the messages takes one line');
  await applied(1);
  await applied(2);
  Object.assign(surfaces[0], { pasteMode: true });
  write('three\nfour');
  assert.equal(enter(), true, 'the return key of a keyboard sends');
  assert.equal(typed()[2], '\x1b[200~three\nfour\x1b[201~');
  write('three\nfour\x1b[201~');
  main().click();
  assert.equal(typed().length, 3);
  assert.equal(field.value, 'three\nfour\x1b[201~');
});

test('the return key of a phone writes a new line', async (t) => {
  const { write, enter, typed, socket } = await conversation(t, { phone: true });
  write('one');
  assert.equal(enter(), false);
  assert.deepEqual([typed(), socket.sent.filter((record) => record.t === 'term.ctl')], [[], []]);
});

test('nothing leaves for a session that waits for an answer, even when it starts to wait after the tap', async (t) => {
  const { main, write, fieldReason, delivery, grant, typed, list, site, wait, field } = await conversation(t);
  write('Yes');
  main().click();
  list(3, 'waiting');
  grant();
  await wait();
  const kept = says('chat.notSent');
  assert.deepEqual([typed(), field.value, main().disabled, fieldReason()], [[], 'Yes', true, says('chat.waiting')]);
  assert.match(field.closest('#conversation')!.textContent!, /This session is waiting for your answer on your workstation\./);
  list(4, 'idle');
  await wait();
  assert.deepEqual([main().disabled, delivery('Yes').startsWith(kept)], [false, true], 'it does not leave by itself later');
  await site.tell(saveMenuTest());
  main().click();
  assert.deepEqual(typed(), [], 'a permission has come, and the screen does not show it yet');
  await wait(QUIET_MS);
  assert.equal(fieldReason(), says('chat.approval'));
  assert.deepEqual([typed(), field.value, iconOf(main())], [[], 'Yes', 'stop']);
});

/** A text in the field of the terminal: its tap has asked for control. */
async function line(t: TestContext, story: readonly ChatEvent[] = []) {
  const page = await conversation(t, { story });
  // A conversation where nothing was said is known as empty a little later.
  await page.wait(LONGEST_MS);
  // The controller still accepts input from standalone callers, outside the Remote page.
  const { panel } = page.surfaces[0];
  page.root.ownerDocument.body.append(panel);
  t.after(() => panel.remove());
  panel.hidden = false;
  const input = panel.querySelector<HTMLInputElement>(`input[aria-label="${says('terminal.sendLine')}"]`)!;
  const tap = () => input.form!.querySelector('button')!.click();
  input.value = 'In the other folder';
  tap();
  assert.deepEqual(page.typed(), []);
  return { ...page, input, tap, beside: () => input.closest('.st-chatComposer')!.previousElementSibling!.textContent };
}
/** The first request has its answer, and another one comes. */
function another(displayId = 'other'): ChatEvent[] {
  const asked = saveMenuTest();
  const { data, ...row } = asked.at(-1)!;
  return [{ state: 'approval_resolved', displayId: data.displayId, outcome: 'allow' }, { ...data, displayId, target: 'reports/monthly.svg', expiresAt: Number(data.expiresAt) + 1 }]
    .map((said, at) => ({ ...row, sequence: asked.length + 1 + at, data: said }) as ChatEvent);
}
const questions: readonly [string, (page: Awaited<ReturnType<typeof line>>) => unknown, (readonly ChatEvent[])?][] = [
  ['the list tells', ({ list }) => list(3, 'waiting')],
  ['the screen does not show yet', ({ site }) => site.tell(saveMenuTest())],
  ['takes the place of the one that was there', ({ site }) => site.tell(another()), saveMenuTest()],
  ['bears the name of the one that was there', ({ site }) => site.tell(another('save')), saveMenuTest()],
];
for (const [name, ask, story] of questions) {
  test(`a text that waits for control never answers a question that ${name}: it stays, and the page says so`, async (t) => {
    const page = await line(t, story);
    const { input, tap, beside, grant, typed } = page;
    await ask(page);
    grant();
    assert.deepEqual([typed(), input.value, beside()], [[], 'In the other folder', says('terminal.send.asked')]);
    await page.wait(QUIET_MS);
    tap();
    assert.deepEqual([typed(), beside()], [['In the other folder'], ''], 'whoever sends it now has seen the question');
  });
}

/** The site has lost the place of the page: it tells the conversation again, and these turns first. */
async function again({ site, wait }: Awaited<ReturnType<typeof line>>, turns: readonly ChatEvent[] = []) {
  await site.signal('stream_ready', { data: { resync: true } });
  await wait(250);
  await site.say(readOnly);
  await site.tell(turns);
}

test('with control, a text of the terminal answers no question that the screen does not show yet', async (t) => {
  const page = await line(t, menuReview());
  const { grant, applied, input, tap, beside, typed, wait } = page;
  grant();
  await applied(1);
  await applied(2);
  input.value = 'Then the month';
  await again(page, [...menuReview(), ...saveMenuTest()]);
  tap();
  assert.deepEqual([typed().slice(2), input.value, beside()], [[], 'Then the month', says('terminal.send.asked')]);
  tap();
  assert.equal(typed().length, 2, 'a second tap has seen no more of it');
  await wait(QUIET_MS);
  tap();
  assert.deepEqual([typed().slice(2), beside()], [['Then the month'], '']);
});

test('a text of the terminal stays while the conversation is told again: a question can be on its way', async (t) => {
  for (const turns of [menuReview(), []]) {
    const page = await line(t, menuReview());
    const { grant, input, tap, beside, typed, wait, site } = page;
    await again(page);
    grant();
    assert.deepEqual([typed(), input.value, beside()], [[], 'In the other folder', says('terminal.send.unread')]);
    await site.tell(turns);
    // A workstation that tells nothing more does not close the field.
    await wait(turns.length ? QUIET_MS : LONGEST_MS);
    tap();
    assert.deepEqual([typed(), beside()], [['In the other folder'], '']);
    t.mock.timers.reset();
  }
});

test('a text that waited for control stays when the conversation is cut meanwhile, and the next tap sends it', async (t) => {
  const { grant, input, tap, beside, typed, site } = await line(t, menuReview());
  await site.cut();
  grant();
  assert.deepEqual([typed(), input.value, beside()], [[], 'In the other folder', says('terminal.send.unread')], 'nobody told the page of a question');
  tap();
  assert.deepEqual([typed(), beside()], [['In the other folder'], ''], 'the terminal is there: who looks at it can answer');
});

test('a text leaves with control when it answers the question that was already there', async (t) => {
  const { list, grant, typed } = await line(t, saveMenuTest());
  list(3, 'waiting');
  grant();
  assert.deepEqual(typed(), ['In the other folder'], 'the list tells the same question, later');
});

test('a question that comes between a text and its return is not answered by this return', async (t) => {
  const { list, grant, applied, typed, input, beside } = await line(t);
  grant();
  list(3, 'waiting');
  await applied(1);
  assert.deepEqual([typed(), input.value, beside()], [['In the other folder'], 'In the other folder', says('terminal.send.uncertain')]);
});

test('while the agent works a square takes the place of the arrow: it stops the answer and leaves the draft', async (t) => {
  const turn = working();
  const { main, write, enter, grant, typed, applied, site, wait, field, fieldReason } = await conversation(t, { story: turn.events });
  const told = turn.events.length;
  write('Only the last week');
  assert.deepEqual([iconOf(main()), nameOf(main()), enter()], ['stop', says('chat.stop'), true]);
  main().click();
  grant();
  assert.deepEqual(typed(), [' \x1b'], 'its key, and not the text');
  await applied(1);
  assert.deepEqual([nameOf(main()), main().disabled], [says('chat.stopping'), true]);
  await applied(2);
  assert.deepEqual(typed(), [' \x1b', '\x7f'], 'the input area of the program is empty again');
  turn.done('cancelled');
  await site.tell(turn.events.slice(told));
  await wait(STOP_MS);
  assert.deepEqual([iconOf(main()), main().getAttribute('aria-label'), main().disabled], ['send', says('chat.send'), false]);
  assert.deepEqual([field.value, fieldReason(), typed().length], ['Only the last week', '', 2]);
});

test('a text that waits for control says that it stays when another gesture takes its place', async (t) => {
  const { main, beside, input, grant, typed } = await line(t, working().events);
  main().click();
  assert.deepEqual([beside(), input.value], [says('terminal.send.refused'), 'In the other folder']);
  grant();
  assert.deepEqual(typed(), [' \x1b'], 'the stop alone');
});

test('an answer that ended before control came is not stopped', async (t) => {
  const turn = working();
  const { main, grant, typed, site, wait } = await conversation(t, { story: turn.events });
  const told = turn.events.length;
  main().click();
  turn.done();
  await site.tell(turn.events.slice(told));
  await wait();
  grant();
  await wait();
  assert.deepEqual(typed(), []);
});

test('a stop without effect says so, and gives the field back', async (t) => {
  const turn = working();
  const { main, grant, applied, site, wait, notice, write } = await conversation(t, { story: turn.events });
  const told = turn.events.length;
  main().click();
  grant();
  await applied(1);
  await applied(2);
  await wait(STOP_MS);
  write('Stop, please');
  assert.equal(main().getAttribute('aria-label'), says('chat.send'));
  turn.words('Still reading.');
  await site.tell(turn.events.slice(told));
  await wait();
  assert.equal(main().getAttribute('aria-label'), says('chat.stop'), 'it still works');
  main().click();
  await applied(3);
  await applied(4);
  await wait(STOP_MS);
  assert.equal(notice(), says('chat.unstopped'));
});

const givenUp: Readonly<Record<string, (page: Awaited<ReturnType<typeof conversation>>) => void | Promise<void>>> = {
  'somebody else has control': ({ socket }) => socket.emit({ ...address, t: 'term.ctl.state', state: 'refused-held' }),
  'the connection loses authorization': ({ socket }) => socket.emit({ ...address, t: 'term.ctl.state', state: 'refused-step-up-required', reason: 'step-up-required' }),
  'the link is cut': ({ socket }) => socket.handlers.close(),
  'the workstation takes no key': ({ grant, socket }) => { grant(); socket.emit({ t: 'term.in.ack', ch: 2, inSeq: 1, result: 'refused' }); },
};
for (const [why, happens] of Object.entries(givenUp)) test(`a stop says that it never left when ${why}`, async (t) => {
  const page = await conversation(t, { story: working().events });
  const { main, notice, wait } = page;
  main().click();
  assert.equal(notice(), '', 'it waits for control');
  await happens(page);
  await wait();
  assert.ok(notice()!.startsWith(says('chat.stopUnsent')), notice()!);
  await wait(STOP_MS);
  assert.equal(notice()!.includes(says('chat.unstopped')), false, 'there is nothing to check');
});

test('a stop that meets a text on its way says that this text kept it here', async (t) => {
  const { main, write, grant, typed, notice, site, wait } = await conversation(t, { story: menuReview() });
  write('Now the month');
  main().click();
  grant();
  await site.tell(working().events);
  await wait();
  assert.equal(iconOf(main()), 'stop');
  main().click();
  await Promise.resolve();
  assert.deepEqual([notice(), typed()], [says('chat.stopBehind'), ['Now the month']], 'its return waits, and the stop did not leave');
});

test('while the workstation takes no key a text stays and says what it waits for, a stop says that it did not leave, and nothing leaves by itself', async (t) => {
  const { main, write, enter, grant, typed, fieldReason, notice, field, socket, site, wait } = await conversation(t, { story: menuReview() });
  const out = (seq: number) => ({ ...address, t: 'term.out', firstSeq: seq, lastSeq: seq, seg: 0, segLast: true, dataB64: 'eA==' }) as const;
  write('Now the month');
  main().click();
  grant();
  socket.emit({ t: 'term.in.ack', ch: 2, inSeq: 1, result: 'refused', reason: 'channel-not-ready' });
  enter();
  await Promise.resolve();
  assert.deepEqual([main().disabled, fieldReason(), typed()], [true, says('chat.late'), ['Now the month']]);
  await site.tell(working().events);
  await wait();
  main().click();
  await Promise.resolve();
  assert.equal(notice(), says('chat.stopLate'));
  // The program writes on, then its whole screen comes.
  socket.emit(out(1));
  socket.emit({ t: 'term.gap', ch: 2, fromSeq: 8, toSeq: 8 });
  socket.emit({ ...opened, chatViewRef: 'v'.repeat(32), gap: true, latestSeq: 9 });
  socket.emit(out(9));
  await Promise.resolve();
  assert.deepEqual([typed().length, field.value], [1, 'Now the month']);
  main().click();
  await Promise.resolve();
  assert.deepEqual([typed().slice(1), fieldReason()], [[' \x1b'], says('chat.connecting')], 'asked for again, it goes, and the conversation is still opened again');
  // The page reads again, and the workstation speaks first.
  await wait();
  await site.say(readOnly);
  await wait();
  assert.deepEqual([typed().slice(1), fieldReason()], [[' \x1b'], ''], 'nothing stays under the field, and nothing left twice');
});

test('while the whole screen comes after a cut a text stays and says what it waits for, a stop says that it did not leave, and nothing leaves by itself', async (t) => {
  const { main, write, enter, grant, typed, fieldReason, notice, field, socket, site, wait, surfaces } = await conversation(t, { story: menuReview() });
  /** The terminal opens again after a cut. Some of its output is lost: its whole screen comes after what the person does. */
  const repaired = async (seq: number, ask: () => void, help: () => string) => {
    socket.emit({ ...opened, chatViewRef: 'v'.repeat(32), gap: true, latestSeq: seq });
    socket.emit({ ...address, t: 'term.in.synced', epoch: 7, syncedThroughInSeq: 0, evicted: false });
    await wait();
    ask();
    await Promise.resolve();
    const said = [main().disabled, help()];
    socket.emit({ ...address, t: 'term.out', firstSeq: seq, lastSeq: seq, seg: 0, segLast: true, dataB64: 'eA==' });
    await wait();
    assert.deepEqual([typed(), field.value], [[], 'Now the month']);
    return said;
  };
  button(surfaces[0].panel, says('control.take')).click();
  grant();
  write('Now the month');
  assert.deepEqual(await repaired(9, enter, fieldReason), [true, says('chat.late')]);
  await site.tell(working().events);
  assert.deepEqual(await repaired(19, () => main().click(), notice), [false, says('chat.stopLate')]);
  main().click();
  await Promise.resolve();
  assert.deepEqual([typed(), fieldReason()], [[' \x1b'], ''], 'asked for again, it goes');
});

test('a text that may have arrived is checked first, and one gesture opens the field again', async (t) => {
  const { main, write, delivery, grant, socket, typed, applied, field, root, wait } = await conversation(t, { story: menuReview() });
  write('Now the month');
  main().click();
  grant();
  socket.emit({ t: 'term.in.ack', ch: 2, inSeq: 1, result: 'uncertain' });
  await wait();
  assert.deepEqual([delivery('Now the month'), main().disabled, field.value], [says('terminal.send.uncertain'), true, 'Now the month']);
  assert.equal(root.textContent!.includes(says('control.granted')), false);
  button(root, says('control.checked')).click();
  await wait();
  assert.deepEqual([delivery('Now the month'), main().disabled, field.value, typed().length], [says('chat.delivery.unconfirmed'), false, 'Now the month', 1], 'nothing leaves by itself');
  main().click();
  await applied(2);
  await applied(3);
  assert.deepEqual([typed().slice(1), field.value], [['Now the month', '\r'], '']);
});

test('a cut says so, and the text can still be written', async (t) => {
  const { main, write, fieldReason, socket, field, wait, grant, typed } = await conversation(t, { story: menuReview() });
  write('Before');
  main().click();
  socket.handlers.close();
  await wait();
  write('Before, and after');
  assert.deepEqual([field.value, field.readOnly, main().disabled, fieldReason()], ['Before, and after', false, true, says('chat.cut')]);
  grant();
  assert.deepEqual(typed(), []);
});
