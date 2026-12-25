// The head of an open session: its name over what it does, the way back to the list, its two views, and the ways out of its terminal.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { messages } from '../src/ui/i18n/messages.ts';
import type { MessageKey } from '../src/ui/i18n/messages.ts';
import { address, button, opened, snapshotEnd, snapshotPart, work } from './fixtures/ui/browser.ts';
import { conversation } from './fixtures/ui/conversation.ts';
import { same } from './fixtures/ui/same.ts';
import { capabilities } from './fixtures/ui/site.ts';

const says = (key: MessageKey) => messages[key].en;
const texts = (nodes: Iterable<Element>) => [...nodes].map((node) => node.textContent);

async function head(t: TestContext, options?: Parameters<typeof conversation>[1]) {
  const page = await conversation(t, options);
  const bar = page.root.querySelector<HTMLElement>('[slot=header-actions]')!;
  const status = bar.querySelector<HTMLElement>('[role=status]')!;
  const toolbar = bar.querySelector<HTMLElement>(':scope > .st-filterBar')!;
  return {
    ...page, bar, status,
    tap: (key: MessageKey) => button(page.root, says(key)).click(),
    sign: () => bar.querySelector('.remote-state [aria-hidden=true]'),
    /** What a person reads under the name. */
    state: () => texts([...bar.querySelector('.remote-state')!.children].filter((node) => !node.matches('.st-visually-hidden, [hidden]'))).filter(Boolean).join(' · '),
    /** The view that is pressed, then the one on screen. */
    shows: () => [texts(bar.querySelectorAll('[role=group] > [aria-pressed=true]')).join(),
      ['conversation', 'terminal-panel'].filter((id) => !page.root.querySelector<HTMLElement>('#' + id)!.hidden).join()],
    /** The buttons of the terminal that a phone shows beside the conversation. */
    ways: () => toolbar.classList.contains('remote-way') ? 'all' : texts(toolbar.querySelectorAll(':scope > .remote-way:not([hidden])')),
  };
}

test('above its conversation a session has its name and what it does now, as in the list', async (t) => {
  const { bar, state, sign, status, tap, grant, list } = await head(t);
  assert.deepEqual([bar.querySelector('strong')!.textContent, state()], [work.name, says('work.open') + ' · ' + says('control.released')]);
  list(3, 'busy');
  assert.equal(state(), says('work.working') + ' · ' + says('control.released'));
  const drawn = sign();
  list(4, 'busy');
  same(sign(), drawn, 'a sign that moves goes on');
  assert.equal(status.textContent, says('control.released'), 'a screen reader still hears who has control');
  tap('control.take');
  assert.equal(state(), says('control.requesting'), 'what the person waits for comes first');
  grant();
  assert.equal(state(), says('work.working') + ' · ' + says('control.granted'));
  list(5, 'waiting');
  assert.equal(state(), says('work.waiting') + ' · ' + says('control.granted'));
  list(6, 'shell');
  assert.equal(state(), says('control.granted'), 'nobody knows what it does: nothing is made up');
});

test('what happens to the terminal takes the place of what the session does, then gives it back', async (t) => {
  const { state, list, socket, site, wait } = await head(t);
  list(3, 'busy');
  socket.emit({ ...snapshotEnd(4, 'desk', 'b'), partCount: 0, totalRows: 0, offline: true });
  assert.equal(state(), says('chat.feed.offline'));
  socket.emit(snapshotPart(5, 'desk', 'c', [work]));
  socket.emit(snapshotEnd(6, 'desk', 'c'));
  assert.equal(state(), says('chat.feed.offline'));
  socket.emit({ ...opened, chatViewRef: 'v'.repeat(32) });
  await wait();
  await site.say(capabilities);
  await wait();
  assert.equal(state(), says('work.open') + ' · ' + says('control.released'));
});

test('the view on screen is the pressed one, and the terminal says who has control', async (t) => {
  const { state, shows, tap, list } = await head(t);
  list(3, 'busy');
  assert.deepEqual(shows(), ['Conversation', 'conversation']);
  for (const time of ['first', 'second']) {
    tap('pane.terminal');
    assert.deepEqual([...shows(), state()], ['Terminal', 'terminal-panel', says('control.released')], `the ${time} tap`);
  }
  tap('pane.conversation');
  assert.deepEqual([...shows(), state()], ['Conversation', 'conversation', says('work.working') + ' · ' + says('control.released')]);
});

test('where both views have their place, one button hides the terminal and shows it again', async (t) => {
  const { bar, window, shows, tap } = await head(t, { before: ({ window }) => window.happyDOM.setInnerWidth(1280) });
  const free = () => texts([...bar.querySelectorAll('button')].filter((node) => !node.closest('[hidden], .st-filterBar .st-filterBar')));
  assert.deepEqual([shows()[1], free()], ['conversation,terminal-panel', [says('pane.hideTerminal')]]);
  tap('pane.hideTerminal');
  assert.deepEqual([shows()[1], free()], ['conversation', [says('pane.terminal')]]);
  window.happyDOM.setInnerWidth(1000);
  window.dispatchEvent(new window.Event('resize'));
  assert.deepEqual([shows(), free()], [['Conversation', 'conversation'], [says('pane.conversation'), says('pane.terminal')]]);
});

test('the way back leads to the row of the session, and from there to the same place', async (t) => {
  const { root, tap, socket } = await head(t);
  const list = root.querySelector<HTMLElement>('[slot=side-pane]')!;
  const back = button(root, says('sessions.back'));
  for (const leave of [() => tap('sessions.close'), () => button(root, work.name!).click()]) {
    back.click();
    assert.equal(list.hidden, false);
    same(root.ownerDocument.activeElement, button(root, work.name!));
    leave();
    assert.equal(list.hidden, true);
    same(root.ownerDocument.activeElement, back);
  }
  assert.equal(socket.sent.filter((record) => record.t === 'term.open').length, 1, 'the session is not opened again');
});

test('beside the conversation of a phone, only a doubt, a refusal and the passkey bring a button of the terminal', async (t) => {
  const { bar, ways, write, enter, grant, tap, socket } = await head(t);
  assert.deepEqual([ways(), bar.querySelector('.remote-step-up')!.classList.contains('remote-way')], [[], true]);
  write('Now the month');
  enter();
  grant();
  assert.deepEqual(ways(), []);
  socket.emit({ t: 'term.in.ack', ch: 2, inSeq: 1, result: 'uncertain' });
  assert.deepEqual(ways(), [says('control.checked')]);
  tap('control.checked');
  assert.deepEqual(ways(), []);
  socket.emit({ t: 'err', ch: 2, code: 'capacity', retryable: true });
  assert.deepEqual(ways(), [says('refused.toList'), says('terminal.retry')]);
});

test('an agent that changed wants the control given back: its button shows until then', async (t) => {
  const { ways, site, wait, hint, tap, grant, socket } = await head(t, { says: capabilities });
  tap('control.take');
  grant();
  await site.say({ ...capabilities, revision: 5 });
  await wait();
  assert.deepEqual([hint(), ways()], [says('chat.reacquire'), 'all']);
  tap('control.release');
  socket.emit({ ...address, t: 'term.ctl.state', state: 'released', epoch: 7 });
  await wait();
  assert.deepEqual([hint(), ways()], ['', []]);
});
