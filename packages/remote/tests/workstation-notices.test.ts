import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { CatalogueRow } from '../src/catalogue/read-model.ts';
import type { TrunkRecord } from '../src/broker/protocol.ts';
import { attachment, scenario, terminal } from './fixtures/broker/scenario.ts';

// What a workstation says beside its list (`x-sx-summary`, `x-workstation-name`, CM-RECORDS.md), as the page of
// #1345 reads it: `row.summary` and `workstationName` on `cat.snapshot.end` (`src/ui/catalogue/view.ts`).
const share = 'aaaaaaaaaaaaaaaaaaaaaa';
const said = { name: 'Release checks', state: 'waiting', lastLine: 'May I run the tests?' };
const summary = (fields: object = {}) =>
  ({ t: 'x-sx-summary', ch: 0, v: 1, s: 34, sid: terminal.sid, shareRevision: share, ...said, ...fields }) as unknown as TrunkRecord;
const named = (name: unknown) => ({ t: 'x-workstation-name', ch: 0, v: 1, s: 35, name }) as unknown as TrunkRecord;
const row = (fields: object = {}) => ({ operable: true, workStatus: 'working', ...terminal, shareRevision: share, ...fields }) as CatalogueRow;
type Page = Awaited<ReturnType<ReturnType<typeof scenario>['browser']>>;
const flow = () => new Promise((resolve) => { setImmediate(resolve); });
type Shown = readonly (CatalogueRow & { summary?: unknown })[];

/** The page gives room again for all it has received, as the real one does. */
function reader(page: Page, first = true) {
  const granted = { seq: 0, bytes: 0 };
  const seen = () => page.socket.frames.filter(({ ch }) => ch === 1);
  const sent = () => seen().reduce((sum, frame) => sum + Buffer.byteLength(JSON.stringify(frame)), 0);
  /** Room for `records` more records than the page has read, and for `limit` bytes in all. */
  const room = (records = 8, limit?: number) => {
    const read = seen().length, through = sent();
    granted.seq = Math.max(granted.seq, read + records);
    granted.bytes = Math.max(granted.bytes, limit ?? through + 131_072);
    page.send({ t: 'credit', ch: 1, receivedThroughSeq: read, receivedThroughBytes: through, sendLimitSeq: granted.seq, sendLimitBytes: granted.bytes });
    return granted.bytes;
  };
  const acknowledge = () => { room(); };
  if (first) acknowledge();
  return {
    acknowledge,
    room,
    sent,
    shown: () => page.socket.last('cat.snapshot.part').rows as Shown,
    end: () => page.socket.last('cat.snapshot.end') as unknown as Record<string, unknown>,
    lists: () => page.socket.all('cat.snapshot.end').length,
  };
}

async function listed(t: TestContext, rows = [row()], extra: Parameters<typeof scenario>[2] = {}, first = true) {
  const s = scenario(t, undefined, extra);
  const page = await s.browser();
  const seen = reader(page, first);
  let snapshots = 0;
  let catSeq = 0;
  const list = (node: ReturnType<typeof s.node>, wanted = rows) => {
    const snapId = 'snapshot-' + ++snapshots;
    // As the workstation sends it: 16 rows a part.
    const parts = Array.from({ length: Math.ceil(wanted.length / 16) }, (_, part) => wanted.slice(part * 16, part * 16 + 16));
    parts.forEach((part, index) => node.receive({ v: 1, ch: 1, s: 1, catSeq: ++catSeq, t: 'cat.snapshot.part', nodeId: attachment.nodeId, snapId, part: index, rows: part } as TrunkRecord, 300));
    node.receive({ v: 1, ch: 1, s: 2, catSeq: ++catSeq, t: 'cat.snapshot.end', nodeId: attachment.nodeId, snapId, partCount: parts.length, totalRows: wanted.length, truncatedRows: 0 } as TrunkRecord, 180);
  };
  const node = s.node();
  list(node);
  const settle = (ms = 0) => { s.clock.advance(ms); seen.acknowledge(); };
  return { ...s, page, node, list, settle, ...seen };
}

