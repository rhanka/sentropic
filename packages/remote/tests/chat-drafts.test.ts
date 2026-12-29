import { openConversation } from './fixtures/ui/browser.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import { address, browserFixture, button, opened, snapshotEnd, snapshotPart, work } from './fixtures/ui/browser.ts';
import { attachment, scenario, terminal } from './fixtures/broker/scenario.ts';
import { conversation } from './fixtures/ui/conversation.ts';
import { menuReview } from './fixtures/ui/tape.ts';
import { conversationSite, flow } from './fixtures/ui/site.ts';

const other = { ...work, sid: 'session-2', name: 'Weekly report' };

/** Two shared sessions with one visible composer. */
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
  const fields = () => [...f.root.querySelectorAll<HTMLTextAreaElement>('#conversation textarea')];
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
  assert.deepEqual(open(), ['']);
  write('Now the month\nby week');
  assert.deepEqual(open(other), [''], 'a text belongs to the session it was written for');
  write('Send it on Friday');
  assert.deepEqual(open(), ['Now the month\nby week']);
  assert.equal(root.querySelector('#terminal-panel'), null);
  assert.deepEqual(open(), ['Now the month\nby week']);
  assert.deepEqual(open(other), ['Send it on Friday']);
  assert.equal(window.localStorage.length + window.sessionStorage.length, 0, 'the memory of the page alone holds it');
});

/** A text on its way to a session of one plain line, without an answer yet. */
async function leaving(t: TestContext, identity: object = {}) {
  const codex = { ...work, cliHost: 'codex', canRead: false, canSend: true, workStatus: 'unknown', summary: { activity: 'idle' }, ...identity } as typeof work;
  const f = await page(t);
  const socket = f.sockets[0];
  const ch = () => socket.sent.filter((record) => record.t === 'term.open').at(-1)!.ch;
  const drawn = async () => { await flow(); await new Promise<void>((resolve) => { f.window.requestAnimationFrame(() => resolve()); }); };
  const field = () => f.fields()[0];
  socket.emit({ t: 'cat.delta', ch: 1, catSeq: 3, nodeId: 'desk', upserts: [codex], removes: [] });
  f.open();
  const arrives = async (other = {}) => { socket.emit({ ...opened, ...identity, ...other, ch: ch(), chatViewRef: 'v'.repeat(32) }); await drawn(); };
  await arrives();
  f.write('Bonjour');
  field().closest('.compose')!.querySelector<HTMLButtonElement>('button:not([disabled])')!.click();
  socket.emit({ ...address, ...identity, ch: ch(), t: 'term.ctl.state', state: 'granted', epoch: 7 } as never);
  await drawn();
  const typed = () => socket.sent.filter((record) => record.t === 'term.in').length;
  assert.deepEqual([typed(), field().readOnly], [1, true]);
  return { ...f, codex, socket, field, arrives, drawn, typed, says: () => [field().value, field().readOnly, f.root.querySelectorAll('.doubt button').length] };
}

test('a text in doubt waits in its session, whatever the person opens meanwhile, and never leaves by itself', async (t) => {
  const f = await leaving(t);
  f.open(other);
  await f.drawn();
  assert.deepEqual(f.says(), ['', false, 0], 'the other session has its own field');
  f.open();
  await f.drawn();
  assert.deepEqual(f.says(), ['Bonjour', true, 2]);
  await f.arrives();
  assert.deepEqual([f.says(), f.typed()], [['Bonjour', true, 2], 1]);
  button(f.root, 'Clear here').click();
  await f.drawn();
  assert.deepEqual([f.says(), f.typed()], [['', false, 0], 1]);
});

test('another run or another share of the session has a free field, without the text in doubt', async (t) => {
  for (const change of [{ generation: 'g-new' }, { incarnation: 'i-new' }, { shareRevision: 's-new' }]) {
    await t.test(Object.keys(change)[0], async (t) => {
      const f = await leaving(t);
      f.socket.emit({ t: 'cat.delta', ch: 1, catSeq: 4, nodeId: 'desk', upserts: [{ ...f.codex, ...change }], removes: [] });
      await f.drawn();
      f.open();
      await f.drawn();
      assert.deepEqual([f.says(), f.typed()], [['', false, 0], 1]);
    });
  }
});

test('a terminal that opens on another run than the one of the list takes no text of the former one', async (t) => {
  const identity = { generation: '3', incarnation: 'one', shareRevision: 'first' };
  for (const change of [{}, { generation: '4' }, { incarnation: 'two' }, { shareRevision: 'second' }]) {
    await t.test(JSON.stringify(change), async (t) => {
      const f = await leaving(t, identity);
      f.open(other);
      f.open();
      await f.arrives(change);
      const same = !Object.keys(change).length;
      assert.deepEqual([f.says(), f.typed()], [same ? ['Bonjour', true, 2] : ['', false, 0], 1]);
      if (same) return;
      f.write('Autre chose');
      await f.arrives(change);
      assert.deepEqual(f.says(), ['Autre chose', false, 0], 'a text written for this run stays');
    });
  }
});

