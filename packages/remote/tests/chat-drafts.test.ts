import { openConversation } from './fixtures/ui/browser.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { createMemoryBackend, openKeptStore } from '../../site-header/src/kept.ts';
import { QUIET_MS } from '../src/ui/chat/feed.ts';
import { createKeptDrafts, remotePersonMark, sessionDigest } from '../src/ui/chat/drafts.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import { address, browserFixture, button, opened, snapshotEnd, snapshotPart, work } from './fixtures/ui/browser.ts';
import { attachment, scenario, terminal } from './fixtures/broker/scenario.ts';
import { conversation } from './fixtures/ui/conversation.ts';
import { menuReview } from './fixtures/ui/tape.ts';
import { conversationSite, flow, mockDigest } from './fixtures/ui/site.ts';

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
  button(f.root, 'Send message').click();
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
  assert.deepEqual(f.says(), ['Bonjour', true, 3]);
  await f.arrives();
  assert.deepEqual([f.says(), f.typed()], [['Bonjour', true, 3], 1]);
  const clear = button(f.root, 'Clear here');
  const controls = clear.parentElement!;
  clear.click();
  button(controls, 'Confirm').click();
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

/** What the page shows once the terminal has opened on something else than the row. */
const closed = (f: Awaited<ReturnType<typeof leaving>>) =>
  [f.fields().length, f.root.querySelector('aside [role="status"]')!.textContent === 'The session “Build review” restarted or was shared again. Open it again from the list.', f.sockets[0].sent.filter((record) => record.t === 'term.open').length];

test('a terminal that opens on another run than the one of the list closes, and says it as the list would', async (t) => {
  const identity = { generation: '3', incarnation: 'one', shareRevision: 'first' };
  for (const change of [{}, { generation: '4' }, { incarnation: 'two' }, { shareRevision: 'second' }]) {
    await t.test(JSON.stringify(change), async (t) => {
      const f = await leaving(t, identity);
      f.open(other);
      f.open();
      await f.arrives(change);
      if (Object.keys(change).length) assert.deepEqual(closed(f), [0, true, 3]);
      else assert.deepEqual(f.says(), ['Bonjour', true, 3]);
      assert.equal(f.typed(), 1);
    });
  }
});

/** What the person copies. `answer`: when the browser says so, or that it refuses. */
function clipboard({ window }: { window: ReturnType<typeof browserFixture>['window'] }, answer: () => Promise<void> = async () => {}) {
  const copied: string[] = [];
  Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: (text: string) => { copied.push(text); return answer(); } } });
  return copied;
}
/** The texts whose session closed, with their buttons. */
const returned = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>('aside .remote-text')].map((node) =>
  ({ from: node.querySelector('p')!.textContent, take: node.querySelector('button')! }));
const said = (root: HTMLElement) => returned(root).map(({ from }) => from);

test('the text of a session that closed is given back once, and goes to no other session', async (t) => {
  const f = await leaving(t);
  const copied = clipboard(f);
  assert.deepEqual(said(f.root), []);
  f.socket.emit({ t: 'cat.delta', ch: 1, catSeq: 4, nodeId: 'desk', upserts: [], removes: [work.sid] });
  await f.drawn();
  f.open(other);
  assert.deepEqual([f.fields()[0].value, copied], ['', []]);
  assert.deepEqual(said(f.root), ['Text written for “Build review”']);
  returned(f.root)[0].take.click();
  await f.drawn();
  assert.deepEqual([copied, said(f.root), f.typed()], [['Bonjour'], [], 1]);
});

/** Two sessions with a text, then what the list says of them. */
async function written(t: TestContext, answer?: () => Promise<void>) {
  const f = await page(t);
  const copied = clipboard(f, answer);
  f.open();
  f.write('for the build');
  f.open(other);
  f.write('for the report');
  let catSeq = 2;
  return { ...f, copied, change(removes: string[], upserts: typeof work[] = []) { f.sockets[0].emit({ t: 'cat.delta', ch: 1, catSeq: ++catSeq, nodeId: 'desk', upserts, removes }); } };
}

