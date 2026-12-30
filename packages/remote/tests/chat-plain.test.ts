import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { SessionRow } from '../src/ui/catalogue/naming.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import { address, button, work } from './fixtures/ui/browser.ts';
import { LONGEST_MS, OWED_MS, QUIET_MS } from '../src/ui/chat/feed.ts';
import { conversation, readOnly } from './fixtures/ui/conversation.ts';
import { capabilities } from './fixtures/ui/site.ts';
import { tape } from './fixtures/ui/tape.ts';

const says = (key: keyof typeof messages) => messages[key].fr;
/** What the person asked, and nothing more yet. */
const told = (text: string, over = false) => { const turn = tape('new'); turn.user(text); if (over) turn.done(); return turn.events; };
const idle = { summary: { activity: 'idle' } };
async function session(t: TestContext, row: Partial<SessionRow> = { cliHost: 'codex' }, story?: Parameters<typeof conversation>[1]) {
  const f = await conversation(t, { locale: 'fr', row: { canRead: true, canSend: true, ...idle, ...row }, ...story });
  // The first reading is over, also when nothing was said yet.
  await f.wait(1000);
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
      assert.deepEqual([f.main().disabled, f.fieldReason()], [true, reason], text);
    }
    for (const [text, reason] of [['y', 'chat.short'], ['é'.repeat(2047), 'chat.oversize']] as const) {
      f.write(text);
      f.main().click();
      await f.wait();
      assert.equal(f.delivery(text), [says('chat.notSent'), says(reason)].join(' '));
    }
    assert.deepEqual(f.typed(), []);
    f.write('écris à marie@example.org');
    assert.deepEqual([f.main().disabled, f.fieldReason()], [false, '']);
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
  assert.deepEqual([f.main().getAttribute('aria-label') ?? f.main().title, f.main().disabled, f.fieldReason()], [says('chat.send'), true, says('chat.busy')]);
  assert.equal(f.root.querySelector('.chat-composer-stop-button'), null);
});

test('the former turns show in one drawing, once they are all there: until then the page connects and the button is closed', async (t) => {
  const turns = ['un', 'deux', 'trois'].map((id) => { const turn = tape(id); turn.user('Question ' + id); turn.words('Réponse'); turn.done(); return turn.events; });
  const says0 = { ...readOnly, liveBoundary: 1 + turns.flat().length };
  for (const cliHost of ['codex', 'claude']) {
    await t.test(cliHost, async (t) => {
      const f = await session(t, { cliHost }, { says: says0, story: turns[0] });
      const drawn = () => [f.root.querySelectorAll('#conversation article').length > 0, f.root.querySelector('.status p')!.textContent];
      f.write('La suite');
      for (const event of turns.slice(1).flat()) {
        assert.deepEqual([...drawn(), f.main().disabled, f.root.querySelector('.chat-composer-stop-button'), f.fieldReason()],
          [false, says('chat.feed.connecting'), true, null, says('chat.connecting')], event.type);
        await f.site.tell([event]);
        await f.wait(QUIET_MS);
      }
      assert.deepEqual(drawn(), [true, '']);
      for (const id of ['un', 'deux', 'trois']) assert.ok(f.root.textContent!.includes('Question ' + id));
      assert.deepEqual([f.main().disabled, f.fieldReason(), f.typed()], [false, '', []]);
      f.main().click();
      f.grant();
      await f.wait();
      assert.deepEqual(f.typed(), ['La suite']);
    });
  }
  await t.test('a source that tells no more', async (t) => {
    const f = await session(t, undefined, { says: says0, story: turns[0] });
    f.write('La suite');
    assert.deepEqual([f.main().disabled, f.fieldReason()], [true, says('chat.unread.connecting')]);
    await f.wait(LONGEST_MS);
    assert.deepEqual([f.main().disabled, f.fieldReason()], [false, '']);
    assert.match(f.root.textContent!, /Question un/);
  });
  await t.test('a source that tells nothing at all', async (t) => {
    const f = await session(t, undefined, { says: says0 });
    assert.ok(f.root.textContent!.includes(says('chat.feed.connecting')), 'it is not said to be empty');
    await f.wait(LONGEST_MS);
    assert.ok(f.root.textContent!.includes(says('chat.feed.live')));
  });
  await t.test('a source that needs longer shows what is there, with its button still closed', async (t) => {
    const f = await session(t, undefined, { says: says0, story: turns[0] });
    await f.wait(LONGEST_MS - 1000 - QUIET_MS - 1);
    assert.doesNotMatch(f.root.textContent!, /Question un/);
    await f.site.tell(turns[1].slice(0, 1));
    await f.wait(1);
    assert.match(f.root.textContent!, /Question un.*Question deux/s);
    assert.deepEqual([f.main().disabled, f.fieldReason(), f.notice()], [true, says('chat.unread.connecting'), '']);
    f.write('La suite');
    assert.deepEqual([f.main().disabled, f.fieldReason()], [true, says('chat.unread.connecting')]);
  });
});

