import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CursorSeal } from '../../src/chat/cursor.ts';
import { VolatileJournal } from '../../src/chat/journal.ts';

const delta = (cliSeq: number, text = 'delta') => ({
  kind: 'content_delta', sid: 'sid', cliSeq, producer: 'node',
  payload: { turnId: 'turn', sequence: cliSeq, data: { delta: text } },
});

test('only exact journal duplicates survive replay and both sequence spaces are consecutive', () => {
  const store = new VolatileJournal(new CursorSeal(), 'owner/view');
  const row = store.append(delta(1), 0);
  assert.equal(typeof row, 'object');
  assert.equal(store.append(delta(1), 1), 'duplicate');
  assert.equal(store.append(delta(1, 'conflict'), 1), 'gap');
  assert.equal(store.append({ ...delta(2), producer: 'other' }, 1), 'gap');
  assert.equal(store.append(delta(3), 1), 'gap');
  assert.equal(store.append({ ...delta(3), cliSeq: 2 }, 1), 'gap');
  assert.equal(store.entries(1).length, 1);
  assert.equal(store.entries(120000).length, 0);
  assert.ok(store.truncated);
  assert.equal('event' in store.head, false);
});

import { ChatFeed } from '../../src/chat/feed.ts';
const makeFeed = () => new ChatFeed('sid', new VolatileJournal(new CursorSeal(), 'v'));
const status = (cliSeq: number, status: string, metadata: object) => ({
  kind: 'status', sid: 'sid', cliSeq, producer: 'node',
  payload: { turnId: cliSeq === 1 ? 'view:1' : 'turn', sequence: Math.max(1, cliSeq - 1), data: { status, metadata } },
});
const qualified = 'installed-qualified';
const caps = status(1, 'capabilities', { revision: 1, structuredDeltas: qualified,
  completePermissionContext: qualified, permissionResponse: qualified });
const request = status(2, 'approval_required', { displayId: 'd', expiresAt: 20, requestId: 'native' });

test('a request without its ID stays read-only; one with it has a handle in each view, and both expire and resolve', () => {
  const a = makeFeed(), b = makeFeed();
  for (const feed of [a, b]) { feed.receive(caps, 0); feed.receive(request, 1); }
  const [{ entry, approvalId, requestId }] = a.pending(2);
  assert.match(String(approvalId), /^[A-Za-z0-9_-]{32}$/);
  assert.equal(requestId, 'native');
  assert.notEqual(b.pending(2)[0].approvalId, approvalId, 'each view has its own handle');
  for (const approvals of [false, true]) {
    const { data } = a.render(entry, 2, approvals);
    assert.equal(data.approvalId, approvals ? approvalId : undefined);
    assert.equal(data.reason, undefined);
    assert.ok(!JSON.stringify(data).includes('native'));
  }
  // The workstation sends no request ID for a request that the phone cannot answer.
  const local = makeFeed();
  local.receive(caps, 0);
  local.receive(status(2, 'approval_required', { displayId: 'd', expiresAt: 20 }), 1);
  const [held] = local.pending(2);
  assert.equal(held.approvalId, undefined);
  assert.equal(local.render(held.entry, 2, true).data.reason, 'choices-unavailable');
  assert.deepEqual(local.pending(20), []);
  a.receive(status(3, 'approval_resolved', { displayId: 'd', outcome: 'deny' }), 3);
  assert.deepEqual(a.pending(4), []);
  assert.deepEqual(b.pending(20), []);
  a.close();
  a.receive(caps, 5);
  assert.equal(a.capabilities, undefined);
  assert.deepEqual(a.store.entries(5), []);
});

