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
