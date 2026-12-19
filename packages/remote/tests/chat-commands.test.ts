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
  const tab = { ...view, chatViewRef: 'tab-b' };
  assert.deepEqual(reserve('private', tab), refuse(409, 'conflict'));
  const pending = store.complete(row, { status: 202, receipt: { inputId: '7.nonce', disposition: 'pending' } });
  assert.deepEqual(reserve('private'), pending);
  assert.deepEqual(store.receipts(tab, 100), []);
  assert.deepEqual(store.reserve(view, 'messages', 'other', [], 120_001), refuse(503, 'capacity'));
  const result = store.complete(row, { status: 200, receipt: { inputId: '7.nonce', disposition: 'uncertain' } });
  assert.deepEqual(reserve('private'), result);
  assert.deepEqual(store.receipts(view, 1), [result.receipt]);
  assert.deepEqual(store.receipts(view, 120_001), []);
  assert.deepEqual(new VolatileCommands().receipts(view, 1), []);
});

test('a refreshed alias and opposite choice cannot claim the same operation across controllers', () => {
  const store = new VolatileCommands();
  function reserve(tab: string, decision: string) {
    const row = store.reserve({ ...view, chatViewRef: tab }, 'approvals', tab, [decision], 1);
    assert.ok('digest' in row);
    return row;
  }
  const a = reserve('first', 'allow-always');
  const b = reserve('second', 'deny');
  assert.equal(store.claim(a, 'message', 'display', 'alias-a'), true);
  assert.equal(store.claim(b, 'message', 'display', 'alias-b'), false);
  store.complete(a, refuse(403, 'revoked'));
  assert.equal(store.claim(b, 'message', 'display', 'alias-b'), true);
  store.complete(b, { status: 200, receipt: { approvalId: 'second', disposition: 'uncertain' } });
  const c = reserve('third', 'allow-once');
  assert.equal(store.claim(c, 'message', 'display', 'alias-c'), false);
  assert.equal(store.claim(c, 'another', 'different', 'alias-b'), false);
  assert.equal(store.claim(c, 'message', 'different', 'alias-c'), true);
});
