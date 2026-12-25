import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { BrowserRecord, ControlState } from '../src/broker/protocol.ts';
import type { ConnStateHint } from '../src/ui/catalogue/conn-state.ts';
import { commands } from '../src/ui/chat/commands.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import type { MessageKey } from '../src/ui/i18n/messages.ts';
import { t as text } from '../src/ui/i18n/text.ts';
import type { StepUpFlowOutcome } from '../src/ui/step-up/port.ts';
import { RETURN_PAUSE_MS } from '../src/ui/terminal/submission.ts';
import { openTerminal } from '../src/ui/terminal/view.ts';
import { address, browserFixture, button, opened } from './fixtures/ui/browser.ts';

const take = messages['terminal.takeSend'].en;

/** An open terminal without control, and the passkey windows that it opens. */
function watched(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = browserFixture();
  const sent: BrowserRecord[] = [];
  const windows: { ticket?: string; closed: boolean; proved?: () => void; unseen?: () => void }[] = [];
  const site: { hint?: ConnStateHint } = {};
  const view = openTerminal(f.root, {
    ...address, nodeId: 'desk', title: () => 'Work', close() {}, nextChannel: () => 3, terminal: f.terminal,
    send(record) { sent.push(record); return true; }, getConnState: () => site.hint,
    stepUp: {
      openCeremony(signal, handlers) {
        const popup: (typeof windows)[number] = { closed: false, proved: handlers?.onRetry, unseen: handlers?.onDetached };
        windows.push(popup);
        let settle!: (outcome: StepUpFlowOutcome) => void;
        const done = new Promise<StepUpFlowOutcome>((resolve) => { settle = resolve; });
        signal.addEventListener('abort', () => { popup.closed = true; settle({ status: 'cancelled' }); });
        return {
          popup: { get closed() { return popup.closed; }, close() {}, postMessage() {} }, handedOff: false,
          get started() { return popup.ticket !== undefined; },
          start(ticket) { popup.ticket = ticket; }, pending() {}, cancel() {}, done: () => done,
        };
      },
    },
  });
  t.after(async () => { view.dispose(); await f.window.happyDOM.close(); });
  view.start();
  view.receive({ ...opened, v: 1, s: 1 });
  const field = f.root.querySelector<HTMLInputElement>('input[aria-label="Send line to terminal"]')!;
  /** Where the page asked for this terminal last. */
  const ch = () => sent.filter((record) => record.t === 'term.open' || record.t === 'resume').at(-1)!.ch;
  const control = (state: object) => view.receive({ ...address, ch: ch(), v: 1, s: 2, t: 'term.ctl.state', ...state } as unknown as ControlState & { v: 1; s: number });
  return {
    ...f, view, site, field, windows, ch, control,
    send(text: string, name = take) { field.value = text; button(f.root, name).click(); },
    asked: () => sent.filter((record) => record.t === 'term.ctl').length,
    texts: () => sent.filter((record) => record.t === 'term.in').map(({ dataB64 }) => Buffer.from(dataB64, 'base64').toString()),
    applied(inSeq: number) {
      view.receive({ v: 1, s: 9, t: 'term.in.ack', ch: 2, inSeq, result: 'applied' });
      t.mock.timers.tick(RETURN_PAUSE_MS);
    },
    says: (key: MessageKey) => f.root.textContent!.includes(messages[key].en),
    /** What the page says right above the field and the keys, and what it has to say there of the button to press. */
    beside: () => field.closest('.st-chatComposer')!.previousElementSibling!.textContent,
    advice: (key?: MessageKey) => key ? text(f.root.ownerDocument, key, { button: messages[view.snapshot().take].en }) : '',
  };
}
const ticket = { state: 'refused-step-up-required', acquireChallengeId: 'ch_' + 'A'.repeat(19), startTicket: 'tk_' + 'A'.repeat(19) };

test('one tap takes control, with the passkey, and sends what the field shows then', (t) => {
  const { field, send, windows, control, texts, applied, asked, root, surfaces } = watched(t);
  assert.equal(field.disabled || field.readOnly, false, 'the field is open before control');
  send('Go on');
  assert.deepEqual([windows.length, asked(), texts().length], [1, 1, 0], 'the window opens inside that tap');
  button(root, messages['control.requesting'].en).click();
  control(ticket);
  assert.equal(windows[0].ticket, ticket.startTicket);
  field.value = 'Go on, please';
  windows[0].proved!();
  control({ state: 'granted', epoch: 1 });
  assert.deepEqual([windows.length, asked(), windows[0].closed], [1, 2, true], 'the second request names the proof');
  assert.deepEqual(texts(), ['Go on, please']);
  applied(1);
  applied(2);
  assert.deepEqual([texts(), field.value], [['Go on, please', '\r'], '']);
  assert.equal(surfaces[0].focusCount, 0, 'the person stays in the field');
  assert.equal(button(root, 'Send').disabled, false);
});

