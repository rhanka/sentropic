import assert from 'node:assert/strict';
import { test } from 'node:test';
import { VolatileCommands, refuse } from '../src/chat/reservations.ts';
import { attachment, terminal } from './fixtures/broker/scenario.ts';

const view = { ...attachment, ...terminal, ch: 2, chatViewRef: 'tab-a', connectionId: 'client', channelId: 'a' };

test('reserve before waiting, return only matching receipts and never retain prompt bytes', () => {
  const store = new VolatileCommands(1);
  const reserve = (text: string, tab = view) => store.reserve(tab, 'messages', '7.nonce', [text], 0);
  const row = reserve('private');
  assert.ok('digest' in row);
  assert.doesNotMatch(JSON.stringify(row), /private/);
  assert.deepEqual(reserve('private'), refuse(409, 'in-progress'));
  assert.deepEqual(reserve('changed'), refuse(409, 'conflict'));
  // Another tab has a channel of its own.
  const tab = { ...view, chatViewRef: 'tab-b', channelId: 'b' };
  assert.deepEqual(reserve('private', tab), refuse(409, 'conflict'));
  const pending = store.complete(row, { status: 202, receipt: { inputId: '7.nonce', disposition: 'pending' } });
  assert.deepEqual(reserve('private'), pending);
  assert.deepEqual(store.receipts(tab, 100), []);
  assert.deepEqual(store.reserve(view, 'messages', 'other', [], 120_001), refuse(503, 'capacity'));
  const result = store.complete(row, { status: 200, receipt: { inputId: '7.nonce', disposition: 'uncertain' } });
  assert.deepEqual(reserve('private'), result);
  assert.deepEqual(store.receipts(view, 1), [result.receipt]);
  // The view that takes the channel back after a cut keeps the receipts of its commands.
  assert.deepEqual(store.receipts({ ...view, chatViewRef: 'tab-a-again' }, 1), [result.receipt]);
  assert.deepEqual(store.receipts(view, 120_001), []);
  assert.deepEqual(new VolatileCommands().receipts(view, 1), []);
});

const request = (displayId: string, requestId: string, until = 600_000, messageId = 'message') =>
  ({ messageId, displayId, requestId, until });

test('a refreshed alias and opposite choice cannot claim the same operation across controllers', () => {
  const store = new VolatileCommands();
  function reserve(tab: string, decision: string, at = 1) {
    const row = store.reserve({ ...view, chatViewRef: tab }, 'approvals', tab, [decision], at);
    assert.ok('digest' in row);
    return row;
  }
  const a = reserve('first', 'allow-once');
  const b = reserve('second', 'deny');
  assert.equal(store.claim(a, request('display', 'alias-a'), 1), 'won');
  assert.equal(store.claim(b, request('display', 'alias-b'), 1), 'taken');
  store.complete(a, refuse(403, 'revoked'));
  assert.equal(store.claim(b, request('display', 'alias-b'), 1), 'won');
  store.complete(b, { status: 200, receipt: { approvalId: 'second', disposition: 'uncertain' } });
  const c = reserve('third', 'allow-once');
  assert.equal(store.claim(c, request('display', 'alias-c'), 1), 'taken');
  assert.equal(store.claim(c, request('different', 'alias-b', 600_000, 'another'), 1), 'taken');
  assert.equal(store.claim(c, request('different', 'alias-c'), 1), 'won');
});