test('the state of a session is said on its row', async (t) => {
  const { node, settle, shown, page } = await listed(t);
  assert.equal(shown()[0].summary, undefined);
  node.receive(summary());
  settle();
  assert.equal(node.socket.closed, undefined);
  assert.deepEqual(shown(), [{ ...shown()[0], sid: terminal.sid, summary: said }]);
  assert.equal(page.socket.closed, undefined);
});

test('a summary that comes before its row waits for it', async (t) => {
  const { node, settle, shown, list } = await listed(t, []);
  node.receive(summary());
  settle();
  list(node, [row()]);
  settle();
  assert.deepEqual(shown()[0].summary, said);
});

test('a summary of another share, or that breaks the rules, is not shown and ends nothing', async (t) => {
  const { node, settle, shown, lists } = await listed(t);
  for (const fields of [{ sid: 'other' }, { shareRevision: 'b'.repeat(22) }]) node.receive(summary(fields));
  settle(5_000);
  assert.equal(shown()[0].summary, undefined);
  const before = lists();
  for (const fields of [{ sid: 1 }, { sid: terminal.sid + 'x'.repeat(64) }, { shareRevision: '' }, { shareRevision: share + '\n' },
    { name: 'n'.repeat(81) }, { name: '   ' }, { name: 'a\u202eb' }, { name: undefined }, { lastLine: 'l'.repeat(161) },
    { lastLine: 'two\nlines' }, { lastLine: 'a\ud800' }, { lastLine: 'a\u2028b' }, { state: 'dangerous' }, { state: undefined }]) {
    node.receive(summary(fields));
  }
  settle(5_000);
  assert.equal(shown()[0].summary, undefined);
  assert.equal(lists(), before, 'nothing to say again');
  assert.equal(node.socket.closed, undefined);
});

test('a session that writes sends one list per second, the last word included', async (t) => {
  const { node, settle, shown, lists } = await listed(t);
  node.receive(summary({ lastLine: 'word 0' }));
  settle();
  const before = lists();
  for (let i = 1; i <= 20; i++) { node.receive(summary({ lastLine: `word ${i}` })); settle(100); }
  assert.ok(lists() - before <= 2, `${lists() - before} lists in 2 s`);
  settle(1_000);
  assert.deepEqual(shown()[0].summary, { ...said, lastLine: 'word 20' });
});

test('the open terminal and its share stay when only the state changes', async (t) => {
  const { node, page, settle } = await listed(t);
  page.open();
  node.opened(node.socket.last('term.open').ch);
  node.receive(summary());
  settle();
  assert.deepEqual([page.socket.all('term.exit'), page.socket.all('err')], [[], []]);
});

test('nothing is said any more of a workstation that is gone, nor by its next link before it speaks', async (t) => {
  const s = await listed(t);
  s.node.receive(summary());
  s.node.receive(named('Bureau de Zoé 🌻'));
  s.settle();
  assert.equal(s.end().workstationName, 'Bureau de Zoé 🌻');
  s.node.drop();
  s.acknowledge();
  assert.deepEqual([s.end().offline, s.end().workstationName], [true, undefined]);
  const back = s.dialTrunk();
  let catSeq = 0;
  const send = (record: object, bytes: number) => back.link!.receive({ v: 1, ch: 1, s: 1, catSeq: ++catSeq, nodeId: attachment.nodeId, snapId: 'back', ...record } as TrunkRecord, bytes);
  send({ t: 'cat.snapshot.part', part: 0, rows: [row()] }, 300);
  send({ t: 'cat.snapshot.end', partCount: 1, totalRows: 1, truncatedRows: 0 }, 180);
  s.acknowledge();
  assert.deepEqual([s.end().offline, s.end().workstationName, s.shown()[0].summary], [undefined, undefined, undefined]);
});

