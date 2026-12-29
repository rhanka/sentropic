import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { SessionRow } from '../src/ui/catalogue/naming.ts';
import { UNREADABLE_MS } from '../src/ui/chat/session.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import { address, openConversation, work } from './fixtures/ui/browser.ts';
import { conversation } from './fixtures/ui/conversation.ts';
import { capabilities } from './fixtures/ui/site.ts';
import { tape } from './fixtures/ui/tape.ts';

const says = (key: keyof typeof messages) => messages[key].fr;
const session = (t: TestContext, row: Partial<SessionRow>) =>
  conversation(t, { says: { ...capabilities, structuredDeltas: 'unavailable' }, locale: 'fr', row });
/** A closed field says why in its own place, and nothing is said again under it. */
const saysWhy = ({ field, hint }: Awaited<ReturnType<typeof conversation>>, key: keyof typeof messages) =>
  assert.deepEqual([field.readOnly, field.value, field.placeholder, field.getAttribute('aria-description'), hint()], [true, '', says(key), says(key), '']);

test('a session whose conversation cannot be read takes a text when it waits for one, and says that it left', async (t) => {
  const f = await session(t, { canSend: true, summary: { activity: 'idle' } });
  assert.ok(f.root.textContent!.includes('Pas encore lisible ici. Cela peut changer dès que la session sera reconnue.'), 'nobody refused it');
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
  saysWhy(f, 'chat.unstated');
  assert.deepEqual([...f.root.querySelectorAll<HTMLButtonElement>('#conversation button')].filter((node) => !node.disabled), []);
});

test('a session that is not recognised yet is marked in the list until its conversation was read here', async (t) => {
  const row = { cliHost: 'claude', canSend: true, summary: { activity: 'idle' } } as const;
  const mark = ({ root }: Awaited<ReturnType<typeof session>>) => root.querySelector('.remote-mark')?.textContent;
  await t.test('not readable yet', async (t) => {
    const f = await session(t, row);
    assert.deepEqual([mark(f), f.root.textContent!.includes('Pas encore lisible ici.')], ['Lecture non confirmée', true]);
    assert.doesNotMatch(f.root.textContent!, /ne se lit pas ici/, 'and it is not counted');
  });
  await t.test('a tool that is never read here', async (t) => {
    assert.equal(mark(await session(t, { ...row, cliHost: 'gemini' })), undefined);
  });
  await t.test('its conversation comes', async (t) => {
    const f = await conversation(t, { says: capabilities, locale: 'fr', row });
    assert.equal(mark(f), undefined);
    f.socket.emit({ t: 'cat.delta', ch: 1, catSeq: 3, nodeId: 'desk', removes: [], upserts: [{ ...work, sid: 'session-2', name: 'Weekly report' }] });
    openConversation(f.root, 'Weekly report').click();
    await f.wait();
    assert.equal(mark(f), undefined, 'also once another one is open');
    f.socket.emit({ t: 'cat.delta', ch: 1, catSeq: 4, nodeId: 'desk', removes: [], upserts: [{ ...work, ...row, canRead: false } as unknown as typeof work] });
    await f.wait();
    assert.equal(mark(f), 'Non lisible', 'the word of the workstation holds');
  });
  await t.test('a workstation that says nothing of its sessions', async (t) => {
    const f = await conversation(t, { says: capabilities, locale: 'fr', row: { cliHost: 'claude', canAnswer: undefined } });
    assert.equal(mark(f), undefined);
  });
});

test('nobody types blindly into a question, a turn that goes on or an unknown state', async (t) => {
  for (const [activity, reason] of [['waiting_human', 'chat.waiting'], ['stuck', 'chat.stuck'], ['stalled', 'chat.stalled'], ['working', 'chat.busy'], ['unknown', 'chat.unstated'], ['idle', 'chat.unsendable']] as const) {
    await t.test(activity, async (t) => {
      const f = await session(t, { canSend: false, workStatus: 'unknown', summary: { activity } });
      saysWhy(f, reason);
      assert.equal(f.main().disabled, true);
    });
  }
});

test('a session that is declared blocked says so, and not that it waits for an answer', async (t) => {
  const f = await session(t, { canSend: false, workStatus: 'blocked', summary: { activity: 'idle' } });
  saysWhy(f, 'chat.blocked');
});

