import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { BrokerAudit } from '../src/audit/broker.ts';
import { RemoteBroker, type RemoteBrokerOptions } from '../src/broker/broker.ts';
import type { BrowserFrame, BrowserSession, TrunkFrame } from '../src/broker/protocol.ts';
import type { CatalogueRow } from '../src/catalogue/read-model.ts';
import { measured } from '../src/ui/catalogue/status.ts';
import type { SessionRow } from '../src/ui/catalogue/naming.ts';
import { attachment, Clock, Socket, terminal } from './fixtures/broker/scenario.ts';

const shareRevision = 'a'.repeat(22);
const row: CatalogueRow = { ...terminal, shareRevision, workspaceId: 'project', operable: true, workStatus: 'working' };
const legacy = { name: 'Release checks', lastLine: 'All clear', state: 'waiting' };
const pane = {
  activity: 'waiting_human', loop: 'armed', lastProgressAt: 1_800_000_000_000, model: 'claude-opus-5-6', contextUsed: 38,
  quota: [{ kind: 'seven_day', used: 42.5, reset: 1_800_000_060_000 }], gateway: 'idle', served: 'gpt-5.4',
  seat: 4, jobs: { open: 0, attention: 1 }, messages: 0,
};

function relay(options: RemoteBrokerOptions = {}) {
  const clock = new Clock();
  const audit = new BrokerAudit({ log() {}, metric() {}, audit: { isReady: () => true, append: async () => {} } });
  const broker = new RemoteBroker(clock, audit, options);
  const page = (session: Partial<BrowserSession> = {}, window = 8) => {
    const socket = new Socket<BrowserFrame>();
    const client = broker.connectBrowser({ ...attachment, siteSessionId: 'login', expiresAt: 60_000, ...session }, socket)!;
    const grant = (count = 8) => {
      const frames = socket.frames.filter(frame => frame.ch === 1);
      const bytes = frames.reduce((n, frame) => n + Buffer.byteLength(JSON.stringify(frame)), 0);
      client.receive({ t: 'credit', ch: 1, receivedThroughSeq: frames.length, receivedThroughBytes: bytes,
        sendLimitSeq: frames.length + count, sendLimitBytes: bytes + 131_072 });
      assert.equal(socket.closed, undefined);
    };
    grant(window);
    const rows = () => socket.last('cat.snapshot.part').rows as readonly SessionRow[];
    return { socket, client, grant, rows, summary: () => rows()[0].summary };
  };
  const station = () => {
    const socket = new Socket<TrunkFrame>();
    const link = broker.connectTrunk(attachment, socket, () => false)!;
    let catSeq = 0;
    const list = (rows = [row]) => {
      const snapId = String(catSeq);
      const base = { v: 1, ch: 1, nodeId: attachment.nodeId, snapId } as const;
      let part = 0;
      for (let i = 0; i < rows.length; i += 16) {
        link.receive({ ...base, t: 'cat.snapshot.part', s: ++catSeq, catSeq, part: part++, rows: rows.slice(i, i + 16) }, 4096);
      }
      link.receive({ ...base, t: 'cat.snapshot.end', s: ++catSeq, catSeq, partCount: part, totalRows: rows.length, truncatedRows: 0 }, 150);
    };
    const send = (fields: object = {}) => link.receive({
      t: 'x-sx-summary', ch: 0, sid: row.sid, shareRevision, ...legacy, ...fields,
    });
    return { socket, link, list, send };
  };
  return { clock, broker, page, station };
}

test('the page reads all pane fields, and a 0.52 summary replaces them without false zeroes', () => {
  const { clock, page, station } = relay();
  const owner = page(), other = page();
  const denied = [page({ userId: 'other' }), page({ tenantId: 'other' }), page({ meshId: 'other' })];
  const node = station();
  node.list();
  node.send({ ...pane, controlGrant: true, path: '/private', prompt: 'private' });
  clock.advance(0);
  for (const reader of [owner, other]) {
    assert.deepEqual(reader.summary(), { ...legacy, ...pane });
    const facts = measured(reader.rows()[0]);
    assert.equal(facts.context, 62);
    assert.equal(facts.messages, 0);
    assert.equal(facts.quota?.[0].left, 57);
    assert.equal(reader.socket.last('conn.state').controlGrant, false);
  }
  node.send({ activity: 'unknown', messages: 3 });
  clock.advance(1000);
  assert.equal(measured(owner.rows()[0]).activity, 'unknown');
  assert.equal(owner.summary()?.contextUsed, undefined);
  node.send();
  clock.advance(1000);
  assert.deepEqual(owner.summary(), legacy);
  assert.equal(measured(owner.rows()[0]).activity, 'waiting_human');
  assert.equal(measured(owner.rows()[0]).messages, undefined);
  for (const reader of denied) assert.deepEqual(reader.socket.all('cat.snapshot.part'), []);
});

