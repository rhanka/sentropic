import assert from 'node:assert/strict';
import test from 'node:test';
import { createSendJournal, type SendState, type SendStateStore } from '../../src/sessions/index.js';

function storage(): SendStateStore {
  const rows = new Map<string, SendState>();
  return {
    async read(id) { return rows.get(id); },
    async compareAndSet(id, expected, next) {
      if (rows.get(id)?.phase !== expected) return false;
      rows.set(id, next);
      return true;
    },
  };
}

test('restart-while-pressing recovers as uncertain and cannot press again', async () => {
  const store = storage();
  const first = createSendJournal(store);
  assert.equal(await first.prepare('input'), true);
  assert.equal(await first.beginPress('input'), true);
  const restarted = createSendJournal(store);
  const uncertain = { inputId: 'input', disposition: 'uncertain' } as const;
  assert.deepEqual(await restarted.recover('input'), uncertain);
  assert.equal(await restarted.prepare('input'), false);
  assert.equal(await restarted.beginPress('input'), false);
  assert.equal(await first.finish({ inputId: 'input', disposition: 'applied' }), false);
  assert.deepEqual(await restarted.delivery('input'), uncertain);
});

test('send-without-trace stores uncertainty once and never reserves the same input again', async () => {
  const journal = createSendJournal(storage());
  assert.deepEqual(await Promise.all([journal.prepare('input'), journal.prepare('input')]), [true, false]);
  const presses = await Promise.all([journal.beginPress('input'), journal.beginPress('input')]);
  assert.deepEqual(presses, [true, false]);
  const uncertain = { inputId: 'input', disposition: 'uncertain' } as const;
  assert.equal(await journal.finish(uncertain), true);
  assert.equal(await journal.prepare('input'), false);
  assert.equal(await journal.beginPress('input'), false);
  assert.deepEqual(await journal.delivery('input'), uncertain);
});

