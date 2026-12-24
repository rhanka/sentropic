import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { TrunkRecord } from '../src/broker/protocol.ts';
import { b64, scenario, terminal } from './fixtures/broker/scenario.ts';

// The workstation says that its terminal changed size, once, before the first output at that size
// (`x-term-size`, CM-RECORDS.md). The limit of a size in `term.opened` belongs to pull request 1.
const opened = (ch: number, size: unknown) => ({
  t: 'term.opened', ch, ...terminal, status: 'running', latestSeq: 0, gap: false, modePrefix: '', controllerEpoch: 0, holderKind: 'none', size,
}) as TrunkRecord;
const resized = (ch: number, size: unknown, address: object = {}) =>
  ({ t: 'x-term-size', ch, sid: terminal.sid, incarnation: terminal.incarnation, size, ...address }) as unknown as TrunkRecord;
const written = (ch: number, seq: number) => ({
  t: 'term.out', ch, sid: terminal.sid, incarnation: terminal.incarnation, firstSeq: seq, lastSeq: seq, seg: 0, segLast: true, dataB64: b64(`line ${seq}`),
}) as TrunkRecord;
const sizes = (frames: readonly { t: string }[]) => frames.filter(({ t: type }) => type === 'x-term-size');

/** Two pages on one workstation: what one terminal is told must not end the other. */
async function two(t: TestContext) {
  const s = scenario(t);
  const node = s.node();
  const [page, other] = [await s.browser(), await s.browser()];
  node.catalogue();
  other.open();
  const kept = node.socket.last('term.open').ch;
  node.receive(opened(kept, { cols: 80, rows: 24 }));
  other.credit();
  page.open();
  const ch = node.socket.last('term.open').ch;
  const stays = () => {
    assert.equal(node.socket.closed, undefined, 'the link of the workstation stays');
    node.receive(written(kept, 1));
    assert.equal(other.socket.last('term.out').dataB64, b64('line 1'));
  };
  return { dial: s.node, node, page, ch, stays };
}

test('should hand a new size to the page before what is written at that size', async (t) => {
  const { node, page, ch } = await two(t);
  node.receive(opened(ch, { cols: 80, rows: 24 }));
  page.credit();
  node.receive(written(ch, 1));
  const granted = node.socket.all('credit').length;
  node.receive(resized(ch, { cols: 110, rows: 40 }));
  assert.equal(node.socket.all('credit').length, granted, 'a size takes no credit');
  node.receive(written(ch, 2));
  assert.deepEqual(page.socket.frames.filter(({ t: type }) => type !== 'conn.state').slice(-3).map(({ t: type }) => type),
    ['term.out', 'x-term-size', 'term.out']);
  const [{ v, s, ...frame }] = sizes(page.socket.frames) as unknown as Record<string, unknown>[];
  assert.deepEqual([v, typeof s], [1, 'number']);
  assert.deepEqual(frame, { t: 'x-term-size', ch: 2, sid: terminal.sid, incarnation: terminal.incarnation, size: { cols: 110, rows: 40 } });
  assert.deepEqual(node.socket.all('term.resize'), [], 'the workstation keeps its own size');
  assert.equal(node.socket.closed, undefined);
});

test('should open the terminal again with the last size of the workstation', async (t) => {
  const { dial, node, page, ch } = await two(t);
  node.receive(opened(ch, { cols: 80, rows: 24 }));
  node.receive(resized(ch, { cols: 110, rows: 40 }));
  node.drop();
  assert.equal(page.socket.closed, undefined);
  const opens = dial().socket.all('term.open').map(({ cols, rows }) => [cols, rows]);
  assert.deepEqual(opens.sort(), [[110, 40], [80, 24]]);
});

test('should ignore a size that is not of this terminal, or not a size, and cut nothing', async (t) => {
  const { node, page, ch, stays } = await two(t);
  node.receive(resized(ch, { cols: 110, rows: 40 }));
  node.receive(opened(ch, { cols: 80, rows: 24 }));
  node.receive(resized(ch, { cols: 110, rows: 40 }, { sid: 'other' }));
  node.receive(resized(ch, { cols: 110, rows: 40 }, { incarnation: 'host-0' }));
  for (const size of [{ cols: 0, rows: 40 }, { cols: 65_536, rows: 40 }, { cols: 80, rows: 1.5 }, { cols: '80', rows: 24 },
    { cols: 80 }, null, undefined, 'big']) node.receive(resized(ch, size));
  assert.deepEqual(sizes(page.socket.frames), []);
  assert.deepEqual(page.socket.last('term.opened').size, { cols: 80, rows: 24 });
  assert.deepEqual([page.socket.all('err'), page.socket.all('term.exit')], [[], []]);
  stays();
  // The largest size a terminal can say is one.
  node.receive(resized(ch, { cols: 65_535, rows: 1 }));
  assert.deepEqual(sizes(page.socket.frames).map((frame) => (frame as unknown as { size: unknown }).size), [{ cols: 65_535, rows: 1 }]);
});
