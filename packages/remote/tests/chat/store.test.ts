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

test('pending aliases are scoped to one view, expire and are stripped from historical events', () => {
  const a = makeFeed(), b = makeFeed();
  for (const feed of [a, b]) { feed.receive(caps, 0); feed.receive(request, 1); }
  const [{ entry, approvalId }] = a.pending(2);
  assert.ok(approvalId);
  assert.notEqual(approvalId, b.pending(2)[0].approvalId);
  assert.equal(a.render(entry, 2, false).data.approvalId, undefined);
  assert.equal(a.render(entry, 2, true).data.approvalId, approvalId);
  a.receive(status(3, 'approval_resolved', { displayId: 'd', outcome: 'deny' }), 3);
  assert.equal(a.render(entry, 4, true).data.approvalId, undefined);
  assert.deepEqual(b.pending(20), []);
  a.close();
  a.receive(caps, 5);
  assert.equal(a.capabilities, undefined);
  assert.deepEqual(a.store.entries(5), []);
});
