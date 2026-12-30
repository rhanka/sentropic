import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workerFixture } from './worker-fixture.mjs';

test('retains owner-added sessions and handles a concurrent press across worker restarts', async () => {
  const result = await workerFixture(`
    import { createSessionStore, retentionMs } from './src/store/db.ts';
    import { createSendJournal } from '../../packages/llm-mesh/src/sessions/send-state.ts';
    globalThis.run = async () => {
      let now = 10;
      const store = createSessionStore(() => now);
      const record = { id: 'one', provider: 'copilot-web', address: 'https://copilot.microsoft.com/chat/one', name: 'One' };
      await store.add(record);
      await store.savePage('one', { turns: [], cursor: '1', partial: true });
      await store.savePage('missing', { turns: [], cursor: '2', partial: false });
      const journal = createSendJournal(store.sendStates('one'));
      await journal.prepare('a');
      const afterRestart = createSendJournal(createSessionStore(() => now).sendStates('one'));
      const presses = await Promise.all([journal.beginPress('a'), afterRestart.beginPress('a')]);
      const recovered = await afterRestart.recover('a');
      now += retentionMs - 1;
      const beforeExpiry = (await store.get('one')).page;
      const unknown = await store.get('missing');
      now += retentionMs;
      await store.purge();
      return { presses, recovered, beforeExpiry, unknown, remaining: await store.list(),
        expiredSend: await journal.delivery('a') };
    };`);
  assert.deepEqual(result.presses.sort(), [false, true]);
  assert.deepEqual(result.recovered, { inputId: 'a', disposition: 'uncertain' });
  assert.deepEqual(result.beforeExpiry, { turns: [], cursor: '1', partial: true });
  assert.equal(result.unknown, undefined);
  assert.deepEqual(result.remaining, []);
  assert.equal(result.expiredSend, undefined);
});