test('what is said goes when no page watches any more, and is said again to the next watch', async (t) => {
  const s = await listed(t);
  s.node.receive(summary());
  s.node.receive(named('Bureau'));
  s.settle();
  s.page.drop();
  assert.equal(s.node.socket.last('watch.stop').t, 'watch.stop');
  // Said while nobody watches: the workstation says it again after its next `watch.start`.
  s.node.receive(summary({ lastLine: 'unseen' }));
  const next = reader(await s.browser());
  assert.equal(s.node.socket.frames.filter(({ t: type }) => type === 'watch.start').length, 2);
  s.list(s.node);
  s.clock.advance(5_000);
  next.acknowledge();
  assert.deepEqual([next.end().workstationName, next.shown()[0].summary], [undefined, undefined]);
  s.node.receive(summary());
  s.node.receive(named('Bureau'));
  s.clock.advance(0);
  next.acknowledge();
  assert.deepEqual([next.end().workstationName, next.shown()[0].summary], ['Bureau', said]);
});

test('what is said of a session goes with its row, and with a list that fails until the workstation says it again', async (t) => {
  const s = await listed(t);
  s.node.receive(summary());
  s.node.receive(named('Bureau'));
  s.settle();
  // A second word waits for its second when the list fails: neither is said after the failure.
  s.node.receive(summary({ lastLine: 'pending' }));
  s.node.receive({ v: 1, t: 'err', ch: 1, s: 3, code: 'catalogue-too-large', retryable: false } as unknown as TrunkRecord);
  s.settle();
  assert.deepEqual([s.end().totalRows, s.end().workstationName], [0, undefined]);
  s.list(s.node);
  s.settle();
  const lists = s.lists();
  s.settle(5_000);
  assert.equal(s.lists(), lists, 'nothing said before the failure comes after it');
  assert.deepEqual([s.end().workstationName, s.shown()[0].summary], [undefined, undefined]);
  s.node.receive(summary());
  s.node.receive(named('Bureau'));
  s.settle(1_000);
  assert.deepEqual([s.end().workstationName, s.shown()[0].summary], ['Bureau', said]);
  s.list(s.node, []);
  s.settle(5_000);
  s.list(s.node);
  s.settle(5_000);
  assert.deepEqual([s.end().totalRows, s.shown()[0].summary], [1, undefined]);
});

test('only a name that a person can have chosen is given', async (t) => {
  for (const name of ['', '   ', 'two\nlines', 'x'.repeat(65), 'é'.repeat(33), 'a\u202eb', 'a\ud800', 'a\u2029b', 7, undefined,
    ' NODE ', attachment.tenantId, attachment.enrolmentRef, attachment.meshId.toUpperCase()]) {
    const { node, settle, end, lists } = await listed(t);
    const before = lists();
    node.receive(named(name));
    settle(5_000);
    assert.deepEqual([end().workstationName, lists()], [undefined, before], JSON.stringify(name));
    assert.equal(node.socket.closed, undefined);
  }
  const { node, settle, end } = await listed(t);
  node.receive(named('é'.repeat(32)));
  settle();
  assert.equal(end().workstationName, 'é'.repeat(32), '64 bytes');
});

test('a row takes its summary only if its part fits 8,192 bytes with the largest envelope, escapes and letters counted', async (t) => {
  // The largest part that could carry this row: sequence, list and part numbers at their widest (`broker/notices.ts`).
  const envelope = Buffer.byteLength(JSON.stringify({ v: 1, ch: 1, s: Number.MAX_SAFE_INTEGER, catSeq: Number.MAX_SAFE_INTEGER,
    nodeId: attachment.nodeId, snapId: String(Number.MAX_SAFE_INTEGER), t: 'cat.snapshot.part', part: 32, rows: [] }));
  // 80 letters of two bytes each, and 160 signs that JSON escapes.
  const told = { ...said, name: 'é'.repeat(80), lastLine: '\\'.repeat(80) + '"'.repeat(80) };
  const bytes = (label: number) => Buffer.byteLength(JSON.stringify({ ...row({ workspaceLabel: 'w'.repeat(label) }), summary: told }));
  for (const [part, kept] of [[8_192, true], [8_193, false]] as const) {
    const label = part - envelope - bytes(0);
    assert.equal(envelope + bytes(label), part, 'the fixture is exact');
    const { node, settle, shown, page } = await listed(t, [row({ workspaceLabel: 'w'.repeat(label) })]);
    node.receive(summary(told));
    settle();
    assert.equal(shown()[0].summary !== undefined, kept, String(part));
    assert.ok(page.socket.frames.every((frame) => Buffer.byteLength(JSON.stringify(frame)) <= 8192));
    assert.equal(page.socket.closed, undefined);
  }
});
test('only a share revision of the shape the workstation gives takes a summary', async (t) => {
  const { node, settle, shown } = await listed(t, [row({ shareRevision: 'r' })]);
  node.receive(summary({ shareRevision: 'r' }));
  settle(5_000);
  assert.equal(shown()[0].summary, undefined);
});