test('gap fences late records, requires a fresh snapshot and reanchors on its real source position', () => {
  const feed = makeFeed();
  feed.receive(caps, 0);
  feed.receive(request, 1);
  const old = feed.store.head.cursor;
  feed.receive(delta(4), 2);
  assert.equal(feed.reason, 'gap');
  assert.equal(feed.store.lookup(old, 2), undefined);
  assert.equal(feed.capabilities, undefined);
  assert.deepEqual(feed.pending(2), []);
  feed.receive(delta(1, 'stale'), 3);
  assert.deepEqual(feed.snapshot(3, true), []);
  feed.receive({ ...caps, cliSeq: 7 }, 4);
  assert.equal(feed.reason, 'live');
  feed.receive({ ...delta(1), cliSeq: 8 }, 5);
  assert.equal(feed.store.head.cliSeq, 8);
  feed.receive({ ...caps, producer: 'replacement' }, 6);
  assert.equal(feed.store.head.producer, 'replacement');
  assert.ok(feed.store.truncated);
  assert.equal(feed.snapshot(6, true).length, 1);
});

test('each permission capability is required even when the request carries an ID', () => {
  for (const bit of ['permissionResponse', 'completePermissionContext']) {
    const feed = makeFeed();
    feed.receive(status(1, 'capabilities', { ...caps.payload.data.metadata, [bit]: 'unavailable' }), 0);
    feed.receive(request, 1);
    assert.equal(feed.pending(2)[0].approvalId, undefined, bit);
  }
});

test('a lagging view cannot offer another request before the producer revision its peer saw', () => {
  const feed = makeFeed();
  feed.receive(caps, 0);
  feed.receive(request, 1);
  feed.hear({ kind: 'revision', producer: 'node', revision: 2 });
  assert.equal(feed.pending(2)[0].approvalId, undefined);
  feed.receive({ ...request, cliSeq: 3, payload: { ...request.payload, sequence: 2 } }, 3);
  assert.equal(feed.pending(4)[0].approvalId, undefined);
  feed.receive({ ...caps, producer: 'replacement' }, 5);
  feed.receive({ ...request, producer: 'replacement' }, 6);
  assert.match(String(feed.pending(7)[0].approvalId), /^[A-Za-z0-9_-]{32}$/);
});

test('a byte-limited bootstrap keeps current capabilities and removes old conversation data', () => {
  const feed = makeFeed();
  feed.receive(caps, 0);
  for (let i = 1; i <= 64; i++) feed.receive({ ...delta(i, '界'.repeat(8000)), cliSeq: i + 1 }, i);
  const snapshot = feed.snapshot(64, false);
  assert.ok(snapshot.length < 64);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= 1_048_576);
  assert.equal(snapshot[0].data.state, 'capabilities');
  assert.equal(snapshot.at(-1)!.sequence, 64);
  assert.deepEqual(feed.snapshot(120064, false), [snapshot[0]]);
});

test('old peer discovery timeout is distinct from losing a journal and allows late discovery', () => {
  const feed = makeFeed();
  feed.unavailable('unsupported');
  assert.equal(feed.store.truncated, false);
  feed.receive(caps, 3000);
  assert.equal(feed.reason, 'live');
});

test('a replayed capability snapshot cannot restore input or permission authority on remap', () => {
  const feed = new ChatFeed('sid', new VolatileJournal(new CursorSeal(), 'remapped'), 2);
  feed.receive(caps, 0);
  feed.receive(request, 1);
  assert.equal(feed.reason, 'connecting');
  assert.equal(feed.capabilities, undefined);
  assert.equal(feed.snapshot(2, true)[0].data.permissionResponse, 'unavailable');
  assert.equal(feed.pending(2)[0].requestId, undefined);
  feed.receive({ ...caps, cliSeq: 3, payload: { ...caps.payload, turnId: 'view:2' } }, 3);
  assert.equal(feed.reason, 'live');
  assert.equal(feed.pending(4)[0].approvalId, undefined);
  feed.receive({ ...request, cliSeq: 4, payload: { ...request.payload, sequence: 2 } }, 4);
  // Only a request told again after the fresh snapshot gets a handle.
  assert.match(String(feed.pending(5)[0].approvalId), /^[A-Za-z0-9_-]{32}$/);
});
