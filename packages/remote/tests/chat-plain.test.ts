import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { SessionRow } from '../src/ui/catalogue/naming.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import { address, button } from './fixtures/ui/browser.ts';
import { conversation } from './fixtures/ui/conversation.ts';
import { tape } from './fixtures/ui/tape.ts';

const says = (key: keyof typeof messages) => messages[key].fr;
/** What the person asked, and nothing more yet. */
const told = (text: string, over = false) => { const turn = tape('new'); turn.user(text); if (over) turn.done(); return turn.events; };
const idle = { summary: { activity: 'idle' } };
async function session(t: TestContext, row: Partial<SessionRow> = { cliHost: 'codex' }, story?: Parameters<typeof conversation>[1]) {
  const f = await conversation(t, { locale: 'fr', row: { canRead: true, canSend: true, ...idle, ...row }, ...story });
  const answer = async (inSeq: number, result: string, reason?: string) => {
    f.socket.emit({ ...address, t: 'term.in.ack', inSeq, result, reason } as never);
    await f.wait();
  };
  return { ...f, answer,
    inputs: () => f.socket.sent.filter((record) => record.t === 'term.in'),
    async send(text: string) { f.write(text); f.main().click(); f.grant(); await f.wait(); } };
}

for (const cliHost of ['codex', 'vibe', 'muse']) {
  test(cliHost + ' takes one plain line: anything else stays here, with its reason', async (t) => {
    const f = await session(t, { cliHost });
    for (const [text, reason] of [
      ['un\ndeux', says('chat.oneLine')], ['un\n\n', says('chat.oneLine')], ['un\tdeux', says('chat.noTab')],
      ...['/', '!', '@', '#', '$', '?'].map((sign) => [sign + 'mot suite', says('chat.firstSign').replace('{sign}', sign)]),
      ['lis @src/menu', says('chat.lastWord').replace('{word}', '@src/menu')], ['lis (@menu', says('chat.lastWord').replace('{word}', '@menu')], ['  /clear', says('chat.firstSign').replace('{sign}', '/')], ['lance $x ', says('chat.lastWord').replace('{word}', '$x')],
    ]) {
      f.write(text);
      assert.deepEqual([f.main().disabled, f.hint()], [true, reason], text);
    }
    for (const [text, reason] of [['y', 'chat.short'], ['é'.repeat(2047), 'chat.oversize']] as const) {
      f.write(text);
      f.main().click();
      await f.wait();
      assert.equal(f.hint(), says(reason));
    }
    assert.deepEqual(f.typed(), []);
    f.write('écris à marie@example.org');
    assert.deepEqual([f.main().disabled, f.hint()], [false, '']);
    await f.send('lis @src/menu puis résume\n');
    assert.deepEqual(f.typed(), ['lis @src/menu puis résume'], 'the last line end of a phone does not leave');
    await f.applied(1);
    await f.applied(2);
    assert.equal(f.field.value, '');
  });
}

test('a text and its return say that they come from the conversation, for every tool, and a stop does not', async (t) => {
  for (const cliHost of ['codex', 'claude']) {
    await t.test(cliHost, async (t) => {
      const f = await session(t, { cliHost });
      await f.send(cliHost === 'claude' ? '/clear\nsuite' : 'Bonjour');
      await f.applied(1);
      assert.deepEqual(f.inputs().map((record) => (record as { chat?: boolean }).chat), [true, true]);
    });
  }
  await t.test('stop', async (t) => {
    const f = await session(t, { cliHost: 'claude' }, { story: told('Bonjour') });
    f.main().click();
    f.grant();
    assert.deepEqual([f.typed(), 'chat' in f.inputs()[0]], [[' \x1b'], false]);
  });
});

test('only Claude has a stop: the others say that they work', async (t) => {
  const f = await session(t, undefined, { story: told('Bonjour') });
  f.write('La suite');
  assert.deepEqual([f.main().getAttribute('aria-label') ?? f.main().title, f.main().disabled, f.hint()], [says('chat.send'), true, says('chat.busy')]);
  assert.equal(f.root.querySelector('.chat-composer-stop-button'), null);
});

test('a text that the workstation refuses keeps its place and the control, and says why', async (t) => {
  for (const reason of ['question-open', 'session-busy', 'state-unknown', 'text-not-plain', 'text-left'] as const) {
    await t.test(reason, async (t) => {
      const f = await session(t);
      await f.send('Bonjour');
      await f.answer(1, 'refused', reason);
      assert.deepEqual([f.field.value, f.hint()], ['Bonjour', says('chat.unread.kept') + ' ' + says(`chat.why.${reason}`)]);
      f.main().click();
      await f.wait();
      assert.deepEqual([f.typed(), f.inputs().at(-1)!.inSeq], [['Bonjour', 'Bonjour'], 2]);
    });
  }
});

/** The text is written, and its return is refused. */
async function doubted(t: TestContext, row?: Partial<SessionRow>) {
  const f = await session(t, row);
  await f.send('Bonjour');
  await f.applied(1);
  await f.answer(2, 'refused', 'question-open');
  return f;
}

test('a return that is refused leaves a doubt: the same text can leave again, unchanged', async (t) => {
  const f = await doubted(t);
  assert.deepEqual([f.field.value, f.field.readOnly, f.hint(), f.main().disabled], ['Bonjour', true, says('chat.unconfirmed'), true]);
  assert.equal(f.root.textContent!.includes(says('control.checked')), false);
  button(f.root, says('chat.retry')).click();
  await f.wait();
  assert.deepEqual(f.typed(), ['Bonjour', '\r', 'Bonjour']);
  await f.applied(3);
  await f.applied(4);
  assert.deepEqual([f.field.value, f.typed().length, f.field.readOnly], ['', 4, false]);
});

test('what is cleared here goes from the field alone', async (t) => {
  const f = await doubted(t);
  button(f.root, says('chat.clear')).click();
  await f.wait();
  assert.deepEqual([f.field.value, f.field.readOnly, f.hint(), f.typed().length], ['', false, says('chat.cleared'), 2]);
  await f.send('Autre chose');
  await f.answer(3, 'refused', 'text-left');
  assert.deepEqual([f.field.value, f.hint()], ['Autre chose', says('chat.unread.kept') + ' ' + says('chat.why.text-left')]);
});

test('a text that the conversation shows meanwhile does not leave twice', async (t) => {
  const f = await doubted(t);
  await f.site.tell(told('Bonjour', true));
  await f.wait(1000);
  assert.deepEqual([f.field.value, f.typed().length], ['', 2]);
  assert.equal(f.root.textContent!.includes(says('chat.retry')), false);
  assert.equal(f.root.textContent!.includes(says('control.checked')), false, 'nothing is left to check');
  f.write('Autre chose');
  assert.equal(f.main().disabled, false);
  f.main().click();
  await f.wait();
  assert.deepEqual(f.typed().slice(2), ['Autre chose']);
  await f.applied(3);
  await f.applied(4);
  assert.deepEqual([f.field.value, f.typed().length], ['', 4]);
});

test('without a conversation to look at, a doubt sends the person to the workstation', async (t) => {
  const f = await doubted(t, { cliHost: 'vibe', canRead: false });
  assert.equal(f.hint(), says('chat.unread.unconfirmed'));
});

test('Claude keeps its button after a doubt', async (t) => {
  const f = await doubted(t, { cliHost: 'claude' });
  assert.deepEqual([f.hint(), f.field.readOnly], [says('terminal.send.uncertain'), false]);
  assert.ok(button(f.root, says('control.checked')));
  assert.equal(f.root.textContent!.includes(says('chat.retry')), false);
});