test('a new reading that owes more than it can give closes the button for a limited time, also while an answer goes on', async (t) => {
  const f = await session(t, { cliHost: 'claude' }, { story: told('Avant', true) });
  const turn = tape('long');
  turn.user('Question');
  turn.words('un deux trois quatre cinq six sept huit neuf');
  const rows = [{ type: 'status', streamId: 'view:again', sequence: 1, data: { ...readOnly, liveBoundary: 481 } }, ...turn.events.slice(0, 2)];
  f.site.next.bootstrap = { continued: false, events: rows.map(({ type, ...row }) => ({ ...row, eventType: type })) };
  await f.site.signal('stream_ready', { data: { resync: true } });
  await f.wait(250);
  assert.equal(f.site.asked('bootstrap').length, 2);
  f.write('La suite');
  const stop = () => f.root.querySelector<HTMLButtonElement>('.chat-composer-stop-button');
  let left = OWED_MS - 1;
  for (const event of turn.events.slice(2)) {
    const pause = Math.min(LONGEST_MS - 1000, left);
    await f.site.tell([event]);
    await f.wait(pause);
    left -= pause;
    assert.deepEqual([f.main().disabled, stop(), f.fieldReason()], [true, null, says('chat.connecting')]);
  }
  assert.equal(left, 0);
  await f.wait(1);
  assert.deepEqual([f.field.readOnly, f.field.value, stop()?.disabled, f.fieldReason()], [false, 'La suite', false, '']);
  turn.done();
  await f.site.tell(turn.events.slice(-1));
  await f.wait();
  assert.deepEqual([f.main().disabled, stop(), f.typed()], [false, null, []]);
});