test('a share revoked, excluded or closed by its workstation loses its summary until the next one', async (t) => {
  for (const withdrawn of [{ instanceStatus: 'revoked' }, { excluded: true }, { operable: false }]) {
    const s = await listed(t);
    s.node.receive(summary());
    s.settle();
    s.list(s.node, [row(withdrawn)]);
    s.settle(5_000);
    assert.equal(s.shown()[0].summary, undefined, JSON.stringify(withdrawn));
    s.list(s.node);
    s.settle(5_000);
    assert.equal(s.shown()[0].summary, undefined, 'what was said went with the share');
    s.node.receive(summary());
    s.settle(5_000);
    assert.deepEqual(s.shown()[0].summary, said);
  }
});

test('a share that leaves the list or changes while its workspaces are checked loses its summary at once', async (t) => {
  for (const next of [[row({ sid: 'sid-b', workspaceId: 'ws-b' })], [row({ workspaceId: 'ws-b' })]]) {
    const verifyWorkspace = async ({ workspaceId }: { workspaceId: string }) =>
      workspaceId === 'ws-a' ? { workspaceId, name: 'A' } : await new Promise<null>(() => {});
    const s = await listed(t, [row({ workspaceId: 'ws-a' })], { verifyWorkspace });
    await flow();
    s.node.receive(summary());
    s.settle();
    await flow();
    s.settle();
    assert.deepEqual(s.shown()[0].summary, said);
    s.list(s.node, next);
    s.node.receive(summary({ lastLine: 'after' }));
    s.settle(5_000);
    await flow();
    s.settle();
    assert.deepEqual(s.shown().map(({ sid, summary: told }) => [sid, told]), [[terminal.sid, undefined]], JSON.stringify(next));
  }
});

test('512 rows with long summaries still fit the 32 parts that the page reads, waiting sessions first', async (t) => {
  const pad = 'w'.repeat(150);
  const rows = Array.from({ length: 512 }, (_, i) => row({ sid: 'sid-' + String(i).padStart(3, '0'), workspaceLabel: pad }));
  const s = await listed(t, rows);
  for (const [i, { sid }] of rows.entries()) {
    s.node.receive(summary({ sid, name: 'n'.repeat(80), lastLine: 'l'.repeat(160), state: i % 2 ? 'busy' : 'waiting' }));
  }
  // Small grants: the page gives room for one record at a time.
  for (let i = 0; i < 2_000 && !s.page.socket.closed; i++) {
    s.clock.advance(100);
    s.room(1);
  }
  const ends = s.page.socket.all('cat.snapshot.end') as unknown as Record<string, number | string>[];
  const last = ends.at(-1)!;
  assert.ok(Number(last.snapId) > Number(ends[0]!.snapId), 'a list with summaries was sent');
  const parts = s.page.socket.all('cat.snapshot.part').filter(({ snapId }) => snapId === last.snapId) as unknown as { part: number; rows: Shown }[];
  assert.ok(parts.length <= 32 && parts.every(({ part }) => part < 32), parts.length + ' parts');
  const shown = parts.flatMap(({ rows: part }) => part);
  assert.equal(shown.length, 512, 'every row');
  const told = shown.filter(({ summary: said }) => said);
  assert.ok(told.length > 0, 'some summaries');
  const waiting = shown.filter((_, i) => i % 2 === 0);
  assert.ok(told.every(({ summary: said }) => (said as { state: string }).state === 'waiting') || waiting.every(({ summary: said }) => said),
    'the waiting sessions first');
  assert.equal(s.page.socket.closed, undefined);
});

