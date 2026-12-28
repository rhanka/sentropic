import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { flushSync, mountShell } from '#remote-shell';
import { openTerminal } from '../src/ui/terminal/view.ts';
import { QUIET_MS } from '../src/ui/chat/feed.ts';
import { words } from '../src/ui/chat/words.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import { browserFixture, address, button, opened } from './fixtures/ui/browser.ts';
import { empty, fable, fakeClaude, high, ready } from './fixtures/ui/claude.ts';
import { capabilities, conversationSite, flow } from './fixtures/ui/site.ts';
import { menuReview, saveMenuTest } from './fixtures/ui/tape.ts';

function picker(root: HTMLElement) {
  flushSync();
  const trigger = root.querySelector<HTMLButtonElement>('.picker button[aria-haspopup=dialog]');
  assert.ok(trigger);
  return trigger;
}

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

test('should keep the last answer group name before and after the first reading in both languages', async t => {
  const { root, shell, claude, frame } = await setup(t);
  const last = (locale: 'en' | 'fr') => root.querySelector(`[role="group"][aria-label="${words(locale).lastModel}"]`);
  const mark = last('en');
  assert.ok(mark);
  assert.equal(mark.getAttribute('title'), words('en').lastModel);
  assert.equal(mark.textContent?.trim(), 'Opus 4.6');
  claude.bootstrap(null);
  t.mock.timers.tick(3000);
  await frame();
  assert.equal(last('en'), mark);
  assert.equal(root.querySelector('.picker'), null);
  claude.read({ ...empty, availability: 'unavailable', reason: 'no-guard' });
  await frame();
  assert.ok(!last('en'));
  picker(root).click();
  await frame();
  assert.ok(last('en')?.closest('.picker'));
  assert.ok(root.querySelector('.claude-picker-menu')?.textContent?.includes(messages['claude.no-guard'].en));
  root.ownerDocument.documentElement.lang = 'fr';
  shell.localize();
  await frame();
  assert.ok(last('fr')?.closest('.picker'));
  assert.ok(root.querySelector('.claude-picker-menu')?.textContent?.includes(messages['claude.no-guard'].fr));
});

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
  assert.doesNotMatch(root.querySelector('.chat-composer-footer')!.textContent!, /Last reply|Opus 4.6/);
  await site.tell(saveMenuTest());
  await frame();
  const card = log.querySelector('.st-chatPermission');
  assert.ok(card);
  const trigger = picker(root);
  trigger.click();
  await frame();
  const choices = [...root.querySelectorAll<HTMLElement>('[role=option]')];
  assert.ok(choices.length && choices.every(row => row.getAttribute('aria-disabled') === 'true'));
  choices[0].click();
  claude.read({ ...ready(), expiresAtMs: Date.now() - 1 });
  flushSync();
  assert.ok(root.querySelector('.claude-picker-menu')?.textContent?.includes(messages['claude.lastKnown'].en));
  assert.equal(trigger.getAttribute('aria-disabled'), null);
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  assert.ok(log.querySelector('.st-chatPermission') === card);
  assert.equal(root.querySelector('textarea') === field, true);
  assert.equal(field.value, 'Keep this text');
  assert.deepEqual(sent, []);
});