test('a share that is renewed for the same run takes no text of the former one, by the word of the site itself', async (t) => {
  const s = scenario(t);
  const node = s.node();
  const tab = await s.browser();
  let catSeq = 0;
  /** What the site tells the page of its opening. The workstation gives no revision back, as an old one. */
  const openedAs = (shareRevision?: string) => {
    const snapId = 'share-' + ++catSeq;
    node.receive({ v: 1, ch: 1, s: 2 * catSeq - 1, catSeq: 2 * catSeq - 1, t: 'cat.snapshot.part', nodeId: attachment.nodeId, snapId, part: 0, rows: [{
      sid: terminal.sid, operable: true, workStatus: 'working', generation: terminal.generation, incarnation: terminal.incarnation, ...(shareRevision && { shareRevision }) }] }, 300);
    node.receive({ v: 1, ch: 1, s: 2 * catSeq, catSeq: 2 * catSeq, t: 'cat.snapshot.end', nodeId: attachment.nodeId, snapId, partCount: 1, totalRows: 1, truncatedRows: 0 }, 180);
    tab.open(10 + catSeq);
    const { ch } = node.socket.last('term.open');
    node.receive({ t: 'term.opened', ch, ...terminal, status: 'running', latestSeq: 0, gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none', size: { cols: 80, rows: 24 } });
    return tab.socket.last('term.opened');
  };
  assert.equal('shareRevision' in openedAs(), false, 'nothing is added for a workstation without revisions');
  const former = openedAs('rev-1');
  const renewed = openedAs('rev-2');
  assert.deepEqual([former.shareRevision, renewed.shareRevision, former.generation, former.incarnation],
    ['rev-1', 'rev-2', renewed.generation, renewed.incarnation]);
  const f = await leaving(t, { generation: former.generation, incarnation: former.incarnation, shareRevision: former.shareRevision });
  f.open(other);
  f.open();
  assert.deepEqual(f.says(), ['Bonjour', true, 2]);
  await f.arrives({ ...renewed, sid: work.sid });
  assert.deepEqual([f.says(), f.typed()], [['', false, 0], 1]);
});

test('what is written after another run has opened waits for the row of that run', async (t) => {
  const former = { generation: '3', incarnation: 'one', shareRevision: 'first' };
  const next = { generation: '4', incarnation: 'two', shareRevision: 'second' };
  const publish = (f: Awaited<ReturnType<typeof leaving>>) =>
    f.socket.emit({ t: 'cat.delta', ch: 1, catSeq: 4, nodeId: 'desk', upserts: [{ ...f.codex, ...next, generation: 4 }], removes: [] });
  for (const [name, left, sent] of [['a draft', true, false], ['a doubt', true, true], ['a draft, the session still open', false, false]] as const) {
    await t.test(name, async (t) => {
      const f = await leaving(t, former);
      f.open(other);
      f.open();
      await f.arrives(next);
      f.write('Autre chose');
      if (sent) {
        f.field().closest('.compose')!.querySelector<HTMLButtonElement>('button:not([disabled])')!.click();
        const { ch } = f.socket.sent.filter((record) => record.t === 'term.open').at(-1)!;
        f.socket.emit({ ...address, ...next, ch, t: 'term.ctl.state', state: 'granted', epoch: 8 } as never);
        await f.drawn();
        assert.equal(f.typed(), 2);
      }
      if (left) f.open(other);
      publish(f);
      await f.drawn();
      f.open();
      await f.drawn();
      assert.deepEqual(f.says(), ['Autre chose', sent, sent ? 2 : 0]);
    });
  }
});

test('a page that is loaded again has a free field, and sends nothing', async (t) => {
  const f = await leaving(t);
  f.app.dispose();
  assert.equal(f.window.localStorage.length + f.window.sessionStorage.length, 0);
  const again = await page(t);
  assert.deepEqual([again.open(), again.fields()[0].readOnly], [[''], false]);
  assert.equal(again.sockets[0].sent.some((record) => record.t === 'term.in' || record.t === 'term.ctl'), false);
});

test('only the confirmed draft leaves the composer', async t => {
  const { field, write, enter, applied, grant, typed } = await conversation(t, { story: menuReview() });
  write('Check the build');
  enter();
  grant();
  assert.equal(field.value, 'Check the build');
  await applied(1);
  assert.equal(field.value, 'Check the build');
  await applied(2);
  assert.deepEqual(typed(), ['Check the build', '\r']);
  assert.equal(field.value, '');
});

test('a text leaves the page with the share it was written for', async (t) => {
  const { open, write, sockets, fields } = await page(t);
  const [socket] = sockets;
  open();
  write('private');
  open(other);
  socket.emit({ t: 'cat.delta', ch: 1, catSeq: 3, nodeId: 'desk', upserts: [{ ...work, shareRevision: 'replacement' }], removes: [] });
  assert.deepEqual(open(), [''], 'another share of the same session');
  write('private');
  const { ch } = socket.sent.filter((record) => record.t === 'term.open').at(-1)!;
  socket.emit({ t: 'term.exit', ch, sid: work.sid, reason: 'opt-out' });
  await Promise.resolve();
  assert.deepEqual(fields().map(({ value }) => value), [''], 'the session left the site');
});

test('a session that ends leaves its text to copy, and another account finds nothing', async (t) => {
  const { app, open, write, sockets, fields, list } = await page(t);
  open(other);
  write('for later');
  open();
  write('almost done');
  const { ch } = sockets[0].sent.filter((record) => record.t === 'term.open').at(-1)!;
  sockets[0].emit({ t: 'term.exit', ch, sid: work.sid });
  await Promise.resolve();
  assert.deepEqual(fields().map(({ value, disabled, readOnly }) => [value, disabled, readOnly]), [['almost done', false, true]]);
  app.switchTenant();
  sockets[1].ready();
  list();
  await flow();
  assert.deepEqual([open(), open(other)], [[''], ['']]);
});
