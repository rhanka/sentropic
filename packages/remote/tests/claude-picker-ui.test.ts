import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { flushSync, mountShell } from '#remote-shell';
import { openTerminal } from '../src/ui/terminal/view.ts';
import { QUIET_MS } from '../src/ui/chat/feed.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import { browserFixture, address, button, opened } from './fixtures/ui/browser.ts';
import { empty, fable, fakeClaude, high, ready } from './fixtures/ui/claude.ts';
import { capabilities, conversationSite, flow } from './fixtures/ui/site.ts';
import { menuReview, saveMenuTest } from './fixtures/ui/tape.ts';

async function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const page = browserFixture();
  const shell = mountShell(page.root);
  const site = conversationSite();
  const view = 'v'.repeat(32);
  const claude = fakeClaude(view);
  const sent: string[] = [];
  const terminal = openTerminal(page.root.ownerDocument.createElement('div'), {
    ...address, nodeId: 'desk', title: () => 'Work', close() {}, nextChannel: () => 3, terminal: page.terminal,
    send(record) { sent.push(record.t); return true; },
  });
  t.after(async () => { shell.dispose(); terminal.dispose(); await page.window.happyDOM.close(); });
  const root = shell.conversation;
  root.hidden = false;
  shell.openConversation({ claude, terminal, sid: address.sid, draft: { text: 'Keep this text' }, fetcher: site.fetch,
    agent: () => 'Claude', metadata: () => ({ model: 'Opus 4.6' }), waiting: () => false, panes() {} });
  terminal.start();
  terminal.receive({ ...opened, v: 1, s: 1, chatViewRef: view });
  await flow();
  await site.say(capabilities);
  await site.tell(menuReview());
  await flow();
  t.mock.timers.tick(QUIET_MS);
  const frame = () => new Promise<void>(resolve => page.window.requestAnimationFrame(() => { flushSync(); resolve(); }));
  await frame();
  assert.deepEqual(sent, ['term.open', 'credit']);
  sent.length = 0;
  return { root, site, claude, sent, frame, shell,
    grant: () => terminal.receive({ ...address, v: 1, s: 2, t: 'term.ctl.state', state: 'granted', epoch: 7 }) };
}

test('reading and expiry preserve the draft, focus, transcript, scroll position and pending card', async t => {
  const { root, claude, site, frame, sent } = await setup(t);
  const field = root.querySelector('textarea')!;
  const log = root.querySelector<HTMLElement>('[role=log]')!;
  const entry = log.firstElementChild;
  log.scrollTop = 22;
  field.focus();
  field.setSelectionRange(2, 4);
  assert.equal(root.querySelector('[aria-haspopup=listbox]'), null);
  claude.read(ready(), false);
  flushSync();
  assert.equal(root.ownerDocument.activeElement === field, true);
  assert.deepEqual([field.selectionStart, field.selectionEnd, log.scrollTop], [2, 4, 22]);
  assert.equal(log.firstElementChild === entry, true);
  assert.match(root.innerText, /Last reply/);
  assert.match(root.innerText, /Opus 4.6/);
  await site.tell(saveMenuTest());
  await frame();
  const card = log.querySelector('.st-chatPermission');
  assert.ok(card);
  button(root, 'Model · Sonnet 5.6').click();
  flushSync();
  assert.equal(root.querySelector('[role=option]'), null);
  claude.read({ ...ready(), expiresAtMs: Date.now() - 1 });
  flushSync();
  assert.ok(log.querySelector('.st-chatPermission') === card);
  assert.equal(root.querySelector('textarea') === field, true);
  assert.equal(field.value, 'Keep this text');
  assert.deepEqual(sent, []);
});

