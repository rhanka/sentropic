import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { TrunkRecord } from '../src/broker/protocol.ts';
import { attachment, b64, controlled, scenario, terminal } from './fixtures/broker/scenario.ts';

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

test('a size, a page or a notice on a channel that is not its own is ignored, and cuts nothing', async (t) => {
  const { node, page, ch, stays } = await two(t);
  node.receive(opened(ch, { cols: 80, rows: 24 }));
  const older = (channel: number) => ({ v: 1, t: 'x-sx-page', ch: channel, sid: terminal.sid, producer: '0123456789abcdef', requestId: 'older-1',
    index: 0, last: true, partial: false, before: null }) as unknown as TrunkRecord;
  const told = (channel: number, sid: string) => ({ v: 1, t: 'x-sx-summary', ch: channel, sid, shareRevision: 'a'.repeat(22), name: 'Checks',
    state: 'idle', lastLine: '' }) as unknown as TrunkRecord;
  // Channel zero, the list, a channel never given, and a terminal that is not that of the record.
  for (const channel of [0, 1, 23]) {
    node.receive(resized(channel, { cols: 110, rows: 40 }));
    node.receive(older(channel));
  }
  node.receive(resized(ch, { cols: 110, rows: 40 }, { sid: 'other' }));
  node.receive({ ...older(ch), sid: 'other' } as TrunkRecord);
  for (const channel of [1, ch, 23]) node.receive(told(channel, 'other'));
  node.receive({ v: 1, t: 'x-workstation-name', ch, name: 'Bureau' } as unknown as TrunkRecord);
  assert.deepEqual(sizes(page.socket.frames), []);
  assert.deepEqual([page.socket.all('err'), page.socket.all('term.exit')], [[], []]);
  stays();
});

test('a size goes only to a page that may still observe the terminal', async (t) => {
  for (const change of ['the list fails', 'the share changes']) {
    const s = scenario(t);
    const node = s.node(), page = await s.browser();
    let catSeq = 0;
    const list = (shareRevision: string) => {
      const snapId = 'list-' + catSeq;
      node.receive({ v: 1, ch: 1, s: 1, catSeq: ++catSeq, t: 'cat.snapshot.part', nodeId: attachment.nodeId, snapId, part: 0,
        rows: [{ sid: terminal.sid, operable: true, workStatus: 'working', generation: terminal.generation, incarnation: terminal.incarnation, shareRevision }] } as TrunkRecord, 300);
      node.receive({ v: 1, ch: 1, s: 2, catSeq: ++catSeq, t: 'cat.snapshot.end', nodeId: attachment.nodeId, snapId, partCount: 1, totalRows: 1, truncatedRows: 0 } as TrunkRecord, 180);
    };
    list('a'.repeat(22));
    page.open();
    const ch = node.socket.last('term.open').ch;
    node.receive(opened(ch, { cols: 80, rows: 24 }));
    if (change === 'the list fails') node.receive({ v: 1, t: 'err', ch: 1, s: 3, code: 'catalogue-too-large', retryable: false } as unknown as TrunkRecord);
    else list('b'.repeat(22));
    node.receive(resized(ch, { cols: 110, rows: 40 }));
    assert.deepEqual(sizes(page.socket.frames), [], change);
    assert.equal(node.socket.closed, undefined);
  }
});

test('a size during a gap waits for the terminal to be opened again', async (t) => {
  const { node, page, ch, stays } = await two(t);
  node.receive(opened(ch, { cols: 80, rows: 24 }));
  node.receive({ t: 'term.gap', ch, fromSeq: 1, toSeq: 8 } as TrunkRecord);
  node.receive(resized(ch, { cols: 110, rows: 40 }));
  assert.deepEqual(sizes(page.socket.frames), []);
  stays();
});