test('a control that the site confirms a moment later still sends', (t) => {
  const { site, send, control, texts, view } = watched(t);
  const hint = { mode: 'full', latches: { killed: false, quarantined: false }, brokerFencePending: false } as unknown as ConnStateHint;
  site.hint = { ...hint, controlGrant: false };
  send('Go on');
  control({ state: 'granted', epoch: 1 });
  assert.deepEqual(texts(), []);
  site.hint = { ...hint, controlGrant: true };
  view.hintUpdated();
  assert.deepEqual(texts(), ['Go on']);
});

test('what waits for control does not wait for the end of a repair too: when control comes in the middle of one, it is told at once', (t) => {
  const { view, windows, control } = watched(t);
  const told: string[] = [];
  view.withControl(() => { told.push('left'); }, () => { told.push('dropped'); });
  control(ticket);
  // Some output is lost: the terminal opens again, and its whole screen is still to come.
  view.receive({ ...opened, gap: true, latestSeq: 2, v: 1, s: 3 });
  windows[0].proved!();
  assert.deepEqual(told, []);
  control({ state: 'granted', epoch: 1 });
  assert.deepEqual(told, ['dropped']);
});

for (const [when, early] of [['while the lines of the past come again', true], ['once the output of now is there', false]] as const) {
  test(`a text that waits for control does not leave when the terminal opens again meanwhile and control comes ${when}`, (t) => {
    const { view, field, send, windows, control, texts, says } = watched(t);
    const output = (seq: number) => view.receive({ ...address, v: 1, s: 4, t: 'term.out', firstSeq: seq, lastSeq: seq, seg: 0, segLast: true, dataB64: btoa('Delete it? ') });
    // Nothing was on this screen at the tap.
    send('Yes');
    control(ticket);
    view.receive({ ...opened, latestSeq: 2, v: 1, s: 3 });
    output(1);
    if (!early) output(2);
    windows[0].proved!();
    control({ state: 'granted', epoch: 1 });
    if (early) output(2);
    assert.deepEqual([texts(), field.value, says('terminal.send.refused')], [[], 'Yes', true], 'nor does it leave after them');
    send('Yes', messages['terminal.send'].en);
    assert.deepEqual(texts(), ['Yes'], 'the person has seen the question');
  });
}

for (const direct of [false, true]) {
  test(`a text of the conversation that waits for control ${direct ? 'goes to a program that takes it as a message, whatever its screen shows' : 'does not leave either when the terminal opens again meanwhile: it would be typed there'}`, (t) => {
    const { view, windows, control, texts } = watched(t);
    const posted: unknown[] = [];
    const draft = { text: 'Yes' };
    const capabilities = direct ? { literalInput: 'installed-qualified', readyForInput: true, revision: 4 } : undefined;
    const chat = commands(address.sid, (path) => { posted.push(path); return new Promise(() => {}); }, view, draft,
      () => ({ state: 'live', capabilities, requests: 0, waiting: false, turn: undefined }), () => {}, () => {});
    t.after(() => chat.dispose());
    const opens = (latestSeq: number) => view.receive({ ...opened, chatViewRef: 'v'.repeat(32), latestSeq, v: 1, s: 3 });
    opens(0);
    chat.send('Yes');
    control(ticket);
    opens(1);
    view.receive({ ...address, v: 1, s: 4, t: 'term.out', firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: btoa('Delete it? ') });
    windows[0].proved!();
    control({ state: 'granted', epoch: 1 });
    assert.deepEqual([texts(), posted.length, draft.text, chat.outcome], [[], direct ? 1 : 0, 'Yes', direct ? 'pending' : 'kept']);
    if (direct) return;
    chat.send('Yes');
    assert.deepEqual(texts(), ['Yes'], 'the person has seen the question');
  });
}

