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

test('an interrupted press returns a draft only after the owner rejects delivery and keeps its send record', async () => {
  const result = await workerFixture(`
    import { createSessionStore } from './src/store/db.ts';
    import { createSendJournal } from '../../packages/llm-mesh/src/sessions/send-state.ts';
    globalThis.run = async () => {
      const store = createSessionStore();
      await store.add({ id: 'chat', provider: 'copilot-web', address: 'https://copilot.microsoft.com/' }, 'Approved question');
      const input = { inputId: 'input', text: 'Draft', origin: { by: 'owner' } };
      const journal = createSendJournal(store.sendStates('chat', input));
      await journal.prepare('input');
      const beforePress = await store.unconfirmed('chat');
      await journal.beginPress('input');
      const restart = createSessionStore();
      const afterPress = await restart.unconfirmed('chat');
      const firstQuestion = (await restart.get('chat')).firstQuestion;
      const recovered = await restart.resolveUnconfirmed('chat', 'input', false);
      const afterResolution = await restart.unconfirmed('chat');
      const repeated = await journal.beginPress('input');
      return { beforePress, afterPress, firstQuestion, recovered, afterResolution, repeated };
    };`);
  assert.equal(result.beforePress, undefined);
  assert.equal(result.afterPress, 'input');
  assert.equal(result.firstQuestion, 'Approved question');
  assert.equal(result.recovered, 'Draft');
  assert.equal(result.afterResolution, undefined);
  assert.equal(result.repeated, false);
});

test('after relink only an applied owner send for the new binding unlocks rule presses', async () => {
  const result = await workerFixture(`
    import { createSessionStore } from './src/store/db.ts';
    import { createSendJournal } from '../../packages/llm-mesh/src/sessions/send-state.ts';
    globalThis.run = async () => {
      const store = createSessionStore();
      const id = 'chat';
      const address = 'https://copilot.microsoft.com/';
      await store.add({ id, address, provider: 'copilot-web' }, 'Approved question', 'first-document');
      async function prepare(inputId, origin) {
        const journal = createSendJournal(store.sendStates(id, { inputId, text: 'Synthetic', origin }));
        await journal.prepare(inputId);
        return journal;
      }
      const owner = { by: 'owner' };
      const old = await prepare('old', owner);
      await old.beginPress('old');
      await store.rebind(id, address, 'new-document');
      const afterRelink = (await store.get(id)).requiresOwnerSend;
      const rule = await prepare('rule', { by: 'rule', ruleId: 'rule', from: 'other', hop: 1 });
      const ruleBeforeOwner = await rule.beginPress('rule');
      await old.finish({ inputId: 'old', disposition: 'applied' });
      const afterOldSend = (await store.get(id)).requiresOwnerSend;
      const current = await prepare('current', owner);
      const ownerPress = await current.beginPress('current');
      await current.finish({ inputId: 'current', disposition: 'applied' });
      return { afterRelink, ruleBeforeOwner, afterOldSend, ownerPress,
        afterOwnerSend: (await store.get(id)).requiresOwnerSend, ruleAfterOwner: await rule.beginPress('rule') };
    };`);
  assert.deepEqual(result, { afterRelink: true, ruleBeforeOwner: false, afterOldSend: true,
    ownerPress: true, afterOwnerSend: undefined, ruleAfterOwner: true });
});
