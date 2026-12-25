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