test('a late answer of the clipboard settles its own text alone, and nothing of another account', async (t) => {
  for (const refused of [false, true]) await t.test(refused ? 'refused' : 'copied', async (t) => {
    const answers: (() => void)[] = [];
    const f = await written(t, () => new Promise((resolve, reject) => answers.push(refused ? () => reject(new Error('refused')) : resolve)));
    f.change([work.sid]);
    returned(f.root)[0].take.click();
    f.change([other.sid]);
    assert.deepEqual(said(f.root), ['Text written for “Build review”', 'Text written for “Weekly report”']);
    answers[0]();
    await flow();
    assert.deepEqual(f.copied, ['for the build'], 'never both together');
    assert.deepEqual(said(f.root), [...refused ? ['Could not copy the text written for “Build review”.'] : [], 'Text written for “Weekly report”']);
    f.change([], [{ ...work, sid: 'session-3', name: 'New one' }]);
    assert.equal(said(f.root).length, refused ? 2 : 1, 'the next list erases neither a text nor its error');
    returned(f.root).at(-1)!.take.click();
    f.app.switchTenant();
    f.sockets[1].ready();
    f.list();
    answers[1]();
    await flow();
    assert.deepEqual([f.copied.at(-1), said(f.root)], ['for the report', []]);
  });
});

test('a session that is not open and leaves the list for good gives its text back, and a cut moves nothing', async (t) => {
  await t.test('it leaves', async (t) => {
    const f = await written(t);
    f.change([], [{ ...work, name: 'Build review 2' }]);
    assert.deepEqual(said(f.root), []);
    f.change([work.sid]);
    assert.deepEqual([said(f.root), f.fields()[0].value], [['Text written for “Build review 2”'], 'for the report']);
  });
  // The open session closes with an empty list: its own text is then given back.
  for (const [name, offline, texts] of [['its workstation is away', true, []], ['the list could not be made', undefined, ['Text written for “Weekly report”']]] as const) await t.test(name, async (t) => {
    const f = await written(t);
    f.sockets[0].emit({ ...snapshotEnd(3, 'desk', 'b'), partCount: 0, totalRows: 0, offline } as never);
    assert.deepEqual(said(f.root), texts);
    f.sockets[0].emit(snapshotPart(4, 'desk', 'c', [work, other]));
    f.sockets[0].emit({ ...snapshotEnd(5, 'desk', 'c'), totalRows: 2 });
    assert.deepEqual([said(f.root), f.open()], [texts, ['for the build']]);
  });
  await t.test('the list omits some sessions', async (t) => {
    const f = await written(t);
    f.sockets[0].emit(snapshotPart(3, 'desk', 'b', [other]));
    f.sockets[0].emit(snapshotEnd(4, 'desk', 'b', 1));
    assert.deepEqual(said(f.root), []);
    f.sockets[0].emit(snapshotPart(5, 'desk', 'c', [other]));
    f.sockets[0].emit(snapshotEnd(6, 'desk', 'c'));
    assert.deepEqual(said(f.root), ['Text written for “Build review”'], 'and then none');
  });
  await t.test('it cannot be opened for a moment', async (t) => {
    const f = await written(t);
    f.change([], [{ ...work, operable: false }]);
    assert.deepEqual(said(f.root), []);
    f.change([], [work]);
    assert.deepEqual([said(f.root), f.open(), f.open(other)], [[], ['for the build'], ['for the report']]);
    f.change([], [{ ...work, operable: false }]);
    f.change([work.sid]);
    assert.deepEqual(said(f.root), ['Text written for “Build review”'], 'and it is given back once the session is gone');
  });
  await t.test('a later row without its title', async (t) => {
    const f = await page(t);
    const titled = { ...work, name: undefined, summary: { name: 'Menu review' } } as typeof work;
    const change = (catSeq: number, upserts: typeof work[], removes: string[] = []) => f.sockets[0].emit({ t: 'cat.delta', ch: 1, catSeq, nodeId: 'desk', upserts, removes });
    change(3, [titled]);
    openConversation(f.root, 'Menu review').click();
    f.write('for the menu');
    f.open(other);
    change(4, [{ ...titled, summary: { name: 'Menu audit' } } as typeof work]);
    change(5, [{ ...work, name: 'Codex' }]);
    change(6, [], [work.sid]);
    assert.deepEqual(said(f.root), ['Text written for “Menu audit”'], 'the last title that it had: the name of its tool is not one');
  });
});

test('an open session that cannot be opened for a moment keeps the text in its field', async (t) => {
  const f = await page(t);
  const row = { ...work, generation: terminal.generation, incarnation: terminal.incarnation, shareRevision: 'rev-1' };
  const publish = (catSeq: number, operable: boolean) => f.sockets[0].emit({
    t: 'cat.delta', ch: 1, catSeq, nodeId: 'desk', upserts: [{ ...row, operable }], removes: [],
  });
  publish(3, true);
  f.open(row);
  f.write('for the build');
  publish(4, false);
  assert.deepEqual(f.fields(), [], 'the conversation closes');
  assert.deepEqual(said(f.root), []);
  publish(5, true);
  assert.deepEqual(f.open(row), ['for the build']);
});

