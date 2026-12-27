import { openConversation } from './fixtures/ui/browser.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import { browserFixture, button, opened, snapshotEnd, snapshotPart, work } from './fixtures/ui/browser.ts';
import { conversationSite, flow } from './fixtures/ui/site.ts';

const other = { ...work, sid: 'session-2', name: 'Weekly report' };

/** Two shared sessions, and the two fields of the one that is open. */
async function page(t: TestContext) {
  const f = browserFixture();
  const site = conversationSite();
  const app = mountRemote(f.root, { ...f, fetchImpl: site.fetch });
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const list = (rows = [work, other]) => {
    f.sockets.at(-1)!.emit(snapshotPart(1, 'desk', 'a', rows));
    f.sockets.at(-1)!.emit({ ...snapshotEnd(2, 'desk', 'a'), totalRows: rows.length });
  };
  f.sockets[0].ready();
  list();
  const fields = () => ['#conversation textarea', '#terminal-panel form input'].map((one) => f.root.querySelector<HTMLInputElement>(one)!);
  return {
    ...f, app, list, fields,
    open(row = work) { openConversation(f.root, row.name!).click(); return fields().map(({ value }) => value); },
    write(...texts: string[]) {
      fields().forEach((field, index) => { field.value = texts[index]; field.dispatchEvent(new f.window.Event('input', { bubbles: true }) as unknown as Event); });
    },
  };
}

test('a text that was not sent waits in its session, whatever the person opens meanwhile', async (t) => {
  const { open, write, root, window } = await page(t);
  assert.deepEqual(open(), ['', '']);
  write('Now the month\nby week', 'git status');
  assert.deepEqual(open(other), ['', ''], 'a text belongs to the session it was written for');
  write('Send it on Friday', '');
  assert.deepEqual(open(), ['Now the month\nby week', 'git status']);
  button(root, 'Close terminal').click();
  assert.deepEqual(open(), ['Now the month\nby week', 'git status']);
  assert.deepEqual(open(other), ['Send it on Friday', '']);
  assert.equal(window.localStorage.length + window.sessionStorage.length, 0, 'the memory of the page alone holds it');
});

test('what was sent is not a draft any more', async (t) => {
  const { open, write, sockets, fields, root } = await page(t);
  open();
  write('', 'git status');
  const [socket] = sockets;
  const { ch } = socket.sent.find((record) => record.t === 'term.open')!;
  const address = { ch, sid: work.sid, incarnation: opened.incarnation, generation: opened.generation };
  socket.emit({ ...opened, ...address });
  root.querySelector<HTMLButtonElement>('#terminal-panel form button')!.click();
  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  socket.emit({ t: 'term.in.ack', ch, inSeq: 1, result: 'applied' });
  await new Promise((resolve) => setTimeout(resolve, 200));
  socket.emit({ t: 'term.in.ack', ch, inSeq: 2, result: 'applied' });
  assert.equal(fields()[1].value, '');
  open(other);
  assert.deepEqual(open(), ['', '']);
});

test('a text leaves the page with the share it was written for', async (t) => {
  const { open, write, sockets, fields } = await page(t);
  const [socket] = sockets;
  open();
  write('private', 'private');
  open(other);
  socket.emit({ t: 'cat.delta', ch: 1, catSeq: 3, nodeId: 'desk', upserts: [{ ...work, shareRevision: 'replacement' }], removes: [] });
  assert.deepEqual(open(), ['', ''], 'another share of the same session');
  write('private', 'private');
  const { ch } = socket.sent.filter((record) => record.t === 'term.open').at(-1)!;
  socket.emit({ t: 'term.exit', ch, sid: work.sid, reason: 'opt-out' });
  await Promise.resolve();
  assert.deepEqual(fields().map(({ value }) => value), ['', ''], 'the session left the site');
});

test('a session that ends leaves its text to copy, and another account finds nothing', async (t) => {
  const { app, open, write, sockets, fields, list } = await page(t);
  open(other);
  write('for later', 'for later');
  open();
  write('almost done', 'almost done');
  const { ch } = sockets[0].sent.filter((record) => record.t === 'term.open').at(-1)!;
  sockets[0].emit({ t: 'term.exit', ch, sid: work.sid });
  await Promise.resolve();
  assert.deepEqual(fields().map(({ value, disabled, readOnly }) => [value, disabled, readOnly]), Array(2).fill(['almost done', false, true]));
  app.switchTenant();
  sockets[1].ready();
  list();
  await flow();
  assert.deepEqual([open(), open(other)], [['', ''], ['', '']]);
});