test('the page falls back to the workstation state for unsupported stall alerts', () => {
  const { clock, page, station } = relay();
  const owner = page(), node = station();
  node.list();
  for (const [activity, state, expected] of [['stalled', 'busy', 'working'], ['stuck', 'idle', 'idle']]) {
    node.send({ activity, state });
    clock.advance(1000);
    assert.deepEqual(owner.summary(), { ...legacy, state });
    assert.equal(measured(owner.rows()[0]).activity, expected);
  }
});

test('the broker preserves filled on a terminal gap sent to the page', () => {
  const { page, station } = relay();
  const owner = page(), node = station();
  node.list();
  owner.client.receive({ t: 'term.open', ch: 2, nodeId: attachment.nodeId, sid: row.sid,
    mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
  const gap = { t: 'term.gap', fromSeq: 1, toSeq: 8, filled: true } as const;
  node.link.receive({ ...gap, ch: node.socket.last('term.open').ch });
  const { v, s, ...received } = owner.socket.last('term.gap');
  assert.deepEqual(received, { ...gap, ch: 2 });
});

test('a retained done row keeps the last summary but cannot open a channel', () => {
  const { page, station } = relay();
  const owner = page(), node = station();
  node.send({ activity: 'finished', state: 'unknown' });
  node.list([{ ...row, operable: false, workStatus: 'done' }]);
  assert.deepEqual(owner.summary(), { ...legacy, activity: 'finished', state: 'unknown' });
  owner.client.receive({ t: 'term.open', ch: 2, nodeId: attachment.nodeId, sid: row.sid,
    mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
  assert.equal(owner.socket.last('err').code, 'not-available');
  assert.deepEqual(node.socket.all('term.open'), []);
  node.list([]);
  assert.equal(owner.socket.last('cat.snapshot.end').totalRows, 0);
});

test('a retained row stops sending live measurements even when the final notice arrives later', () => {
  const { clock, page, station } = relay();
  const owner = page(), node = station();
  node.send(pane);
  node.list();
  assert.equal(owner.summary()?.contextUsed, 38);
  node.list([{ ...row, operable: false, workStatus: 'done' }]);
  const kept = { ...legacy, state: 'unknown', model: pane.model, lastProgressAt: pane.lastProgressAt };
  assert.deepEqual(owner.summary(), kept);
  node.send({ ...pane, activity: 'finished', state: 'unknown', lastLine: 'Complete' });
  clock.advance(1000);
  assert.deepEqual(owner.summary(), { ...kept, activity: 'finished', lastLine: 'Complete' });
  node.send({ state: 'unknown' });
  clock.advance(1000);
  assert.deepEqual(owner.summary(), { ...legacy, state: 'unknown' });
});

test('a missing, excluded, revoked, inoperable or replaced share cannot supply a summary', () => {
  for (const change of [{ shareRevision: undefined }, { excluded: true }, { instanceStatus: 'revoked' as const },
    { operable: false }, { incarnation: 'new' }, { generation: 'new' }, { shareRevision: 'b'.repeat(22) }]) {
    const { clock, page, station } = relay();
    const owner = page(), node = station();
    node.list();
    node.send(pane);
    clock.advance(0);
    assert.ok(owner.summary());
    node.list([{ ...row, ...change }]);
    assert.equal(owner.summary(), undefined, JSON.stringify(change));
    node.list();
    assert.equal(owner.summary(), undefined);
  }
});

test('a retained session freezes only for an existing reader and disappears on workspace refusal', async () => {
  let answer: 'allow' | 'silent' | 'deny' = 'allow';
  const { clock, page, station } = relay({ verifyWorkspace: async ({ workspaceId }) =>
    answer === 'allow' ? { workspaceId, name: 'Project' } : answer === 'silent' ? undefined : null });
  const owner = page(), node = station();
  const done = [{ ...row, workStatus: 'done', operable: false }];
  node.list(done);
  node.send({ activity: 'finished' });
  assert.deepEqual(owner.socket.all('cat.snapshot.part'), []);
  await settle();
  assert.equal(owner.summary()?.activity, 'finished');
  answer = 'silent';
  node.list(done);
  node.send({ activity: 'finished', lastLine: 'unverified' });
  await settle();
  clock.advance(1000);
  assert.equal(owner.summary()?.lastLine, legacy.lastLine);
  assert.equal(page().summary(), undefined);
  answer = 'deny';
  node.list(done);
  await settle();
  owner.grant();
  assert.equal(owner.socket.last('cat.snapshot.end').totalRows, 0);
  assert.doesNotMatch(JSON.stringify(owner.socket.frames), /unverified/);
});

test('only the latest measurement goes out once per second, and a stale or malformed notice changes nothing', () => {
  const { clock, page, station } = relay();
  const owner = page(), node = station();
  node.list();
  node.send(pane);
  clock.advance(0);
  for (let messages = 1; messages <= 20; messages++) node.send({ messages });
  clock.advance(999);
  assert.equal(owner.summary()?.messages, 0);
  clock.advance(1);
  assert.deepEqual(owner.summary(), { ...legacy, messages: 20 });
  node.send({ ...pane, shareRevision: 'b'.repeat(22) });
  node.send({ ...pane, state: 'bad' });
  node.send({ ...pane, sid: 'other' });
  clock.advance(2000);
  assert.equal(owner.socket.all('cat.snapshot.end').length, 3);
  assert.deepEqual(owner.summary(), { ...legacy, messages: 20 });
});

test('a watch, catalogue failure, opt-out or link cut discards even a scheduled change', () => {
  for (const cause of ['stop', 'failure', 'opt-out', 'link']) {
    const { clock, page, station } = relay();
    let owner = page(), node = station();
    node.list();
    node.send({ ...pane, lastLine: 'retired' });
    if (cause === 'stop') {
      owner.client.disconnect();
      node.send({ ...pane, lastLine: 'retired' });
      owner = page();
    } else if (cause === 'failure') {
      node.link.receive({ t: 'err', ch: 1, code: 'unavailable', retryable: true });
    } else if (cause === 'link') {
      node.link.disconnect();
      node = station();
    } else {
      owner.client.receive({ t: 'term.open', ch: 2, nodeId: attachment.nodeId, sid: row.sid,
        mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
      node.link.receive({ t: 'term.closed', ch: node.socket.last('term.open').ch, sid: row.sid, reason: 'opt-out' });
      node.send({ ...pane, lastLine: 'retired' });
    }
    owner.grant();
    node.list();
    clock.advance(1000);
    assert.doesNotMatch(JSON.stringify(owner.socket.frames), /retired/, cause);
    assert.equal(owner.summary(), undefined, cause);
  }
});

test('a page with no remaining credit cannot receive a withdrawn reading in a pending part', () => {
  const { page, station } = relay();
  const owner = page({}, 1), node = station();
  const rows = Array.from({ length: 17 }, (_, i) => ({ ...row, sid: String(100 + i) }));
  // Keep 16 rows below the byte limit so only the record credit holds back row 17.
  for (const { sid } of rows) node.send({ sid, activity: 'working' });
  node.list(rows);
  assert.equal(owner.rows().length, 16);
  assert.ok(owner.summary());
  node.list(rows.slice(0, 16));
  owner.grant();
  const pending = owner.socket.all('cat.snapshot.part')[1].rows as readonly SessionRow[];
  assert.equal(pending[0].sid, '116');
  assert.equal(pending[0].summary, undefined);
  assert.equal(owner.socket.last('cat.snapshot.end').totalRows, 16);
  owner.grant();
});

test('512 rows fit in 32 parts with priority for waiting_human and none for unsupported stall alerts', () => {
  const { page, station } = relay();
  const owner = page(), node = station();
  const rows = Array.from({ length: 512 }, (_, i) => ({ ...row, sid: String(1000 + i) }));
  const tail: Record<string, string> = { 1509: 'stalled', 1510: 'stuck', 1511: 'waiting_human' };
  for (const { sid } of rows) {
    const activity = tail[sid] ?? 'working';
    node.send({ sid, ...pane, activity, state: 'busy', name: '"'.repeat(80), lastLine: '🌐'.repeat(160) });
  }
  node.list(rows);
  for (let i = 0; i < 5; i++) owner.grant();
  const parts = owner.socket.all('cat.snapshot.part');
  assert.equal(parts.length, 32);
  assert.ok(parts.every(part => Buffer.byteLength(JSON.stringify(part)) <= 8192));
  assert.equal(owner.socket.last('cat.snapshot.end').totalRows, 512);
  const shown = parts.flatMap(part => part.rows) as SessionRow[];
  assert.equal(shown.length, 512);
  assert.ok(shown.some(item => !item.summary));
  assert.deepEqual(shown.slice(-3, -1).map(item => item.summary), [undefined, undefined]);
  assert.equal(shown.at(-1)?.summary?.activity, 'waiting_human');
});

test('the observation barrier can close between receive and publication', () => {
  let allowed = true;
  const { page, clock, station } = relay({ barrierComplete: () => allowed });
  const owner = page(), node = station();
  node.list();
  node.send(pane);
  allowed = false;
  clock.advance(1000);
  assert.equal(owner.socket.all('cat.snapshot.end').length, 1);
  assert.equal(owner.summary(), undefined);
});

test('a refused share revision cannot regain a summary on a crossing list or after a redial', () => {
  for (const code of ['stale-share-revision', 'excluded', 'not-opted-in']) {
    const { page, clock, station } = relay();
    const owner = page(), node = station();
    node.send(pane);
    node.list();
    assert.ok(owner.summary());
    owner.client.receive({ t: 'term.open', ch: 2, nodeId: attachment.nodeId, sid: row.sid,
      mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
    const ch = node.socket.last('term.open').ch;
    node.link.receive({ t: 'err', code, ch, retryable: false });
    assert.equal(owner.summary(), undefined, code);
    owner.grant();
    node.list();
    node.send(pane);
    clock.advance(1000);
    assert.equal(owner.summary(), undefined, code);
    node.link.disconnect();
    const next = station();
    owner.grant();
    next.send(pane);
    next.list();
    assert.equal(owner.summary(), undefined, code);
    const fresh = 'c'.repeat(22);
    next.list([{ ...row, shareRevision: fresh }]);
    next.send({ ...pane, shareRevision: fresh });
    clock.advance(1000);
    assert.deepEqual(owner.summary(), { ...legacy, ...pane });
  }
});

test('a stale revision on a retired channel cannot suppress a newer share', () => {
  const { page, clock, station } = relay();
  const owner = page(), node = station();
  node.list();
  owner.client.receive({ t: 'term.open', ch: 2, nodeId: attachment.nodeId, sid: row.sid,
    mode: 'observe', afterSeq: null, receivedSegBytes: 0, cols: 80, rows: 24 });
  const ch = node.socket.last('term.open').ch;
  owner.client.receive({ t: 'term.close', ch: 2, sid: row.sid });
  const fresh = 'd'.repeat(22);
  node.list([{ ...row, shareRevision: fresh }]);
  node.send({ ...pane, shareRevision: fresh });
  clock.advance(0);
  node.link.receive({ t: 'err', code: 'stale-share-revision', ch, retryable: false });
  assert.deepEqual(owner.summary(), { ...legacy, ...pane });
});

test('a new share can send its first summary before the list or during a workspace recheck', async () => {
  const { page, station, clock } = relay({ verifyWorkspace: async ({ workspaceId }) => ({ workspaceId, name: 'Project' }) });
  const owner = page(), node = station();
  node.list();
  await settle();
  const replacement = 'b'.repeat(22);
  node.send({ ...pane, shareRevision: replacement });
  clock.advance(1000);
  assert.equal(owner.summary(), undefined);
  node.list([{ ...row, shareRevision: replacement }]);
  await settle();
  assert.deepEqual(owner.summary(), { ...legacy, ...pane });
  owner.grant();
  node.list([]);
  await settle();
  const fresh = 'c'.repeat(22);
  node.list([{ ...row, shareRevision: fresh }]);
  node.send({ ...pane, shareRevision: fresh, messages: 7 });
  assert.equal(owner.socket.last('cat.snapshot.end').totalRows, 0);
  await settle();
  owner.grant();
  assert.equal(owner.summary()?.messages, 7);
});

test('a page sees only its verified workspace even on a mixed list sent by the same workstation', async () => {
  const { page, station, clock } = relay({ verifyWorkspace: async ({ workspaceId }) =>
    workspaceId === 'project' ? { workspaceId, name: 'Project' } : null });
  const owner = page(), node = station();
  node.list([{ ...row, sid: 'other', workspaceId: 'outside' }, row]);
  node.send({ ...pane, sid: 'other', lastLine: 'unshared' });
  node.send(pane);
  await settle();
  node.send({ ...pane, sid: 'other', name: 'unshared' });
  clock.advance(1000);
  assert.deepEqual(owner.rows().map(item => item.sid), [row.sid]);
  assert.deepEqual(owner.summary(), { ...legacy, ...pane });
  assert.doesNotMatch(JSON.stringify(owner.socket.frames), /unshared/);
});