/** The openings of one run before and after its share is renewed, as the real broker tells them. The workstation gives no revision back. */
async function renewal(t: TestContext) {
  const s = scenario(t);
  const node = s.node();
  const tab = await s.browser();
  let catSeq = 0;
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
  assert.deepEqual(f.says(), ['Bonjour', true, 3]);
  await f.arrives({ ...renewed, sid: work.sid });
  let seq = 3;
  return { ...f, async publish(shareRevision: string) {
    f.socket.emit({ t: 'cat.delta', ch: 1, catSeq: ++seq, nodeId: 'desk', upserts: [{ ...f.codex, shareRevision }], removes: [] });
    await f.drawn();
  } };
}

test('a share that is renewed for the same run closes the session, and the page says so', async (t) => {
  const f = await renewal(t);
  assert.deepEqual([closed(f), f.typed()], [[0, true, 3], 1]);
  assert.ok(f.root.querySelector('[data-session-id]'), 'the list stays');
});

test('a list that is still behind does not open the session again by itself', async (t) => {
  const f = await renewal(t);
  await f.publish('rev-1');
  await f.publish('rev-1');
  assert.deepEqual(closed(f), [0, true, 3]);
});

test('once the list has caught up, the session opens with a free field', async (t) => {
  const f = await renewal(t);
  await f.publish('rev-2');
  f.open();
  await f.arrives({ shareRevision: 'rev-2' });
  assert.deepEqual([f.says(), f.typed()], [['', false, 0], 1]);
  f.write('Autre chose');
  assert.equal(f.field().value, 'Autre chose');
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
  const { app, open, write, sockets, fields, list, root, window } = await page(t);
  open(other);
  write('for later');
  open();
  write('almost done');
  const { ch } = sockets[0].sent.filter((record) => record.t === 'term.open').at(-1)!;
  sockets[0].emit({ t: 'term.exit', ch, sid: work.sid });
  await Promise.resolve();
  assert.deepEqual(fields().map(({ value, disabled, readOnly }) => [value, disabled, readOnly]), [['almost done', false, true]]);
  const copied = clipboard({ window });
  button(root, 'Take my text back').click();
  await flow();
  assert.deepEqual([copied, root.querySelector('.note')!.textContent], [['almost done'], 'Copied']);
  app.switchTenant();
  sockets[1].ready();
  list();
  await flow();
  assert.deepEqual([open(), open(other)], [[''], ['']]);
});

test('installed kept draft survives reload without sending and is given back when share changes', async (t) => {
  mockDigest(t);
  const backend = createMemoryBackend();
  const person = await remotePersonMark('sentropic', 'owner-1');
  const row = { ...work, generation: '3', incarnation: 'inc-1', shareRevision: 'rev-1' };
  const store1 = openKeptStore({ installed: true, backend, channel: null, now: () => 5_000 });
  const kept1 = createKeptDrafts({ kept: store1, now: () => 5_000, schedule: () => () => {} });
  await kept1.sync(person, 90_000);
  const f1 = browserFixture();
  const site1 = conversationSite();
  const app1 = mountRemote(f1.root, { ...f1, fetchImpl: site1.fetch, keptDrafts: kept1 });
  f1.sockets[0].ready();
  f1.sockets[0].emit(snapshotPart(1, 'desk', 'a', [row]));
  f1.sockets[0].emit(snapshotEnd(2, 'desk', 'a'));
  openConversation(f1.root, row.name!).click();
  const field1 = f1.root.querySelector<HTMLTextAreaElement>('#conversation textarea')!;
  field1.value = 'Survives restart';
  field1.dispatchEvent(new f1.window.Event('input', { bubbles: true }) as unknown as Event);
  await flow();
  await kept1.flushAll();
  app1.dispose(); kept1.dispose(); store1.close(); await f1.window.happyDOM.close();

  // Reopen with same share: text comes back in the field and zero frames leave automatically.
  const store2 = openKeptStore({ installed: true, backend, channel: null, now: () => 6_000 });
  const kept2 = createKeptDrafts({ kept: store2, now: () => 6_000, schedule: () => () => {} });
  await kept2.sync(person, 90_000);
  const f2 = browserFixture();
  const app2 = mountRemote(f2.root, { ...f2, fetchImpl: conversationSite().fetch, keptDrafts: kept2 });
  f2.sockets[0].ready();
  f2.sockets[0].emit(snapshotPart(1, 'desk', 'a', [row]));
  f2.sockets[0].emit(snapshotEnd(2, 'desk', 'a'));
  await flow();
  openConversation(f2.root, row.name!).click();
  await flow();
  assert.equal(f2.root.querySelector<HTMLTextAreaElement>('#conversation textarea')!.value, 'Survives restart');
  assert.equal(f2.sockets[0].sent.some((r) => r.t === 'term.in' || r.t === 'term.ctl'), false);
  app2.dispose(); kept2.dispose(); store2.close(); await f2.window.happyDOM.close();

  // Reopen with a new shareRevision: text is given back to copy and never enters the new share.
  const store3 = openKeptStore({ installed: true, backend, channel: null, now: () => 7_000 });
  const kept3 = createKeptDrafts({ kept: store3, now: () => 7_000, schedule: () => () => {} });
  await kept3.sync(person, 90_000);
  const f3 = browserFixture();
  const copied = clipboard(f3);
  const app3 = mountRemote(f3.root, { ...f3, fetchImpl: conversationSite().fetch, keptDrafts: kept3 });
  t.after(async () => { app3.dispose(); kept3.dispose(); store3.close(); await f3.window.happyDOM.close(); });
  const renewed = { ...row, shareRevision: 'rev-2' };
  f3.sockets[0].ready();
  f3.sockets[0].emit(snapshotPart(1, 'desk', 'a', [renewed]));
  f3.sockets[0].emit(snapshotEnd(2, 'desk', 'a'));
  await flow();
  assert.deepEqual(said(f3.root), ['Text written for “Build review”']);
  openConversation(f3.root, renewed.name!).click();
  assert.equal(f3.root.querySelector<HTMLTextAreaElement>('#conversation textarea')!.value, '');
  returned(f3.root)[0].take.click();
  await flow();
  assert.deepEqual(copied, ['Survives restart']);
  assert.equal(backend.data.texts.size, 0);
});