test('a size of a share that may not be read any more is neither relayed nor kept for the next open', async (t) => {
  const flow = () => new Promise((resolve) => { setImmediate(resolve); });
  const verifyWorkspace = async ({ workspaceId }: { workspaceId: string }) =>
    workspaceId === 'ws-a' ? { workspaceId, name: 'A' } : await new Promise<null>(() => {});
  const shared = { sid: terminal.sid, operable: true, workStatus: 'working', generation: terminal.generation, incarnation: terminal.incarnation,
    shareRevision: 'a'.repeat(22) };
  const changes: Record<string, { first?: object; next: object; extra?: Parameters<typeof scenario>[2] }> = {
    revoked: { next: { instanceStatus: 'revoked' } },
    excluded: { next: { excluded: true } },
    'revision gone': { next: { shareRevision: undefined } },
    // The list changed its workspace: until it is checked, the share approved before proves nothing.
    'workspace being checked': { first: { workspaceId: 'ws-a' }, next: { workspaceId: 'ws-b' }, extra: { verifyWorkspace } },
  };
  const reopened: Record<string, [number[][], boolean]> = {
    revoked: [[[80, 24]], false], excluded: [[[80, 24]], false], 'revision gone': [[[80, 24]], false], 'workspace being checked': [[[80, 24]], false],
  };
  for (const [change, { first = {}, next, extra = {} }] of Object.entries(changes)) {
    const s = scenario(t, undefined, extra);
    const node = s.node(), page = await s.browser();
    let catSeq = 0;
    const list = (fields: object) => {
      const snapId = 'list-' + catSeq;
      node.receive({ v: 1, ch: 1, s: 1, catSeq: ++catSeq, t: 'cat.snapshot.part', nodeId: attachment.nodeId, snapId, part: 0,
        rows: [{ ...shared, ...fields }] } as TrunkRecord, 300);
      node.receive({ v: 1, ch: 1, s: 2, catSeq: ++catSeq, t: 'cat.snapshot.end', nodeId: attachment.nodeId, snapId, partCount: 1, totalRows: 1, truncatedRows: 0 } as TrunkRecord, 180);
    };
    list(first);
    await flow();
    page.open();
    const ch = node.socket.last('term.open').ch;
    node.receive(opened(ch, { cols: 80, rows: 24 }));
    list({ ...first, ...next });
    await flow();
    node.receive(resized(ch, { cols: 110, rows: 40 }));
    assert.deepEqual(sizes(page.socket.frames), [], change);
    const ended = page.socket.frames.length;
    node.drop();
    const opens = s.node().socket.all('term.open').map(({ cols, rows }) => [cols, rows]);
    // Each case says what it expects: the terminal opened again at the size it was opened with, or refused (review r3 m8).
    const refused = page.socket.frames.slice(ended).some(({ t: type }) => type === 'err' || type === 'term.exit');
    assert.deepEqual([opens, refused], reopened[change], change);
  }
});

test('a size is not relayed under a fence, nor on a mapping left behind by a resume', async (t) => {
  let confirmed = true;
  const s = scenario(t, undefined, { isGenerationConfirmed: () => confirmed });
  const node = s.node(), page = await s.browser();
  node.catalogue();
  page.open();
  const ch = node.socket.last('term.open').ch;
  node.receive(opened(ch, { cols: 80, rows: 24 }));
  confirmed = false;
  node.receive(resized(ch, { cols: 110, rows: 40 }));
  assert.deepEqual(sizes(page.socket.frames), [], 'fenced');
  confirmed = true;
  const parked = scenario(t);
  const { browser, node: host, ch: left } = await controlled(parked);
  browser.drop();
  const restored = await parked.browser(browser.id);
  restored.resume(7);
  const live = host.socket.last('term.open').ch;
  host.opened(live, 7);
  host.receive(resized(left, { cols: 110, rows: 40 }));
  assert.deepEqual(sizes(restored.socket.frames), [], 'the mapping left behind');
  assert.equal(host.socket.closed, undefined);
});