test('model choices exclude the current row and an observer can decline the reread without any order', async t => {
  const { root, claude, sent, frame, site, grant } = await setup(t);
  claude.read(ready(), false);
  const choose = async () => {
    button(root, 'Model · Sonnet 5.6').click();
    await frame();
    const options = [...root.querySelectorAll<HTMLElement>('[role=option]')];
    assert.deepEqual(options.map(option => option.innerText.trim()), [fable.name]);
    options[0].click();
    await frame();
    assert.match(root.innerText, /Fable 5.2.*whole conversation.*cost more/);
    assert.ok(root.ownerDocument.activeElement === button(root, 'Cancel'), 'Cancel has initial focus and costs nothing');
  };
  await choose();
  button(root, 'Cancel').click();
  await frame();
  assert.deepEqual(sent, []);
  await choose();
  button(root, 'Switch only without reread').click();
  assert.deepEqual(sent, ['term.ctl']);
  assert.equal(site.asked('changes').length, 0);
  grant();
  const [change] = site.asked('changes');
  assert.deepEqual(change.body, { revision: ready().revision, model: fable.id, allowReread: false });
  assert.equal(button(root, 'Send message').disabled, true);
  assert.equal(root.querySelector('textarea')!.readOnly, false);
});

test('all six unavailable states explain the reason in both languages and no effort is invented', async t => {
  const { root, shell, claude } = await setup(t);
  for (const locale of ['fr', 'en'] as const) {
    root.ownerDocument.documentElement.lang = locale;
    shell.localize();
    for (const reason of ['tool', 'version', 'no-guard', 'layout', 'denied', 'route'] as const) {
      claude.read({ ...empty, availability: 'unavailable', reason });
      flushSync();
      assert.ok(root.innerText.includes(messages[`claude.${reason}`][locale]), locale + ' ' + reason + ' ' + root.innerText.slice(-220));
      assert.doesNotMatch(root.innerText, /terminal/i);
    }
  }
  claude.read(ready(undefined, fable, null));
  assert.ok(button(root, 'Load choices'));
  assert.doesNotMatch(root.innerText, /High|Medium/);
  claude.read(ready(undefined, fable, high));
  button(root, 'Effort · High').click();
  await flow();
  assert.deepEqual([...root.querySelectorAll('[role=option]')].map(el => el.textContent?.trim()), ['High', 'Max']);
});

test('choosing Max sends the exact token once and explains the cost in the list and after confirmation', async t => {
  const { root, claude, site, grant, frame, shell } = await setup(t);
  const current = ready(undefined, fable, high);
  claude.read(current, false);
  button(root, 'Effort · High').click();
  await frame();
  assert.match(root.innerText, /Max can use a lot and answer slowly\./);
  const max = [...root.querySelectorAll<HTMLElement>('[role=option]')].find(row => row.innerText.trim() === 'Max')!;
  max.click();
  grant();
  assert.deepEqual(site.asked('changes').map(call => call.body), [{ revision: current.revision, level: 'max' }]);
  assert.ok(button(root, 'Effort · High'));
  const orderId = site.asked('changes')[0].headers.get('Idempotency-Key')!;
  const updated = ready('DDDDDDDDDDDDDDDDDDDDDA', fable, { token: 'max', label: 'Max' });
  claude.read(updated);
  claude.result({ orderId, disposition: 'applied', revision: updated.revision, current: updated.current });
  root.ownerDocument.documentElement.lang = 'fr';
  shell.localize();
  assert.ok(button(root, 'Effort · Max'));
  assert.match(root.innerText, /Max peut consommer beaucoup et répondre lentement\./);
});

test('an unknown refusal gives no invented explanation in either language', async t => {
  const { root, claude, site, grant, frame, shell } = await setup(t);
  site.next.writes.push(Response.json({ reason: 'unsupported' }, { status: 409 }));
  claude.read(ready(), false);
  button(root, 'Effort · Medium').click();
  await frame();
  root.querySelectorAll<HTMLElement>('[role=option]')[1].click();
  grant();
  await flow();
  await frame();
  const status = root.querySelector<HTMLElement>('.picker [role=status]')!;
  assert.equal(status.innerText.trim(), 'Change refused, reason unknown');
  root.ownerDocument.documentElement.lang = 'fr';
  shell.localize();
  await frame();
  assert.equal(status.innerText.trim(), 'Modification refusée, raison inconnue');
  assert.equal(site.asked('changes').length, 1);
});