test('restored left draft shows may-have-arrived notice and disappears silently if already in the thread', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  mockDigest(t);
  const row = { ...work, generation: '3', incarnation: 'inc-1', shareRevision: 'rev-1' };
  const digest = await sessionDigest('desk', row);
  const person = await remotePersonMark('sentropic', 'owner-1');
  for (const [sentAfter, expectedText, expectedNotice] of [
    [false, 'Check deploy', messages['chat.mayHaveArrived'].en],
    [true, '', ''],
  ] as const) {
    const backend = createMemoryBackend();
    const store = openKeptStore({ installed: true, backend, channel: null, now: () => 20_000 });
    const synced = await store.syncOwner({ person, sessionEndsAt: 90_000 });
    await store.putText('remote-draft:' + digest, {
      digest, text: 'Check deploy', title: 'Build review', updatedAt: 10_000,
      state: 'left', leftAt: 10_000, wasEmpty: sentAfter, windowId: 'prev',
    }, { person, generation: synced!.generation });
    const keptDrafts = createKeptDrafts({ kept: store, now: () => 20_000, schedule: () => () => {} });
    await keptDrafts.sync(person, 90_000);
    const f = browserFixture();
    const site = conversationSite();
    const app = mountRemote(f.root, { ...f, fetchImpl: site.fetch, keptDrafts });
    f.sockets[0].ready();
    f.sockets[0].emit(snapshotPart(1, 'desk', 'a', [row]));
    f.sockets[0].emit(snapshotEnd(2, 'desk', 'a'));
    await flow();
    openConversation(f.root, row.name!).click();
    f.sockets[0].emit({ ...opened, generation: row.generation, incarnation: row.incarnation, shareRevision: row.shareRevision, chatViewRef: 'v'.repeat(32) });
    await flow();
    await site.say({ state: 'capabilities', revision: 1, readyForInput: true, structuredDeltas: 'installed-qualified', literalInput: 'unavailable' });
    await site.tell([{
      type: 'status', streamId: 'turn-1', sequence: 1,
      data: { state: 'user_message', message: { id: 'm1', role: 'user', content: 'Check deploy', createdAt: new Date(11_000).toISOString() } },
    } as never]);
    t.mock.timers.tick(QUIET_MS);
    await flow();
    await new Promise<void>((resolve) => { f.window.requestAnimationFrame(() => resolve()); });
    await flow();
    await new Promise<void>((resolve) => { f.window.requestAnimationFrame(() => resolve()); });
    const field = f.root.querySelector<HTMLTextAreaElement>('#conversation textarea')!;
    assert.equal(field.value, expectedText);
    assert.equal(field.readOnly, false);
    const warning = [...f.root.querySelectorAll('#conversation [role="status"]')]
      .filter((notice) => notice.textContent?.trim() === messages['chat.mayHaveArrived'].en);
    assert.equal(warning.length, expectedNotice ? 1 : 0);
    if (expectedNotice) assert.ok(warning[0].closest('.compose'));
    assert.equal(backend.data.texts.size, sentAfter ? 0 : 1);
    app.dispose(); keptDrafts.dispose(); store.close(); await f.window.happyDOM.close();
  }
});
