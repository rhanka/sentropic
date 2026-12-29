import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { SessionRow } from '../src/ui/catalogue/naming.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import { address } from './fixtures/ui/browser.ts';
import { conversation } from './fixtures/ui/conversation.ts';
import { capabilities } from './fixtures/ui/site.ts';

const says = (key: keyof typeof messages) => messages[key].fr;
const session = (t: TestContext, row: Partial<SessionRow>) =>
  conversation(t, { says: { ...capabilities, structuredDeltas: 'unavailable' }, locale: 'fr', row });

test('a session whose conversation cannot be read takes a text when it waits for one, and says that it left', async (t) => {
  const f = await session(t, { canSend: true, summary: { activity: 'idle' } });
  assert.ok(f.root.textContent!.includes('Au repos · Conversation non lisible ici. Ouvre-la sur ton poste.'));
  assert.equal(f.field.readOnly, false);
  f.write('Bonjour');
  f.main().click();
  f.grant();
  await f.wait();
  assert.deepEqual(f.typed(), ['Bonjour']);
  await f.applied(1);
  await f.applied(2);
  assert.deepEqual([f.typed(), f.field.value, f.hint()], [['Bonjour', '\r'], '', says('chat.unread.applied')]);
});

test('a text that the workstation refuses stays in the field', async (t) => {
  for (const [reason, gives] of [[undefined, 1], ['question-open', 0]] as const) {
    await t.test(String(reason), async (t) => {
      const f = await session(t, { canSend: true, summary: { activity: 'idle' } });
      f.write('Bonjour');
      f.main().click();
      f.grant();
      await f.wait();
      f.socket.emit({ ...address, t: 'term.in.ack', inSeq: 1, result: 'refused', reason });
      await f.wait();
      assert.deepEqual([f.typed(), f.field.value, f.hint()], [['Bonjour'], 'Bonjour', [says('chat.unread.kept'), ...reason ? [says('chat.why.question-open')] : []].join(' ')]);
      const released = f.socket.sent.filter((record) => record.t === 'term.ctl' && record.action === 'release').length;
      assert.equal(released, gives, 'a question that opened takes no control away');
      if (gives) return;
      f.main().click();
      await f.wait();
      assert.equal(f.socket.sent.filter((record) => record.t === 'term.in').at(-1)!.inSeq, 2);
    });
  }
});

test('a cut keeps the text, and says that the session is being reached again', async (t) => {
  const f = await session(t, { canSend: true, summary: { activity: 'idle' } });
  f.write('Bonjour');
  f.socket.emit({ ...address, t: 'err', code: 'node-offline', retryable: true, resuming: true });
  await f.wait();
  assert.deepEqual([f.field.value, f.main().disabled, f.hint()], ['Bonjour', true, says('chat.unread.connecting')]);
});

test('a conversation that cannot be read says its state and what to do, and offers nothing else', async (t) => {
  const f = await session(t, { cliHost: 'vibe', canRead: false, workStatus: 'unknown', portfolioId: 'P', portfolioName: 'Atelier', workspaceLabel: 'depot' });
  assert.ok(f.root.textContent!.includes('État inconnu · Conversation non lisible ici. Ouvre-la sur ton poste.\nAtelier › depot'));
  assert.deepEqual([f.field.readOnly, f.hint()], [true, says('chat.unstated')]);
  assert.deepEqual([...f.root.querySelectorAll<HTMLButtonElement>('#conversation button')].filter((node) => !node.disabled), []);
});

test('nobody types blindly into a question, a turn that goes on or an unknown state', async (t) => {
  for (const [activity, reason] of [['waiting_human', 'chat.waiting'], ['stuck', 'chat.waiting'], ['working', 'chat.busy'], ['unknown', 'chat.unstated'], ['idle', 'chat.unsendable']] as const) {
    await t.test(activity, async (t) => {
      const f = await session(t, { canSend: false, workStatus: 'unknown', summary: { activity } });
      assert.deepEqual([f.field.readOnly, f.main().disabled, f.hint()], [true, true, says(reason)]);
    });
  }
});

test('the list tells of a question before the workstation closes the field', async (t) => {
  const f = await session(t, { canSend: true, summary: { activity: 'idle' } });
  f.write('Oui');
  f.list(3, 'waiting');
  await f.wait();
  assert.deepEqual([f.field.value, f.main().disabled, f.hint()], ['Oui', true, says('chat.waiting')]);
});

test('without the word of the workstation there is no field, and a readable conversation keeps the one of today', async (t) => {
  await t.test('no field', (t) => assert.rejects(session(t, { summary: { activity: 'idle' } }), TypeError));
  await t.test('readable', async (t) => {
    const f = await conversation(t, { locale: 'fr' });
    f.write('Bonjour');
    assert.equal(f.main().disabled, false);
  });
  await t.test('readable, and takes nothing', async (t) => {
    for (const [activity, reason] of [['idle', 'chat.unsendable'], ['working', 'chat.busy'], ['unknown', 'chat.unstated']] as const) {
      await t.test(activity, async (t) => {
        const f = await conversation(t, { locale: 'fr', row: { canSend: false, workStatus: 'unknown', summary: { activity } } });
        f.write('Bonjour');
        assert.deepEqual([f.field.readOnly, f.main().disabled, f.hint()], [false, true, says(reason)]);
      });
    }
  });
});