test('a text that the workstation refuses keeps its place and the control, and says why', async (t) => {
  for (const reason of ['question-open', 'session-busy', 'state-unknown', 'text-not-plain', 'text-left'] as const) {
    await t.test(reason, async (t) => {
      const f = await session(t);
      await f.send('Bonjour');
      await f.answer(1, 'refused', reason);
      assert.deepEqual([f.field.value, f.delivery('Bonjour')], ['Bonjour', says('chat.notSent') + ' ' + says(`chat.why.${reason}`)]);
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

test('a return does not leave once the workstation takes no text any more, and Claude, read here, keeps its own', async (t) => {
  for (const [cliHost, keys] of [['codex', ['Bonjour']], ['claude', ['Bonjour', '\r']]] as const) {
    await t.test(cliHost, async (t) => {
      const f = await session(t, { cliHost });
      await f.send('Bonjour');
      f.socket.emit({ t: 'cat.delta', ch: 1, catSeq: 3, nodeId: 'desk', removes: [], upserts: [{ ...work, cliHost, canRead: true, canSend: false, ...idle }] });
      await f.applied(1);
      assert.deepEqual(f.typed(), keys);
      if (cliHost === 'claude') return;
      assert.deepEqual([f.field.value, f.field.readOnly, f.delivery('Bonjour')], ['Bonjour', true, says('chat.unconfirmed')]);
      assert.equal(button(f.root, says('chat.retry')).disabled, true, 'nothing is taken now');
    });
  }
});

test('a return that is refused leaves a doubt: the same text can leave again, unchanged', async (t) => {
  const f = await doubted(t);
  assert.deepEqual([f.field.value, f.field.readOnly, f.delivery('Bonjour'), f.main().disabled], ['Bonjour', true, says('chat.unconfirmed'), true]);
  assert.equal(f.root.textContent!.includes(says('control.checked')), false);
  button(f.root, says('chat.retry')).click();
  await f.wait();
  assert.deepEqual(f.typed(), ['Bonjour', '\r', 'Bonjour']);
  await f.applied(3);
  await f.applied(4);
  assert.deepEqual([f.field.value, f.typed().length, f.field.readOnly], ['', 4, false]);
});

function clearHere(root: HTMLElement) {
  const trigger = button(root, says('chat.clear'));
  const controls = trigger.parentElement!;
  trigger.click();
  button(controls, says('confirmation.confirm')).click();
}

test('what is cleared here goes from the field alone after confirmation', async (t) => {
  const f = await session(t);
  await f.send('Bonjour');
  await f.wait(30_000);
  const trigger = () => button(f.root, says('chat.clear'));
  const review = trigger().parentElement!;
  const writes = f.typed().length;
  trigger().click();
  await f.wait();
  const cancel = button(review, says('confirmation.cancel'));
  assert.deepEqual([review.querySelector('h2')!.textContent, ...[...review.querySelectorAll('button')].map(button => button.textContent?.trim())],
    [says('chat.clearTitle'), 'Valider', 'Annuler']);
  assert.ok(button(review, 'Valider').classList.contains('danger'));
  assert.ok(f.root.ownerDocument.activeElement === cancel);
  cancel.click();
  await f.wait();
  assert.ok(f.root.ownerDocument.activeElement === trigger());
  assert.deepEqual([f.field.value, f.field.readOnly, f.typed().length], ['Bonjour', true, writes]);
  clearHere(f.root);
  await f.wait();
  assert.deepEqual([f.field.value, f.field.readOnly, f.delivery('Bonjour'), f.typed().length], ['', false, says('chat.unconfirmed'), writes]);
  await f.send('Autre chose');
  await f.answer(writes + 1, 'refused', 'text-left');
  assert.deepEqual([f.field.value, f.delivery('Autre chose')], ['Autre chose', says('chat.notSent') + ' ' + says('chat.why.text-left')]);
});

test('a late answer to a text that was cleared here does not touch the next one, and brings nothing back', async (t) => {
  for (const [result, reason] of [['applied'], ['uncertain'], ['refused', 'not-controller']] as const) {
    await t.test(result, async (t) => {
      const f = await session(t);
      await f.send('Bonjour');
      await f.wait(30_000);
      clearHere(f.root);
      await f.send('Autre chose');
      await f.answer(1, result, reason);
      assert.deepEqual([f.field.value, f.root.querySelectorAll('.doubt button').length, f.delivery('Autre chose')], ['Autre chose', 0, says('chat.sending')]);
      await f.applied(2);
      await f.applied(3);
      assert.deepEqual([f.typed(), f.field.value, f.delivery('Autre chose')], [['Bonjour', 'Autre chose', '\r'], '', says('chat.received')]);
      assert.equal(f.socket.sent.some((record) => record.t === 'term.ctl' && record.action === 'release'), false);
    });
  }
  await t.test('before the next one', async (t) => {
    const f = await session(t);
    await f.send('Bonjour');
    await f.wait(30_000);
    clearHere(f.root);
    await f.answer(1, 'uncertain');
    assert.deepEqual([f.field.value, f.field.readOnly, f.root.querySelectorAll('.doubt button').length, f.delivery('Bonjour')], ['', false, 0, says('chat.unconfirmed')]);
    assert.equal(f.root.textContent!.includes(says('control.checked')), false);
  });
});

test('a text in doubt comes back to the field: it can change, the doubt stays said, and nothing leaves without a tap', async (t) => {
  const f = await doubted(t);
  button(f.root, says('chat.takeBack')).click();
  await f.wait();
  assert.deepEqual([f.field.value, f.field.readOnly, f.main().disabled, f.delivery('Bonjour')], ['Bonjour', false, false, says('chat.unconfirmed')]);
  assert.equal(f.root.querySelectorAll('.doubt button').length, 0);
  f.write('Bonjour encore');
  assert.equal(f.delivery('Bonjour'), says('chat.unconfirmed'));
  assert.equal(f.typed().length, 2);
  f.main().click();
  await f.wait();
  await f.applied(3);
  await f.applied(4);
  assert.deepEqual([f.typed().slice(2), f.field.value, f.delivery('Bonjour encore')], [['Bonjour encore', '\r'], '', says('chat.received')]);
});

test('a message without an answer in time comes back to the field too, next to the check of the workstation', async (t) => {
  const f = await session(t, { cliHost: 'claude' }, { says: capabilities });
  await f.send('Bonjour');
  assert.equal(f.site.asked('messages').length, 1);
  await f.wait(30_000);
  const buttons = () => [...f.root.querySelectorAll('.doubt button')].map((node) => node.textContent!.trim());
  assert.deepEqual([buttons(), f.field.readOnly, f.delivery('Bonjour')], [[says('control.checked'), says('chat.takeBack')], true, says('chat.uncertain')]);
  button(f.root, says('chat.takeBack')).click();
  await f.wait();
  assert.deepEqual([buttons(), f.field.value, f.field.readOnly, f.main().disabled, f.delivery('Bonjour')], [[], 'Bonjour', false, false, says('chat.uncertain')]);
  assert.equal(f.site.asked('messages').length, 1, 'nothing leaves by itself');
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

test('a delayed echo of the first of two identical sends does not settle the second', async (t) => {
  const f = await session(t);
  await f.send('OK');
  await f.applied(1);
  await f.applied(2);
  await f.send('OK');
  await f.applied(3);
  await f.answer(4, 'uncertain');

  await f.site.tell(told('OK', true));
  await f.wait(1000);
  const recovery = button(f.root, says('chat.takeBack')).closest('article[data-role="user"]');
  assert.deepEqual([f.field.value, f.field.readOnly, recovery?.querySelector('.delivery-label')?.textContent],
    ['OK', true, says('chat.unconfirmed')]);
  assert.equal([...f.root.querySelectorAll('.delivery-label')].filter(node => node.textContent === says('chat.received')).length, 1);
});

test('a single echo cannot identify which of two uncertain tries reached the workstation', async (t) => {
  const f = await doubted(t);
  button(f.root, says('chat.retry')).click();
  await f.wait();
  await f.applied(3);
  await f.answer(4, 'uncertain');
  await f.site.tell(told('Bonjour', true));
  await f.wait(1000);
  assert.deepEqual([f.field.value, f.field.readOnly, f.delivery('Bonjour')], ['Bonjour', true, says('chat.unconfirmed')]);
  assert.doesNotMatch(f.root.textContent!, /Reçu/);
});

for (const recover of ['chat.retry', 'chat.takeBack'] as const) for (const echoFirst of [false, true]) {
  test(`${recover}: a confirmed resend appears once when its echo comes ${echoFirst ? 'before' : 'after'} the receipt`, async (t) => {
    const f = await doubted(t);
    await f.wait();
    button(f.root, says(recover)).click();
    if (recover === 'chat.takeBack') {
      await f.wait();
      f.main().click();
      f.grant(8);
    }
    await f.wait();
    await f.applied(3);
    assert.deepEqual(f.typed(), ['Bonjour', '\r', 'Bonjour', '\r']);
    const echo = async () => { await f.site.tell(told('Bonjour', true)); await f.wait(1000); };
    if (echoFirst) {
      await echo();
      assert.equal(f.field.value, 'Bonjour');
      assert.doesNotMatch(f.root.textContent!, /Reçu/);
    }
    await f.applied(4);
    if (!echoFirst) await echo();
    const prompts = [...f.root.querySelectorAll('article[data-role="user"] .st-chatMessage__text')].map(node => node.textContent);
    const labels = [...f.root.querySelectorAll('.delivery-label')].map(node => node.textContent);
    assert.deepEqual([prompts, labels, f.field.value], [['Bonjour', 'Bonjour'], [says('chat.unconfirmed'), says('chat.received')], '']);
  });
}

test('taking back and resending the same words does not turn an ambiguous echo into proof', async (t) => {
  const f = await doubted(t);
  button(f.root, says('chat.takeBack')).click();
  await f.wait();
  f.main().click();
  f.grant(8);
  await f.wait();
  await f.applied(3);
  await f.site.tell(told('Bonjour', true));
  await f.wait(1000);
  await f.answer(4, 'uncertain');
  assert.deepEqual([f.field.value, f.field.readOnly], ['Bonjour', true]);
  assert.doesNotMatch(f.root.textContent!, /Reçu/);
});

test('from the tap to its end, the field holds the text that leaves, and nothing else', async (t) => {
  const f = await session(t);
  const locked = () => [f.field.value, f.field.readOnly];
  f.write('Bonjour');
  f.main().click();
  await f.wait();
  assert.deepEqual(locked(), ['Bonjour', true], 'control is on its way');
  f.grant();
  await f.wait();
  await f.applied(1);
  assert.deepEqual([locked(), f.typed()], [['Bonjour', true], ['Bonjour', '\r']]);
  await f.applied(2);
  assert.deepEqual(locked(), ['', false]);
});

test('Claude, read here, keeps a field to write the next text in', async (t) => {
  const f = await session(t, { cliHost: 'claude' });
  await f.send('Bonjour');
  await f.applied(1);
  f.write('La suite');
  assert.equal(f.field.readOnly, false);
  await f.applied(2);
  assert.deepEqual([f.field.value, f.typed()], ['La suite', ['Bonjour', '\r']]);
});

for (const [edits, remaining] of [
  [['', 'Run tests'], 'Run tests'],
  [['', 'Run'], 'Run'],
] as const) test(`a Claude receipt preserves the next draft after edits ${JSON.stringify(edits)}`, async (t) => {
  const f = await session(t, { cliHost: 'claude' });
  await f.send('Run');
  await f.applied(1);
  assert.deepEqual(f.typed(), ['Run', '\r']);
  for (const text of edits) f.write(text);
  await f.applied(2);
  assert.deepEqual([f.field.value, f.delivery('Run')], [remaining, says('chat.received')]);
});

for (const [kind, type, start, data, remaining] of [
  ['append', 'insertText', 3, ' tests', ' tests'],
  ['paste at the end', 'insertFromPaste', 3, ' tests', ' tests'],
  ['paste over all', 'insertFromPaste', 0, 'Run tests', 'Run tests'],
  ['paste over part', 'insertFromPaste', 1, 'un tests', 'Run tests'],
  ['autocorrect', 'insertReplacementText', 3, 'Run tests', 'Run tests'],
  ['dictation without beforeinput', 'insertText', 3, 'Run tests', 'Run tests'],
] as const) test(`a Claude receipt preserves the next draft after ${kind}`, async (t) => {
  const f = await session(t, { cliHost: 'claude' });
  await f.send('Run');
  await f.applied(1);
  f.field.setSelectionRange(start, 3);
  const event = { bubbles: true, inputType: type, data };
  if (kind !== 'dictation without beforeinput') f.field.dispatchEvent(new f.window.InputEvent('beforeinput', event) as unknown as Event);
  f.field.value = 'Run tests';
  f.field.dispatchEvent(new f.window.InputEvent('input', event) as unknown as Event);
  await f.applied(2);
  assert.deepEqual([f.field.value, f.delivery('Run')], [remaining, says('chat.received')]);
});

test('a Claude receipt keeps the text under an active composition', async (t) => {
  const f = await session(t, { cliHost: 'claude' });
  await f.send('Run');
  await f.applied(1);
  f.field.select();
  f.field.dispatchEvent(new f.window.Event('compositionstart', { bubbles: true }) as unknown as Event);
  await f.applied(2);
  assert.deepEqual([f.field.value, f.delivery('Run')], ['Run', says('chat.received')]);
  f.write('Run 検索');
  f.field.dispatchEvent(new f.window.Event('compositionend', { bubbles: true }) as unknown as Event);
  assert.equal(f.field.value, 'Run 検索');
});

test('a return does not leave in a session that has begun something else, whatever it says that it takes', async (t) => {
  for (const canRead of [false, true]) for (const activity of ['working', 'stuck', 'stalled', 'waiting_human']) {
    await t.test(`${activity}, ${canRead ? 'readable' : 'unread'}`, async (t) => {
      const f = await session(t, { cliHost: 'vibe', canRead });
      await f.send('Bonjour');
      await f.activity(3, activity);
      await f.applied(1);
      assert.deepEqual([f.typed(), f.field.value, f.delivery('Bonjour')], [['Bonjour'], 'Bonjour', says(canRead ? 'chat.unconfirmed' : 'chat.unread.unconfirmed')]);
    });
  }
});

test('a second try that the workstation refuses leaves the same doubt, with its reason', async (t) => {
  const f = await doubted(t);
  button(f.root, says('chat.retry')).click();
  await f.wait();
  await f.answer(3, 'refused', 'question-open');
  assert.deepEqual([f.field.value, f.field.readOnly, f.delivery('Bonjour')], ['Bonjour', true, says('chat.notSent') + ' ' + says('chat.why.question-open')]);
  assert.ok(f.root.textContent!.includes(says('chat.unconfirmed')));
  await f.site.tell(told('Bonjour', true));
  await f.wait(1000);
  assert.deepEqual([f.field.value, f.field.readOnly], ['', false], 'the first one can still show up');
});

test('the field is never lost: each wait has an end, and what is in doubt is cleared here without a link or control', async (t) => {
  await t.test('control never comes', async (t) => {
    const f = await session(t);
    f.write('Bonjour');
    f.main().click();
    await f.wait(30_000);
    assert.deepEqual([f.field.value, f.field.readOnly], ['Bonjour', false], 'nothing left: it is a draft again');
    f.grant();
    await f.wait();
    assert.deepEqual(f.typed(), []);
  });
  for (const why of ['the program says nothing', 'the workstation is cut']) {
    await t.test(why, async (t) => {
      const f = await session(t);
      await f.send('Bonjour');
      if (why.includes('cut')) f.socket.emit({ ...address, t: 'err', code: 'node-offline', retryable: true, resuming: true });
      await f.wait(30_000);
      assert.deepEqual([f.field.value, f.field.readOnly, f.delivery('Bonjour')], ['Bonjour', true, says('chat.unconfirmed')]);
      if (why.includes('cut')) assert.equal(button(f.root, says('chat.retry')).disabled, true);
      clearHere(f.root);
      await f.wait();
      assert.deepEqual([f.field.value, f.field.readOnly, f.typed()], ['', false, ['Bonjour']]);
      f.write('Autre chose');
      assert.equal(f.field.value, 'Autre chose');
    });
  }
});

test('what is cleared leaves no button to press, also when control does not come back', async (t) => {
  const f = await doubted(t);
  f.socket.emit({ ...address, t: 'term.ctl.state', state: 'released', epoch: 7 } as never);
  await f.wait();
  clearHere(f.root);
  f.socket.emit({ ...address, t: 'term.ctl.state', state: 'refused-held' } as never);
  await f.wait();
  assert.equal(f.root.querySelector('#conversation')!.textContent!.includes(says('control.checked')), false);
  assert.deepEqual([f.field.value, f.field.readOnly], ['', false]);
  f.write('Autre chose');
  f.main().click();
  f.grant(8);
  await f.wait();
  assert.deepEqual(f.typed().slice(2), ['Autre chose'], 'the next text asks for control by itself');
});

test('without a conversation to look at, a doubt sends the person to the workstation', async (t) => {
  const f = await doubted(t, { cliHost: 'vibe', canRead: false });
  assert.equal(f.delivery('Bonjour'), says('chat.unread.unconfirmed'));
});

test('Claude keeps its button after a doubt and a manual message does not confirm a checked attempt', async (t) => {
  const f = await doubted(t, { cliHost: 'claude' });
  assert.deepEqual([f.delivery('Bonjour'), f.field.readOnly], [says('terminal.send.uncertain'), false]);
  assert.ok(button(f.root, says('control.checked')));
  assert.equal(f.root.textContent!.includes(says('chat.retry')), false);
  button(f.root, says('control.checked')).click();
  await f.wait();
  f.write('La suite');
  await f.site.tell(told('Bonjour', true));
  await f.wait();
  assert.deepEqual([f.field.value, f.delivery('Bonjour')], ['La suite', says('chat.delivery.unconfirmed')]);
  assert.doesNotMatch(f.root.textContent!, /Reçu/);
});