test('an answer holds its request until the request ends, never by the age of its reply', () => {
  const store = new VolatileCommands();
  const row = (tab: string, at: number) => {
    const reserved = store.reserve({ ...view, chatViewRef: tab }, 'approvals', tab, [tab], at);
    assert.ok('digest' in reserved);
    return reserved;
  };
  const a = row('a', 0);
  assert.equal(store.claim(a, request('display', 'alias', 300_000), 0), 'won');
  store.complete(a, { status: 200, receipt: { approvalId: 'a', disposition: 'uncertain' } });
  // The reply of A is forgotten after two minutes. Its request is not.
  assert.equal(store.claim(row('b', 120_001), request('display', 'alias-b', 300_000), 120_001), 'taken');
  assert.equal(store.claimed(view, { messageId: 'message', displayId: 'display', expiresAt: 300_000 }, 200_000), true);
  // Told again as open until later: held until then.
  assert.equal(store.claimed(view, { messageId: 'message', displayId: 'display', requestId: 'alias', expiresAt: 900_000 }, 250_000), true);
  assert.equal(store.claim(row('c', 400_000), request('display', 'alias-c', 900_000), 400_000), 'taken');
  assert.equal(store.claimed(view, { messageId: 'message', displayId: 'display', expiresAt: 0 }, 900_000), false, 'past its expiry');
  // Retirement clears the display in every view and revokes the right to dispatch.
  const d = row('d', 900_001);
  assert.equal(store.claim(d, request('display', 'alias-d', 2_000_000), 900_001), 'won');
  store.retire({ ...view, chatViewRef: 'another-view' }, 'message', 'display');
  assert.equal(store.owns(d), false);
  assert.equal(store.claimed(view, { messageId: 'message', displayId: 'display', expiresAt: 0 }, 900_002), false);
  assert.equal(store.claimed(view, { messageId: 'message', displayId: 'display', requestId: 'alias-d', expiresAt: 0 }, 900_002), true);
  assert.equal(store.claim(row('e', 900_002), request('other', 'alias-e', 2_000_000), 900_002), 'won');
  store.retire(view, 'message');
  assert.equal(store.claimed(view, { messageId: 'message', displayId: 'other', expiresAt: 0 }, 900_003), false);
  // Another session instance has answers of its own.
  assert.equal(store.claim(row('f', 900_003), request('display', 'alias', 2_000_000), 900_003), 'won');
  assert.equal(store.claimed({ ...view, incarnation: 'another' }, { messageId: 'message', displayId: 'display', requestId: 'alias', expiresAt: 0 }, 900_004), false);
});

for (const wholeTurn of [false, true]) test('retire a native request through its alias on ' +
  (wholeTurn ? 'turn end' : 'resolution'), () => {
  const store = new VolatileCommands(1);
  const a = store.reserve(view, 'approvals', 'first', [], 0);
  assert.ok('digest' in a);
  assert.equal(store.claim(a, request('first', 'uuid'), 0), 'won');
  store.complete(a, { status: 200, receipt: { approvalId: 'a', disposition: 'refused' } });
  const alias = { messageId: 'new', displayId: 'second', requestId: 'uuid', expiresAt: 900_000 };
  assert.equal(store.claimed(view, alias, 120_001), true);
  store.retire(view, 'new', wholeTurn ? undefined : 'second');
  const b = store.reserve(view, 'approvals', 'second', [], 650_000);
  assert.ok('digest' in b);
  assert.equal(store.claim(b, request('third', 'uuid', 900_000), 650_000), 'taken');
  assert.equal(store.claim(b, request('first', 'another', 900_000), 650_000), 'won', 'live slot and display freed');
});

test('one controller cannot exhaust live claims after its reply rows expire', () => {
  const store = new VolatileCommands(65);
  function attempt(owner: string, index: number, at: number) {
    const row = store.reserve(view, 'approvals', owner + index + ':' + at, [], at, owner);
    assert.ok('digest' in row);
    const result = store.claim(row, request('display-' + index, 'uuid-' + index), at);
    store.complete(row, result === 'won' ? { status: 200, receipt: { approvalId: String(index), disposition: 'refused' } }
      : refuse(503, 'capacity'));
    return result;
  }
  for (let i = 0; i < 64; i++) assert.equal(attempt('a', i, 0), 'won');
  assert.equal(attempt('a', 64, 120_001), 'full');
  assert.equal(attempt('b', 0, 120_001), 'taken', 'no eviction of an unresolved claim');
  assert.equal(attempt('b', 65, 120_001), 'won');
  assert.equal(attempt('c', 66, 120_001), 'full');
});