test('the list tells of a question before the workstation closes the field', async (t) => {
  const f = await session(t, { canSend: true, summary: { activity: 'idle' } });
  f.write('Oui');
  f.list(3, 'waiting');
  await f.wait();
  assert.deepEqual([f.field.value, f.main().disabled, f.hint()], ['Oui', true, says('chat.waiting')]);
});

test('the conversation of Claude closes when the list goes on saying that it cannot be read, and not for one failed check', async (t) => {
  // The site keeps the last state of the former conversation.
  const row = { cliHost: 'claude', canRead: true, canSend: true, workStatus: 'unknown', summary: { activity: 'working' } } as const;
  const f = await conversation(t, { says: capabilities, locale: 'fr', row });
  const list = async (catSeq: number, canRead: boolean, activity = 'working') => {
    f.socket.emit({ t: 'cat.delta', ch: 1, catSeq, nodeId: 'desk', removes: [], upserts: [{ ...work, ...row, canAnswer: false, canRead, summary: { activity } } as unknown as typeof work] });
    await f.wait();
  };
  const again = 'Si une nouvelle conversation a commencé sur le poste, partage-la de nouveau.';
  const tell = async (id: string) => { const turn = tape(id); turn.user('Question ' + id); turn.words('Réponse'); turn.done(); await f.site.tell(turn.events); await f.wait(); };
  await list(3, false);
  await f.wait(UNREADABLE_MS - 1);
  assert.equal(f.field.readOnly, false, 'one failed check can pass');
  await list(4, true);
  await f.wait(UNREADABLE_MS);
  assert.equal(f.field.readOnly, false);
  await list(5, false);
  await f.wait(UNREADABLE_MS - 1);
  await tell('un');
  await f.wait(UNREADABLE_MS - 1);
  assert.deepEqual([f.field.readOnly, f.root.textContent!.includes(again)], [false, false], 'it still comes');
  await f.wait(1);
  saysWhy(f, 'chat.unsendable');
  assert.ok(f.root.textContent!.includes('Cette conversation n’est plus lisible ici. ' + again));
  await list(6, false, 'waiting_human');
  saysWhy(f, 'chat.unsendable');
  await tell('deux');
  assert.deepEqual([f.field.readOnly, f.root.textContent!.includes(again)], [false, false], 'something comes again');
  await f.wait(UNREADABLE_MS);
  saysWhy(f, 'chat.unsendable');
  await list(7, true);
  assert.deepEqual([f.field.readOnly, f.root.textContent!.includes(again)], [false, false], 'and opens again with it');
});

test('a history that takes long to come is not refused on its way: the time counts once it is complete and silent', async (t) => {
  const turn = tape('un');
  turn.user('Question');
  turn.words('un deux trois quatre');
  turn.done();
  const f = await conversation(t, { says: { ...capabilities, liveBoundary: 1 + turn.events.length }, story: turn.events.slice(0, 1), locale: 'fr',
    row: { cliHost: 'claude', canRead: false, canSend: true, workStatus: 'unknown', summary: { activity: 'idle' } } });
  const refused = () => f.root.textContent!.includes('n’est plus lisible ici');
  for (const event of turn.events.slice(1)) {
    await f.wait(2000);
    assert.equal(refused(), false, event.type);
    await f.site.tell([event]);
  }
  await f.wait();
  await f.wait(UNREADABLE_MS - 1);
  assert.deepEqual([f.field.readOnly, refused()], [false, false]);
  await f.wait(1);
  assert.equal(refused(), true);
  saysWhy(f, 'chat.unsendable');
});