test('a list that waits for room says nothing that ended meanwhile, nor the name of the next link', async (t) => {
  const rows = Array.from({ length: 40 }, (_, i) => row({ sid: 'sid-' + String(i).padStart(2, '0') }));
  const s = await listed(t, rows, {}, false);
  for (const { sid } of rows) s.node.receive(summary({ sid }));
  s.node.receive(named('Bureau'));
  s.clock.advance(1_000);
  // Room for the first part only: the list with the summaries waits after it.
  s.room(1);
  const paused = s.page.socket.last('cat.snapshot.part') as unknown as { snapId: string; rows: Shown };
  assert.deepEqual(paused.rows[0]!.summary, said);
  s.node.drop();
  const back = s.dialTrunk();
  let catSeq = 0;
  const send = (record: object, bytes: number) => back.link!.receive({ v: 1, ch: 1, s: 1, catSeq: ++catSeq, nodeId: attachment.nodeId, snapId: 'back', ...record } as TrunkRecord, bytes);
  for (let part = 0; part < 3; part++) send({ t: 'cat.snapshot.part', part, rows: rows.slice(part * 16, part * 16 + 16) }, 300);
  send({ t: 'cat.snapshot.end', partCount: 3, totalRows: 40, truncatedRows: 0 }, 180);
  back.link!.receive(named('Autre'));
  s.clock.advance(1_000);
  for (let i = 0; i < 8; i++) s.room(8);
  const rest = s.page.socket.all('cat.snapshot.part').filter(({ snapId }) => snapId === paused.snapId).slice(1) as unknown as { rows: Shown }[];
  assert.ok(rest.length >= 2);
  assert.deepEqual(rest.flatMap(({ rows: part }) => part).filter(({ summary: told }) => told), [], 'no summary of the link that went');
  const end = s.page.socket.all('cat.snapshot.end').find(({ snapId }) => snapId === paused.snapId) as unknown as Record<string, unknown>;
  assert.equal(end.workstationName, undefined, 'nor the name of the next one');
  assert.equal(s.end().workstationName, 'Autre');
});

test('the name of the workstation is paid for with the end of its list', async (t) => {
  const s = await listed(t, [row()], {}, false);
  s.node.receive(named('Bureau'));
  s.clock.advance(1_000);
  // Room comes one byte at a time: the end of the list goes once it fits with its name.
  for (let limit = 0; s.page.socket.all('cat.snapshot.end').length === 0 && limit < 4_000; limit++) {
    s.room(8, limit);
    assert.ok(s.sent() <= limit, `${s.sent()} bytes sent for ${limit} granted`);
  }
  assert.equal(s.end().workstationName, 'Bureau');
  assert.equal(s.page.socket.closed, undefined);
});

test('a row without a share revision takes no summary and keeps that of the others', async (t) => {
  const { node, settle, shown, page } = await listed(t, [row(), row({ sid: 'sid-z', shareRevision: undefined })]);
  node.receive(summary());
  settle();
  assert.deepEqual(shown().map(({ summary: told }) => told), [said, undefined]);
  assert.equal(page.socket.closed, undefined);
});

test('a row whose generation no terminal can have takes no summary, and its notice throws nothing from the timer', async (t) => {
  // As it can come from the wire: an object whose `toString` is not a function has no string form.
  const { node, settle, shown, page } = await listed(t, [row({ generation: { toString: 1 } })]);
  node.receive(summary());
  assert.doesNotThrow(() => settle(5_000));
  assert.equal(shown()[0].summary, undefined);
  assert.deepEqual([page.socket.closed, node.socket.closed], [undefined, undefined]);
});