const holds = { mode: 'restricted', latches: { killed: false, quarantined: false }, controlGrant: false, brokerFencePending: true } as unknown as ConnStateHint;
/** What can come between a tap and control, and what the page then says next to the keys. The bar speaks alone of a quarantine. */
const losses: readonly [string, (terminal: ReturnType<typeof watched>) => void, MessageKey?][] = [
  ['the site refuses control', ({ control }) => control({ state: 'refused-held' }), 'terminal.keys.take'],
  ['the person gives up', ({ control, root }) => {
    control({ ...ticket, startTicket: undefined });
    button(root, messages['stepUp.cancel'].en).click();
  }, 'terminal.keys.take'],
  ['the link is cut', ({ view }) => view.suspend(), 'terminal.keys.wait'],
  ['the workstation leaves during the passkey step', ({ view, control }) => { control(ticket); view.hold(); }, 'terminal.keys.wait'],
  ['the site holds', ({ view, site }) => {
    site.hint = holds;
    view.grantRevoked();
    view.receive({ v: 1, s: 4, t: 'err', ch: 2, code: 'broker-generation-unconfirmed', retryable: true, resuming: true });
  }, 'terminal.keys.wait'],
  ['the site is in quarantine', ({ view }) => view.restrict('node-quarantined')],
];
/** What was cut comes back. */
function mend(name: string, { view, site, ch }: ReturnType<typeof watched>) {
  site.hint = undefined;
  if (name.includes('link')) view.resume();
  if (/link|quarantine/u.test(name)) view.served();
  view.back();
  view.receive({ ...opened, ch: ch(), v: 1, s: 5 });
}
/** The person takes control, or ends the passkey step that goes on. */
function regain({ view, windows, control }: ReturnType<typeof watched>) {
  if (view.snapshot().canAcquire) view.acquire();
  else windows[0].proved!();
  control({ state: 'granted', epoch: 2 });
  assert.equal(view.snapshot().writable, true);
}

for (const [name, lose, closed] of losses) {
  test(`when ${name}, nothing leaves, then or later, and the text stays`, (t) => {
    const terminal = watched(t);
    const { field, send, texts, says } = terminal;
    send('Keep me');
    lose(terminal);
    assert.deepEqual([field.value, field.readOnly, says('terminal.send.refused')], ['Keep me', false, true]);
    mend(name, terminal);
    regain(terminal);
    assert.deepEqual([texts(), field.value], [[], 'Keep me'], 'control alone never sends a text');
  });

  test(`when ${name}, who came to answer a request reads what closes the keys and what to press, until they open`, (t) => {
    const terminal = watched(t);
    const { view, root, texts, beside, advice } = terminal;
    view.answer();
    assert.equal(beside(), '', 'control is on its way');
    lose(terminal);
    assert.deepEqual([beside(), button(root, '1').disabled], [advice(closed), true]);
    mend(name, terminal);
    assert.equal(beside(), advice(view.snapshot().canAcquire ? 'terminal.keys.take' : undefined), 'what is true now');
    regain(terminal);
    assert.deepEqual([beside(), button(root, '1').disabled, texts()], ['', false, []]);
  });
}

test('a second tap on a request leaves alone the passkey step that goes on in its window', (t) => {
  const terminal = watched(t);
  const { view, root, windows, control, asked, beside } = terminal;
  view.answer();
  control(ticket);
  // The page of the passkey cuts its window from this one, which then reads it as closed.
  windows[0].unseen!();
  assert.equal(view.snapshot().canAcquire, true, 'the bar offers to start over');
  view.answer();
  assert.deepEqual([windows.length, windows[0].closed, asked(), beside()], [1, false, 1, '']);
  windows[0].proved!();
  control({ state: 'granted', epoch: 1 });
  assert.equal(button(root, '1').disabled, false);
});

test('a text that waits for control gives way to who comes to answer a request: it would answer in their place', (t) => {
  const { view, field, send, windows, control, texts, asked, says } = watched(t);
  send('Go on');
  view.answer();
  assert.deepEqual([windows.length, asked(), says('terminal.send.refused')], [1, 1, true], 'control is asked for once');
  control({ state: 'granted', epoch: 1 });
  assert.deepEqual([view.snapshot().writable, texts(), field.value], [true, [], 'Go on']);
  send('Go on', 'Send');
  assert.deepEqual(texts(), ['Go on'], 'it leaves when the person says so');
});

test('an empty field takes the focus, and a session that ended keeps its text', (t) => {
  const { field, send, asked, view, root, window } = watched(t);
  send('');
  assert.equal(asked(), 0);
  assert.equal(window.document.activeElement?.getAttribute('aria-label'), 'Send line to terminal');
  field.value = 'Too late';
  view.receive({ v: 1, s: 3, t: 'term.exit', ch: 2, sid: address.sid });
  assert.deepEqual([field.value, field.readOnly, button(root, 'Send').disabled], ['Too late', true, true]);
});
