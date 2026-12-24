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
type Shown = readonly (CatalogueRow & { summary?: unknown })[];

/** The page gives room again for all it has received, as the real one does. */
function reader(page: Page) {
  let read = 0;
  let bytes = 0;
  const acknowledge = () => {
    const seen = page.socket.frames.filter(({ ch }) => ch === 1);
    for (; read < seen.length; read++) bytes += Buffer.byteLength(JSON.stringify(seen[read]));
    page.credit(1, read, bytes);
  };
  acknowledge();
  return {
    acknowledge,
    shown: () => page.socket.last('cat.snapshot.part').rows as Shown,
    end: () => page.socket.last('cat.snapshot.end') as unknown as Record<string, unknown>,
    lists: () => page.socket.all('cat.snapshot.end').length,
  };
}

async function listed(t: TestContext, rows = [row()]) {
  const s = scenario(t);
  const page = await s.browser();
  const seen = reader(page);
  let snapshots = 0;
  let catSeq = 0;
  const list = (node: ReturnType<typeof s.node>, wanted = rows) => {
    const snapId = 'snapshot-' + ++snapshots;
    if (wanted.length) node.receive({ v: 1, ch: 1, s: 1, catSeq: ++catSeq, t: 'cat.snapshot.part', nodeId: attachment.nodeId, snapId, part: 0, rows: wanted } as TrunkRecord, 300);
    node.receive({ v: 1, ch: 1, s: 2, catSeq: ++catSeq, t: 'cat.snapshot.end', nodeId: attachment.nodeId, snapId, partCount: Math.min(1, wanted.length), totalRows: wanted.length, truncatedRows: 0 } as TrunkRecord, 180);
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

test('a row that no record can hold with its summary is sent without it', async (t) => {
  const { node, settle, shown, page } = await listed(t, [row({ workspaceLabel: 'w'.repeat(7_000) })]);
  node.receive(summary({ lastLine: '\\'.repeat(160) }));
  settle();
  assert.equal(page.socket.closed, undefined);
  assert.equal(shown()[0].summary, undefined);
});