test('a link that comes back says nothing under the approval of the previous one while its workspaces are checked', async (t) => {
  let refuse: ((value: null) => void) | undefined;
  let lookups = 0;
  // The first link is approved; the role of the owner ends before the second one, whose lookup waits, then refuses.
  const verifyWorkspace = async ({ workspaceId }: { workspaceId: string }) =>
    ++lookups === 1 ? { workspaceId, name: 'A' } : await new Promise<null>((resolve) => { refuse = resolve; });
  const s = await listed(t, [row({ workspaceId: 'ws-a' })], { verifyWorkspace });
  await flow();
  s.node.receive(summary());
  s.settle();
  await flow();
  s.settle();
  assert.deepEqual(s.shown()[0].summary, said);
  const from = s.page.socket.frames.length;
  s.node.drop();
  const back = s.dialTrunk();
  let catSeq = 0;
  const send = (record: object, bytes: number) => back.link!.receive({ v: 1, ch: 1, s: 1, catSeq: ++catSeq, nodeId: attachment.nodeId, snapId: 'back', ...record } as TrunkRecord, bytes);
  send({ t: 'cat.snapshot.part', part: 0, rows: [row({ workspaceId: 'ws-a' })] }, 300);
  send({ t: 'cat.snapshot.end', partCount: 1, totalRows: 1, truncatedRows: 0 }, 180);
  back.link!.receive(summary({ lastLine: 'Said on the second link.' }));
  for (let i = 0; i < 5; i++) { await flow(); s.settle(1_000); }
  refuse!(null);
  await flow();
  s.settle(5_000);
  const parts = s.page.socket.frames.slice(from).filter(({ t: type }) => type === 'cat.snapshot.part');
  assert.doesNotMatch(JSON.stringify(parts), /Said on the second link/, 'in no part, before or after the refusal');
  assert.deepEqual([s.page.socket.closed, back.socket.closed], [undefined, undefined]);
});

test('a share that its workstation withdraws says nothing more before its list, to any page or waiting part', async (t) => {
  const told = (frames: readonly { t: string }[]) => frames.filter(({ t: type }) => type === 'cat.snapshot.part')
    .flatMap((part) => (part as unknown as { rows: Shown }).rows).filter((shown) => shown.sid === terminal.sid && shown.summary);
  for (const withdraw of ['excluded', 'opt-out'] as const) {
    // The session is the 18th row, in sid order: in the second part, which waits on the second page.
    const rows = [...Array.from({ length: 17 }, (_, i) => row({ sid: 'other-' + String(i).padStart(2, '0') })), row()];
    const s = await listed(t, rows);
    const second = await s.browser();
    const other = reader(second, false);
    for (const { sid } of rows) s.node.receive(summary({ sid }));
    s.settle(1_000);
    other.room(1);
    assert.deepEqual(s.shown().at(-1)!.summary, said, withdraw);
    assert.deepEqual(told(second.socket.frames), [], 'the part of the session waits');
    s.page.open();
    const ch = s.node.socket.last('term.open').ch;
    s.node.opened(ch);
    const mark = s.page.socket.frames.length;
    const lists = other.lists();
    // The workstation withdraws the share and says it before its next list, which does not come here.
    s.node.receive((withdraw === 'excluded' ? { v: 1, t: 'err', ch, s: 40, code: 'excluded', retryable: false }
      : { v: 1, t: 'term.closed', ch, s: 40, sid: terminal.sid, reason: 'opt-out' }) as unknown as TrunkRecord);
    s.node.receive(summary({ lastLine: 'After the withdrawal.' }));
    s.settle(5_000);
    for (let i = 0; i < 6; i++) other.room(8);
    assert.ok(other.lists() > lists, 'the waiting list went on');
    assert.deepEqual(told(s.page.socket.frames.slice(mark)), [], withdraw + ': the page of the terminal');
    assert.deepEqual(told(second.socket.frames), [], withdraw + ': the other page, its waiting part included');
    assert.deepEqual([s.node.socket.closed, s.page.socket.closed, second.socket.closed], [undefined, undefined, undefined]);
  }
});

