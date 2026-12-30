import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { SessionRow } from '../src/ui/catalogue/naming.ts';
import { LONGEST_MS } from '../src/ui/chat/feed.ts';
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
    const node = f.root.querySelector<HTMLElement>('.remote-mark')!;
    const line = node.closest('button')!;
    assert.deepEqual([node.dataset.shown, line.hasAttribute('data-marked')], ['never', false], 'the title and the sign keep their place');
    assert.ok(line.getAttribute('aria-describedby')!.split(' ').includes(node.id), 'it is spoken');
    assert.ok(line.title.split('\n').includes('Lecture non confirmée'), 'and in the tooltip');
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

/** Claude, whose workstation says at each list whether its conversation can be read. */
async function refused(t: TestContext, more: Parameters<typeof conversation>[1] = {}, canRead = false, activity: 'waiting_human' | 'idle' = 'waiting_human') {
  const row = { cliHost: 'claude', canRead, canSend: true, canAnswer: false, workStatus: 'unknown', summary: { activity } } as const;
  const f = await conversation(t, { says: capabilities, locale: 'fr', row, ...more });
  let catSeq = 2;
  return { ...f,
    /** Whether the page says that it cannot be read, and closes the field that it shows now. */
    gone: () => [f.root.textContent!.includes(says('chat.shareAgain')), f.root.querySelector<HTMLTextAreaElement>('st-chat-composer textarea, #conversation .compose textarea')!.readOnly],
    async list(canRead: boolean) {
      f.socket.emit({ t: 'cat.delta', ch: 1, catSeq: ++catSeq, nodeId: 'desk', removes: [], upserts: [{ ...work, ...row, canRead } as unknown as typeof work] });
      await f.wait();
    } };
}
const turnOf = (id: string) => { const turn = tape(id); turn.user('Question ' + id); turn.words('un deux trois'); turn.done(); return turn.events; };

test('a refused conversation of Claude is said unreadable once it has settled empty, and as long as the list says so', async (t) => {
  const f = await refused(t);
  assert.deepEqual(f.gone(), [false, false], 'it can still come');
  await f.wait(1000);
  assert.deepEqual(f.gone(), [true, true]);
  saysWhy(f, 'chat.unsendable');
  await f.list(true);
  assert.deepEqual(f.gone(), [false, false]);
  await f.list(false);
  assert.deepEqual(f.gone(), [true, true]);
  await f.site.tell(turnOf('un'));
  await f.wait();
  assert.deepEqual(f.gone(), [false, false], 'its turns are there');
});

test('a cut after a refusal says that the page connects again, and nothing of the refusal', async (t) => {
  const f = await refused(t);
  await f.wait(10_000);
  assert.deepEqual(f.gone(), [true, true]);
  const again = () => f.root.textContent!.includes(says('chat.feed.offline'));
  assert.equal(again(), false);
  await f.site.cut();
  await f.wait();
  assert.deepEqual([...f.gone(), again()], [false, false, true]);
});

test('turns on screen stay, with their field, whatever the list says and also when a new reading brings nothing', async (t) => {
  const f = await refused(t, { story: turnOf('un') }, true, 'idle');
  await f.list(false);
  const note = () => f.root.querySelector('.note')!.textContent;
  f.site.next.bootstrap = { continued: false, events: [{ eventType: 'status', streamId: 'view:again', sequence: 1, data: capabilities }] };
  await f.site.signal('stream_ready', { data: { resync: true } });
  await f.wait(250);
  assert.equal(f.site.asked('bootstrap').length, 2);
  assert.equal(note(), '', 'its turns can still come');
  await f.wait(LONGEST_MS);
  assert.equal(note(), says('chat.partial'));
  assert.deepEqual([...f.gone(), f.root.textContent!.includes('Question un')], [false, false, true]);
  await f.site.tell(turnOf('deux').slice(0, 1));
  await f.wait();
  assert.equal(note(), '', 'a new wait');
  await f.wait(LONGEST_MS);
  assert.deepEqual([note(), f.root.textContent!.includes('Question deux')], [says('chat.partial'), true]);
  await f.site.tell(turnOf('deux').slice(1));
  await f.wait();
  f.write('La suite');
  assert.equal(f.main().disabled, false);
  f.main().click();
  f.grant();
  await f.wait();
  assert.equal(f.site.asked('messages').length, 1);
});

test('a conversation refused with its turns on screen says above its open field that the next ones may not show, and only then', async (t) => {
  const f = await refused(t, { story: turnOf('un') }, true);
  const note = () => f.root.querySelector('.note')!;
  f.write('La suite');
  const open = () => [f.field.value, f.field.readOnly, f.main().disabled];
  const before = open();
  assert.equal(note().textContent, '');
  await f.list(false);
  assert.equal(note().textContent, says('chat.partial'));
  assert.equal(note().getAttribute('role'), 'status');
  assert.equal(note().nextElementSibling!.className.split(' ')[0], 'compose');
  const said = note().firstChild;
  await f.list(false);
  assert.ok(note().firstChild === said, 'said once, and not at each list');
  assert.deepEqual(open().slice(0, 2), ['La suite', false]);
  await f.list(true);
  assert.deepEqual([note().textContent, open()], ['', before]);
  await f.list(false);
  await f.site.cut();
  await f.wait();
  assert.deepEqual([note().textContent, f.field.value], ['', 'La suite']);
});

test('a history that comes in pieces is never called unreadable, on its way or once it is there', async (t) => {
  const events = turnOf('un');
  const f = await refused(t, { says: { ...capabilities, liveBoundary: 1 + events.length } });
  for (const event of events) {
    await f.wait(LONGEST_MS - 1000);
    assert.equal(f.gone()[0], false, event.type);
    await f.site.tell([event]);
  }
  await f.wait(10_000);
  assert.deepEqual([...f.gone(), f.root.textContent!.includes('Question un')], [false, false, true]);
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
