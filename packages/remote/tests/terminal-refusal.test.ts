import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { BrowserErrorCode } from '../src/broker/protocol.ts';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import type { MessageKey } from '../src/ui/i18n/messages.ts';
import { address, browserFixture, button, opened, snapshotEnd, snapshotPart, work } from './fixtures/ui/browser.ts';

const en = (key: MessageKey) => messages[key].en;
// What each reason of the site leads to: the name of the button that helps, next to « Back to the list ».
const WAYS: Readonly<Record<BrowserErrorCode, string | undefined>> = {
  'not-available': 'Try again', capacity: 'Try again', 'stale-incarnation': undefined, excluded: undefined, 'not-controller': 'Take control again',
  'step-up-required': 'Confirm with your passkey', 'timebox-expired': 'Reconnect', killed: 'Try again', 'node-quarantined': 'Try again',
  'recovery-required': 'Try again', 'audit-unavailable': 'Try again', 'broker-generation-unconfirmed': 'Try again', 'protocol-error': 'Reload the page',
};
const CONTROL = ['not-controller', 'step-up-required'];
const output = { ...address, t: 'term.out', firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: btoa('hello') } as const;

/** The whole page, with one session open on the site. */
function open(t: TestContext) {
  const f = browserFixture();
  const app = mountRemote(f.root, { ...f, autoReconnect: true, schedule: () => () => {} });
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const list = (index: number) => {
    f.sockets[index].ready();
    f.sockets[index].emit(snapshotPart(1, 'desk', 'a', [work]));
    f.sockets[index].emit(snapshotEnd(2, 'desk', 'a'));
  };
  list(0);
  button(f.root, work.name!).click();
  const bar = f.root.querySelector<HTMLElement>('[slot=header-actions]')!;
  return {
    ...f, list,
    refuse: (code: string, retryable = false, ch = 2) => f.sockets.at(-1)!.emit({ t: 'err', ch, code, retryable } as never),
    said: () => bar.querySelector('[role=status]')!.textContent!.split(' · ')[0],
    tap: (name: string) => [...bar.querySelectorAll('button')].find(({ textContent }) => textContent === name)!.click(),
    offered: () => [...bar.querySelectorAll('button')].filter((node) => !node.closest('[hidden]') && !node.disabled).map((node) => node.textContent),
    sent: (type: string, index = f.sockets.length - 1) => f.sockets[index].sent.filter((record) => record.t === type),
  };
}

test('each reason of the site has its own sentence and a way out, in both languages, and never its code', (t) => {
  for (const [code, way] of Object.entries(WAYS)) {
    const page = open(t);
    if (CONTROL.includes(code)) page.sockets[0].emit(opened);
    page.refuse(code);
    assert.equal(page.said(), en(`refused.${code}` as MessageKey));
    assert.ok(page.offered().includes(CONTROL.includes(code) ? 'Close terminal' : 'Back to the list'), code);
    if (way) assert.ok(page.offered().includes(way), `${code}: ${page.offered()}`);
    else assert.equal(page.offered().includes('Try again'), false, code);
    assert.equal(page.root.textContent!.includes(code), false, code);
  }
  for (const language of ['en', 'fr'] as const) {
    const sentences = Object.keys(WAYS).map((code) => messages[`refused.${code}` as MessageKey][language]);
    assert.equal(new Set(sentences).size, 13);
  }
});

test('a reason that this page does not know still has a sentence, and can be tried again when the site says so', (t) => {
  const page = open(t);
  page.refuse('host-unavailable', true);
  assert.equal(page.said(), en('refused.unknown'));
  assert.deepEqual(page.offered().slice(0, 2), ['Back to the list', 'Try again']);
  page.refuse('toString', false, 3);
  assert.deepEqual([page.said(), page.offered().includes('Try again')], [en('refused.unknown'), false]);
});

test('another try takes another channel, and what was written waits in its field', (t) => {
  const page = open(t);
  const field = page.root.querySelector<HTMLInputElement>('#terminal-panel form input')!;
  field.value = 'make report';
  page.refuse('capacity', true);
  assert.deepEqual(page.sent('term.close').map(({ ch }) => ch), [2], 'the site forgets the first one');
  assert.equal(page.root.querySelector('#conversation [role=status]')!.textContent, '', 'nothing is on its way any more');
  page.tap('Try again');
  assert.deepEqual([page.said(), page.sent('term.open').map(({ ch }) => ch)], ['Opening terminal…', [2, 3]]);
  assert.ok(page.offered().includes('Close terminal'));
  page.refuse('capacity', true);
  assert.equal(page.said(), 'Opening terminal…', 'a late answer to the first try says nothing of this one');
  page.sockets[0].emit({ ...opened, ch: 3 });
  assert.deepEqual([page.said(), field.value], ['Viewing only', 'make report']);
});

test('a refusal goes back to the list, on another connection or on a new page, as its button says', (t) => {
  const page = open(t);
  page.refuse('excluded');
  assert.equal(button(page.root, 'Back to the list').className.includes('primary'), true, 'the only way out is in evidence');
  page.tap('Back to the list');
  assert.equal(page.root.querySelector<HTMLElement>('#terminal-panel')!.hidden, true);

  const late = open(t);
  late.refuse('timebox-expired');
  late.tap('Reconnect');
  assert.equal(late.said(), 'Connecting…');
  late.list(1);
  assert.deepEqual([late.said(), late.sent('term.open').length], ['Opening terminal…', 1]);

  const old = open(t);
  let loaded = 0;
  Object.defineProperty(old.window.location, 'reload', { configurable: true, value: () => { loaded++; } });
  old.refuse('protocol-error');
  old.tap('Reload the page');
  assert.equal(loaded, 1);
});

test('who loses control without a cut keeps the terminal, and one tap asks for it again', (t) => {
  const page = open(t);
  const [socket] = page.sockets;
  socket.emit(opened);
  socket.emit(output);
  button(page.root, 'Take control').click();
  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  assert.equal(page.said(), 'You have control');
  page.refuse('not-controller');
  assert.equal(page.said(), en('refused.not-controller'));
  assert.equal(page.surfaces[0].disposed, false);
  assert.equal(page.sent('term.close').length, 0);
  page.tap('Take control again');
  assert.equal(page.sent('term.ctl').length, 2);
});