test('a permission that ends in an earlier turn shows that the conversation still comes', async (t) => {
  const row = { cliHost: 'claude', canRead: true, canSend: true, workStatus: 'unknown', summary: { activity: 'idle' } } as const;
  const f = await conversation(t, { says: capabilities, locale: 'fr', row });
  const [first, later] = [tape('un'), tape('deux')];
  first.user('Écris le test');
  first.emit('status', { state: 'approval_required', displayId: 'save', toolName: 'Write', toolCallId: 'save', detail: 'Écrire ?', target: 'menu.ts', scope: 'tests/', argsDigest: 'example', expiresAt: Date.now() + 86_400_000 });
  later.user('Autre question');
  later.done();
  await f.site.tell([...first.events, ...later.events]);
  await f.wait(1000);
  f.socket.emit({ t: 'cat.delta', ch: 1, catSeq: 3, nodeId: 'desk', removes: [], upserts: [{ ...work, ...row, canAnswer: false, canRead: false } as unknown as typeof work] });
  await f.wait();
  await f.wait(UNREADABLE_MS - 1);
  first.emit('status', { state: 'approval_resolved', displayId: 'save', outcome: 'approved' });
  await f.site.tell(first.events.slice(-1));
  await f.wait();
  await f.wait(UNREADABLE_MS - 1);
  assert.deepEqual([f.field.readOnly, f.root.textContent!.includes('n’est plus lisible ici')], [false, false]);
  await f.wait(1);
  saysWhy(f, 'chat.unsendable');
});

test('a cut of the link is no refusal: the last word of the list is old, and the conversation of Claude keeps its field', async (t) => {
  const row = { cliHost: 'claude', canRead: true, workStatus: 'unknown', summary: { activity: 'idle' } } as const;
  const f = await conversation(t, { says: capabilities, locale: 'fr', row });
  f.socket.emit({ t: 'cat.delta', ch: 1, catSeq: 3, nodeId: 'desk', removes: [], upserts: [{ ...work, ...row, canAnswer: false, canRead: false } as unknown as typeof work] });
  await f.wait();
  await f.wait(UNREADABLE_MS - 1000);
  await f.site.cut();
  await f.wait(UNREADABLE_MS - 1000);
  assert.equal(f.field.readOnly, false);
  assert.ok(!f.root.textContent!.includes('n’est plus lisible ici'));
});

test('without the word of the workstation there is no field, and a readable conversation keeps the one of today', async (t) => {
  await t.test('no field', (t) => assert.rejects(session(t, { summary: { activity: 'idle' } }), TypeError));
  await t.test('readable', async (t) => {
    const f = await conversation(t, { locale: 'fr' });
    f.write('Bonjour');
    assert.equal(f.main().disabled, false);
  });
  await t.test('Claude, whatever the list says', async (t) => {
    for (const activity of ['idle', 'waiting_background', 'unknown']) {
      const f = await conversation(t, { says: capabilities, locale: 'fr', row: { cliHost: 'claude', canSend: false, canRead: true, workStatus: 'unknown', summary: { activity } } });
      assert.equal(f.field.readOnly, false);
      f.write('/clear\nsuite');
      assert.deepEqual([f.main().disabled, f.hint()], [false, ''], activity);
      t.mock.timers.reset();
    }
  });
  for (const cliHost of ['claude', undefined]) await t.test(`Claude, whose conversation comes, when the list says that it cannot be read, tool ${cliHost}`, async (t) => {
    const f = await conversation(t, { says: capabilities, locale: 'fr', row: { cliHost, canSend: false, canRead: false, workStatus: 'unknown', summary: { activity: 'idle' } } });
    f.write('Bonjour');
    assert.deepEqual([f.field.readOnly, f.main().disabled, f.hint()], [false, false, '']);
    await f.site.cut();
    await f.wait();
    assert.equal(f.root.textContent!.includes('Conversation non lisible ici'), false, 'nor in a cut, even with nothing said yet');
    t.mock.timers.reset();
  });
  await t.test('readable, and takes nothing', async (t) => {
    for (const [activity, reason] of [['idle', 'chat.unsendable'], ['working', 'chat.busy'], ['unknown', 'chat.unstated']] as const) {
      await t.test(activity, async (t) => {
        const f = await conversation(t, { locale: 'fr', row: { canSend: false, workStatus: 'unknown', summary: { activity: 'working' } } });
        const invitation = f.field.placeholder;
        assert.deepEqual([f.field.readOnly, f.field.getAttribute('aria-description')], [false, null], 'a draft can wait for the end of the work');
        if (activity !== 'working') {
          await f.activity(3, activity);
          saysWhy(f, reason);
          await f.activity(4, 'working');
          assert.deepEqual([f.field.readOnly, f.field.placeholder], [false, invitation]);
        }
        f.write('Bonjour');
        await f.activity(activity === 'working' ? 3 : 5, activity);
        assert.deepEqual([f.field.readOnly, f.main().disabled, f.hint()], [false, true, says(reason)]);
      });
    }
  });
});