test('a waiting part says only a summary still kept for its share, even once the same revision comes back', async (t) => {
  const rows = Array.from({ length: 40 }, (_, i) => row({ sid: 'sid-' + String(i).padStart(2, '0') }));
  const s = await listed(t, rows, {}, false);
  for (const { sid } of rows) s.node.receive(summary({ sid }));
  s.clock.advance(1_000);
  // Room for the first part only: the second one, with the session sid-20, waits.
  s.room(1);
  const paused = s.page.socket.last('cat.snapshot.part') as unknown as { snapId: string; rows: Shown };
  assert.deepEqual(paused.rows[0]!.summary, said);
  // The list revokes that session, then gives it back under the same revision on the same watch: nothing new is said of it.
  s.list(s.node, rows.map((one, i) => i === 20 ? { ...one, instanceStatus: 'revoked' } : one));
  s.list(s.node, rows);
  for (let i = 0; i < 12; i++) s.room(8);
  const parts = s.page.socket.all('cat.snapshot.part') as unknown as { snapId: string; rows: Shown }[];
  const rest = parts.filter(({ snapId }) => snapId === paused.snapId).slice(1);
  assert.ok(rest.length >= 2, 'the waiting list went on');
  const of20 = (some: { rows: Shown }[]) => some.flatMap(({ rows: part }) => part).filter(({ sid, summary: told }) => sid === 'sid-20' && told);
  assert.deepEqual(of20(rest), [], 'the waiting part');
  assert.deepEqual(of20(parts.filter(({ snapId }) => snapId === s.end().snapId)), [], 'the last list, until it is said again');
  assert.equal(s.page.socket.closed, undefined);
});

test('a list that waits for room ends offline once its workstation is gone, with nothing said beside it', async (t) => {
  // 128 short rows: eight parts take the whole window of the page, and the end waits. No extension at all, as rc.16.
  const rows = Array.from({ length: 128 }, (_, i) => ({ sid: 'sid-' + String(i).padStart(3, '0'), operable: true, workStatus: 'working' }) as CatalogueRow);
  const s = await listed(t, rows, {}, false);
  s.room(8);
  const parts = s.page.socket.all('cat.snapshot.part');
  assert.deepEqual([parts.length, s.lists()], [8, 0]);
  s.node.drop();
  // One more record: the end of the waiting list is the first thing the page reads after the cut.
  s.room(1);
  const end = s.page.socket.all('cat.snapshot.end')[0] as unknown as Record<string, unknown> | undefined;
  assert.deepEqual([end?.snapId, end?.offline, end?.workstationName], [parts[0]!.snapId, true, undefined]);
  assert.equal(s.page.socket.closed, undefined);
});

test('a withdrawal of a session that nothing was said of sends no list', async (t) => {
  // A page that tries again and again to open an excluded session gets no list for each refusal.
  const s = await listed(t);
  s.page.open();
  const ch = s.node.socket.last('term.open').ch;
  s.node.opened(ch);
  s.settle();
  const lists = s.lists();
  s.node.receive({ v: 1, t: 'err', ch, s: 40, code: 'excluded', retryable: false } as unknown as TrunkRecord);
  s.settle(5_000);
  assert.equal(s.lists(), lists);
  assert.equal(s.node.socket.closed, undefined);
});

test('a share withdrawn while its list still gives it stays refused, however many other shares come and go', async (t) => {
  // The list that crossed the withdrawal still gives the share under the same revision: nothing may be said of it.
  const s = await listed(t);
  s.page.open();
  s.node.receive({ v: 1, t: 'err', ch: s.node.socket.last('term.open').ch, s: 40, code: 'excluded', retryable: false } as unknown as TrunkRecord);
  s.list(s.node);
  // 512 other shares, each withdrawn by its workstation, then gone from its list: what refused them goes with them.
  for (let i = 0; i < 512; i++) {
    const other = { sid: 'sid-' + String(i).padStart(3, '0'), generation: terminal.generation, incarnation: terminal.incarnation };
    s.list(s.node, [row(), row(other)]);
    s.page.open(2, other);
    s.node.receive({ v: 1, t: 'err', ch: s.node.socket.last('term.open').ch, s: 40, code: 'excluded', retryable: false } as unknown as TrunkRecord);
    s.list(s.node);
  }
  s.node.receive(summary());
  s.settle(5_000);
  s.settle(5_000);
  assert.deepEqual([s.shown().length, s.shown()[0].summary], [1, undefined]);
  assert.deepEqual([s.node.socket.closed, s.page.socket.closed], [undefined, undefined]);
});

