import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { messages } from '../src/ui/i18n/messages.ts';
import type { MessageKey } from '../src/ui/i18n/messages.ts';
import { siteHeader } from '../src/ui/shell/header.ts';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import { browserFixture, button, openConversation, opened, snapshotEnd, snapshotPart, work } from './fixtures/ui/browser.ts';
import { conversation } from './fixtures/ui/conversation.ts';
import { same } from './fixtures/ui/same.ts';

const says = (key: MessageKey) => messages[key].en;

async function head(t: TestContext) {
  const page = await conversation(t);
  const bar = page.root.querySelector<HTMLElement>('[slot=header-actions]')!;
  return {
    ...page, bar,
    state: () => bar.querySelector('.remote-work [role=img]')?.getAttribute('aria-label'),
    sign: () => bar.querySelector('.remote-work [role=img]'),
  };
}

test('one title, tool and accessible status survive updates without a second line', async t => {
  const { bar, state, sign, list, socket } = await head(t);
  assert.deepEqual([bar.querySelector('strong')!.textContent, state()], [work.name, says('work.open')]);
  list(3, 'busy');
  assert.equal(state(), says('work.working'));
  const drawn = sign();
  list(4, 'busy');
  same(sign(), drawn);
  list(5, 'waiting');
  assert.equal(state(), says('work.waiting'));
  assert.doesNotMatch(bar.textContent!, /waiting for your answer/i);
  assert.equal(bar.querySelector('.remote-name')?.getAttribute('data-tool'), '1');
  socket.emit({ t: 'cat.delta', ch: 1, catSeq: 6, nodeId: 'desk', removes: [],
    upserts: [{ ...work, summary: { name: 'Check the menu' } } as typeof work] });
  assert.equal(bar.querySelector('.remote-name')?.getAttribute('title'), work.name + ' · Check the menu');
});

test('an absent workstation and its return leave the conversation mounted', async t => {
  const { root, state, socket } = await head(t);
  const field = root.querySelector('#conversation textarea');
  socket.emit({ ...snapshotEnd(3, 'desk', 'b'), partCount: 0, totalRows: 0, offline: true });
  assert.equal(state(), says('work.unknown'));
  socket.emit(snapshotPart(4, 'desk', 'c', [work]));
  socket.emit(snapshotEnd(5, 'desk', 'c'));
  socket.emit({ ...opened, chatViewRef: 'v'.repeat(32) });
  assert.equal(state(), says('work.open'));
  same(root.querySelector('#conversation textarea'), field);
});

test('only the conversation opens across phone, tablet and desktop widths', async t => {
  const { root, bar, window } = await head(t);
  for (const width of [360, 390, 1000, 1440]) {
    window.happyDOM.setInnerWidth(width);
    window.dispatchEvent(new window.Event('resize'));
    assert.ok(root.querySelector('#conversation:not([hidden])'));
    assert.equal(root.querySelector('#terminal-panel, .remote-tabs, .remote-back'), null);
    assert.equal(bar.querySelector('button'), null);
    assert.doesNotMatch(bar.textContent!, /terminal|take control/i);
  }
});

test('the phone bar focuses the active row and closing or reselecting returns focus to its opener', async t => {
  const f = browserFixture();
  const realm = window as unknown as typeof f.window;
  const width = realm.innerWidth;
  realm.happyDOM.setInnerWidth(390);
  const header = siteHeader(f.root, { email: 'owner@example.org', stop() {}, localize() {}, async signOut() { return false; } });
  const app = mountRemote(f.root, { ...f, shell: header.shell });
  t.after(async () => {
    app.dispose();
    header.dispose(); header.shell.dispose();
    realm.happyDOM.setInnerWidth(width);
    await f.window.happyDOM.close();
  });
  const [socket] = f.sockets;
  socket.ready();
  const rows = [{ ...work, sid: 'first', name: 'First' }, work];
  socket.emit(snapshotPart(1, 'desk', 'a', rows));
  socket.emit({ ...snapshotEnd(2, 'desk', 'a'), totalRows: rows.length });
  const row = () => openConversation(f.root, work.name!);
  row().click();
  const opener = button(f.root, says('pane.navigation'));
  for (const leave of [() => button(f.root, says('sessions.close')).click(), () => row().click()]) {
    opener.focus(); opener.click();
    await new Promise<void>(done => f.window.requestAnimationFrame(() => done()));
    assert.equal(header.shell.list.hidden, false);
    same(f.root.ownerDocument.activeElement, row());
    leave();
    assert.equal(header.shell.list.hidden, true);
    same(f.root.ownerDocument.activeElement, opener);
  }
  assert.equal(socket.sent.filter(record => record.t === 'term.open').length, 1);
});