test('model choices exclude the current row and an observer can decline the reread without any order', async t => {
  const { root, claude, sent, frame, site, grant } = await setup(t);
  claude.read(ready(), false);
  const choose = async () => {
    picker(root).click();
    await frame();
    const options = [...root.querySelectorAll<HTMLElement>('[aria-label=Model] [role=option]')];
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
  assert.equal(root.ownerDocument.activeElement, picker(root));
  await choose();
  button(root, 'Switch only without reread').click();
  assert.deepEqual(sent, ['term.ctl']);
  assert.equal(site.asked('changes').length, 0);
  grant();
  const [change] = site.asked('changes');
  assert.deepEqual(change.body, { revision: ready().revision, model: fable.id, allowReread: false });
  flushSync();
  assert.equal(root.querySelector('.picker-notice')?.textContent, 'Confirming model change…');
  assert.equal(button(root, 'Send message').disabled, true);
  assert.equal(root.querySelector('textarea')!.readOnly, false);
  const applied = ready('DDDDDDDDDDDDDDDDDDDDDA', fable, null);
  claude.read(applied);
  claude.result({ orderId: change.headers.get('Idempotency-Key')!, disposition: 'applied',
    current: applied.current, revision: applied.revision });
  flushSync();
  assert.equal(root.querySelector('.picker-notice')?.textContent, 'Model change applied.');
});

test('all six unavailable states explain the reason in both languages and no effort is invented', async t => {
  const { root, shell, claude } = await setup(t);
  for (const locale of ['fr', 'en'] as const) {
    root.ownerDocument.documentElement.lang = locale;
    shell.localize();
    for (const reason of ['tool', 'version', 'no-guard', 'layout', 'denied', 'route'] as const) {
      claude.read({ ...empty, availability: 'unavailable', reason });
      flushSync();
      const trigger = picker(root);
      const unavailable = locale === 'fr' ? 'Modèle non disponible' : 'Model unavailable';
      assert.equal(trigger.querySelector('.name')?.textContent, unavailable);
      if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click();
      flushSync();
      const details = root.querySelector('.claude-picker-menu .details')!;
      assert.equal(details.firstElementChild?.textContent, messages[`claude.${reason}`][locale]);
      assert.ok(!details.textContent?.includes(unavailable));
      assert.doesNotMatch(details.textContent!, /terminal/i);
    }
  }
  claude.read(ready(undefined, fable, null));
  assert.equal(picker(root).getAttribute('aria-expanded'), 'false');
  picker(root).click();
  assert.ok(button(root, 'Load choices'));
  assert.doesNotMatch(picker(root).getAttribute('aria-label')!, /High|Medium/);
  claude.read(ready(undefined, fable, high));
  if (picker(root).getAttribute('aria-expanded') !== 'true') picker(root).click();
  await flow();
  assert.deepEqual([...root.querySelectorAll('[aria-label=Effort] [role=option]')].map(el => el.textContent?.trim()), ['High', 'Max']);
});

test('choosing Max sends the exact token once and explains the cost in the list and after confirmation', async t => {
  const { root, claude, site, grant, frame, shell } = await setup(t);
  const current = ready(undefined, fable, high);
  claude.read(current, false);
  picker(root).click();
  await frame();
  assert.match(root.innerText, /Max can use a lot and answer slowly\./);
  const max = [...root.querySelectorAll<HTMLElement>('[role=option]')].find(row => row.innerText.trim() === 'Max')!;
  max.click();
  grant();
  assert.deepEqual(site.asked('changes').map(call => call.body), [{ revision: current.revision, level: 'max' }]);
  assert.match(picker(root).getAttribute('aria-label')!, /High$/);
  assert.equal(root.querySelector('.picker-notice')?.textContent, 'Confirming effort change…');
  const orderId = site.asked('changes')[0].headers.get('Idempotency-Key')!;
  const updated = ready('DDDDDDDDDDDDDDDDDDDDDA', fable, { token: 'max', label: 'Max' });
  claude.read(updated);
  claude.result({ orderId, disposition: 'applied', revision: updated.revision, current: updated.current });
  root.ownerDocument.documentElement.lang = 'fr';
  shell.localize();
  assert.match(picker(root).getAttribute('aria-label')!, /Max$/);
  assert.equal(root.querySelector('.picker-notice')?.textContent, "Changement d'effort appliqué.");
  assert.doesNotMatch(root.innerText, /Max peut consommer beaucoup et répondre lentement\./);
  picker(root).click();
  await frame();
  assert.match(root.innerText, /Max peut consommer beaucoup et répondre lentement\./);
});

for (const [subject, en, fr] of [
  ['model', 'Model change refused, reason unknown.', 'Changement de modèle refusé, raison inconnue.'],
  ['effort', 'Effort change refused, reason unknown.', "Changement d'effort refusé, raison inconnue."],
  ['inspect', 'Choice check refused, reason unknown.', 'Vérification des choix refusée, raison inconnue.'],
] as const) test(`an unknown ${subject} refusal names the action in both languages`, async t => {
  const { root, claude, site, grant, frame, shell } = await setup(t);
  site.next.writes.push(Response.json({ reason: 'unsupported' }, { status: 409 }));
  claude.read(subject === 'inspect' ? { ...empty, availability: 'inspect', reason: null } : ready(), false);
  picker(root).click();
  await frame();
  if (subject === 'inspect') button(root.querySelector<HTMLElement>('.claude-picker-menu')!, 'Load choices').click();
  else if (subject === 'model') {
    root.querySelector<HTMLElement>('[aria-label=Model] [role=option]')!.click();
    await frame();
    button(root, 'Switch only without reread').click();
  } else root.querySelectorAll<HTMLElement>('[aria-label=Effort] [role=option]')[1].click();
  grant();
  await flow();
  await frame();
  const status = root.querySelector<HTMLElement>('.picker-notice')!;
  assert.equal(status.innerText.trim(), en);
  root.ownerDocument.documentElement.lang = 'fr';
  shell.localize();
  await frame();
  assert.equal(status.innerText.trim(), fr);
  assert.equal(site.asked('changes').length, 1);
});