test('a share given and withdrawn again and again says only its current revision, to a stalled page and after a redial', async (t) => {
  const revision = (k: number) => ('r' + String(k).padStart(3, '0')).padEnd(22, 'x');
  const fillers = Array.from({ length: 17 }, (_, i) => row({ sid: 'other-' + String(i).padStart(2, '0') }));
  const at = (k: number) => [...fillers, row({ shareRevision: revision(k) })];
  const s = await listed(t, at(0));
  s.node.receive(summary({ shareRevision: revision(0), lastLine: 'Said of ' + revision(0) }));
  s.settle(1_000);
  // A second page reads the first part of its list; the part of the session waits through every rotation.
  const stalled = await s.browser();
  const late = reader(stalled, false);
  late.room(1);
  let host: Pick<typeof s.node, 'receive' | 'socket'> = s.node;
  let list = (rows: CatalogueRow[]) => { s.list(s.node, rows); };
  const withdrawn: { revision: string; from: [number, number] }[] = [];
  for (let k = 0; k < 24; k++) {
    if (k === 12) {
      // The link goes and comes back in the middle; the next one numbers its lists from 1.
      s.node.drop();
      const back = s.dialTrunk();
      host = { receive: (record, bytes) => back.link!.receive(record, bytes), socket: back.socket };
      let catSeq = 0, snapshots = 0;
      list = (wanted) => {
        const snapId = 'back-' + ++snapshots;
        const parts = Array.from({ length: Math.ceil(wanted.length / 16) }, (_, part) => wanted.slice(part * 16, part * 16 + 16));
        parts.forEach((part, index) => host.receive({ v: 1, ch: 1, s: 1, catSeq: ++catSeq, t: 'cat.snapshot.part', nodeId: attachment.nodeId, snapId, part: index, rows: part } as TrunkRecord, 300));
        host.receive({ v: 1, ch: 1, s: 2, catSeq: ++catSeq, t: 'cat.snapshot.end', nodeId: attachment.nodeId, snapId, partCount: parts.length, totalRows: wanted.length, truncatedRows: 0 } as TrunkRecord, 180);
      };
    }
    list(at(k));
    host.receive(summary({ shareRevision: revision(k), lastLine: 'Said of ' + revision(k) }));
    s.settle(1_000);
    const opens = host.socket.all('term.open').length;
    s.page.open(2 + k);
    assert.equal(host.socket.all('term.open').length, opens + 1, 'opened again at ' + revision(k));
    const ch = host.socket.last('term.open').ch;
    withdrawn.push({ revision: revision(k), from: [s.page.socket.frames.length, stalled.socket.frames.length] });
    host.receive({ v: 1, t: 'err', ch, s: 40, code: k % 2 ? 'excluded' : 'stale-share-revision', retryable: false } as unknown as TrunkRecord);
    s.settle(1_000);
  }
  list(at(24));
  host.receive(summary({ shareRevision: revision(24), lastLine: 'Said of ' + revision(24) }));
  s.settle(1_000);
  for (let i = 0; i < 40; i++) { late.room(8); s.clock.advance(100); }
  const told = (frames: readonly { t: string }[]) => frames.filter(({ t: type }) => type === 'cat.snapshot.part')
    .flatMap((part) => (part as unknown as { rows: Shown }).rows).filter(({ sid, summary: said }) => sid === terminal.sid && said)
    .map(({ shareRevision, summary: said }) => [shareRevision, (said as { lastLine: string }).lastLine]);
  for (const { revision: gone, from: [page, other] } of withdrawn) {
    assert.ok(told(s.page.socket.frames.slice(0, page)).some(([shown]) => shown === gone), gone + ' was said before');
    const after = [...told(s.page.socket.frames.slice(page)), ...told(stalled.socket.frames.slice(other))];
    assert.deepEqual(after.filter(([shown]) => shown === gone), [], gone + ' is said no more once withdrawn');
  }
  assert.ok([...told(s.page.socket.frames), ...told(stalled.socket.frames)].every(([shown, line]) => line === 'Said of ' + shown));
  assert.deepEqual([s.shown().at(-1)!.summary, late.shown().at(-1)!.summary], [{ ...said, lastLine: 'Said of ' + revision(24) },
    { ...said, lastLine: 'Said of ' + revision(24) }]);
  assert.deepEqual([s.page.socket.closed, stalled.socket.closed], [undefined, undefined]);
});