test('answers fail closed when the site holds too many, and one site session holds a bounded share', () => {
  const store = new VolatileCommands(2);
  const rows = ['a', 'b'].map(tab => store.reserve({ ...view, chatViewRef: tab }, 'approvals', tab, [tab], 0));
  rows.forEach((row, i) => {
    assert.ok('digest' in row);
    assert.equal(store.claim(row, request('display-' + i, 'alias-' + i), 0), 'won');
    store.complete(row, { status: 200, receipt: { approvalId: String(i), disposition: 'uncertain' } });
  });
  // The replies are gone after two minutes; the two requests are still held, and nothing is evicted.
  const third = store.reserve(view, 'approvals', 'c', ['c'], 120_000);
  assert.ok('digest' in third);
  assert.equal(store.claim(third, request('display-2', 'alias-2'), 120_000), 'full');
  const shared = new VolatileCommands();
  for (let i = 0; i < 64; i++) assert.ok('digest' in shared.reserve(view, 'messages', 'key-' + i, [i], 0, 'one-session'));
  assert.deepEqual(shared.reserve(view, 'messages', 'key-64', [64], 0, 'one-session'), refuse(503, 'capacity'));
  assert.ok('digest' in shared.reserve(view, 'messages', 'key-64', [64], 0, 'another-session'));
});

test('offer changes reach the other live views of the same session instance only', () => {
  const store = new VolatileCommands();
  const heard = new Map<string, unknown[]>();
  function peer(ref: string, scope: object = {}) {
    const state = { closed: false };
    const log: unknown[] = [];
    heard.set(ref, log);
    store.attach({ ...view, ...scope, chatViewRef: ref }, {
      get closed() { return state.closed; },
      hear: change => log.push(change),
      restore: now => log.push({ restore: now }),
    });
    return state;
  }
  peer('tab-a');
  const b = peer('tab-b');
  peer('other-instance', { incarnation: 'another' });
  const row = store.reserve(view, 'approvals', 'a', [], 0);
  assert.ok('digest' in row);
  assert.equal(store.claim(row, request('display', 'uuid'), 0), 'won');
  store.tell(view, { kind: 'revision', revision: 4 });
  store.retire(view, 'message', 'display');
  b.closed = true;
  store.restore(view, 5);
  assert.deepEqual(heard.get('tab-a'), [{ restore: 5 }], 'the claimant view only reconsiders on rollback');
  assert.deepEqual(heard.get('tab-b'), [{ kind: 'claimed', requestId: 'uuid' }, { kind: 'revision', revision: 4 },
    { kind: 'retired', messageId: 'message', displayId: 'display' }], 'a closed view hears nothing more');
  assert.deepEqual(heard.get('other-instance'), []);
});

test('an alias past the display cap still releases its live slot through its native ID', () => {
  const store = new VolatileCommands(1);
  const row = store.reserve(view, 'approvals', 'a', [], 0);
  assert.ok('digest' in row);
  assert.equal(store.claim(row, request('display', 'uuid'), 0), 'won');
  for (let i = 0; i < 64; i++) {
    assert.equal(store.claimed(view, { messageId: 'turn-' + i, displayId: 'alias', requestId: 'uuid', expiresAt: 600_000 }, 1), true);
  }
  store.retire(view, 'turn-63', 'alias');
  assert.equal(store.owns(row), true, 'the 65th display was never tracked');
  store.retire(view, 'turn-63', 'alias', ['uuid']);
  assert.equal(store.owns(row), false);
  store.complete(row, { status: 200, receipt: { approvalId: 'a', disposition: 'refused' } });
  const next = store.reserve(view, 'approvals', 'b', [], 120_001);
  assert.ok('digest' in next);
  assert.equal(store.claim(next, request('other', 'uuid'), 120_001), 'taken', 'the native fence stays');
  assert.equal(store.claim(next, request('other', 'another'), 120_001), 'won', 'the live slot is free');
});
