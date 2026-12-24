import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { BrowserRecord, ControlState } from '../src/broker/protocol.ts';
import type { ConnStateHint } from '../src/ui/catalogue/conn-state.ts';
import { messages } from '../src/ui/i18n/messages.ts';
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
  const windows: { ticket?: string; closed: boolean; proved?: () => void }[] = [];
  const site: { hint?: ConnStateHint } = {};
  const view = openTerminal(f.root, {
    ...address, nodeId: 'desk', title: () => 'Work', close() {}, nextChannel: () => 3, terminal: f.terminal,
    send(record) { sent.push(record); return true; }, getConnState: () => site.hint,
    stepUp: {
      openCeremony(signal, handlers) {
        const popup: (typeof windows)[number] = { closed: false, proved: handlers?.onRetry };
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
  const control = (state: object) => view.receive({ ...address, v: 1, s: 2, t: 'term.ctl.state', ...state } as unknown as ControlState & { v: 1; s: number });
  return {
    ...f, view, site, field, windows, control,
    send(text: string, name = take) { field.value = text; button(f.root, name).click(); },
    asked: () => sent.filter((record) => record.t === 'term.ctl').length,
    texts: () => sent.filter((record) => record.t === 'term.in').map(({ dataB64 }) => Buffer.from(dataB64, 'base64').toString()),
    applied(inSeq: number) {
      view.receive({ v: 1, s: 9, t: 'term.in.ack', ch: 2, inSeq, result: 'applied' });
      t.mock.timers.tick(RETURN_PAUSE_MS);
    },
    says: (key: keyof typeof messages) => f.root.textContent!.includes(messages[key].en),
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
  const hint = { mode: 'full', latches: { killed: false, quarantined: false, recoveryRequired: false }, brokerFencePending: false } as unknown as ConnStateHint;
  site.hint = { ...hint, controlGrant: false };
  send('Go on');
  control({ state: 'granted', epoch: 1 });
  assert.deepEqual(texts(), []);
  site.hint = { ...hint, controlGrant: true };
  view.hintUpdated();
  assert.deepEqual(texts(), ['Go on']);
});

for (const [name, lose] of [
  ['the site refuses control', ({ control }) => control({ state: 'refused-held' })],
  ['the person gives up', ({ control, root }) => {
    control({ ...ticket, startTicket: undefined });
    button(root, messages['stepUp.cancel'].en).click();
  }],
  ['the link is cut', ({ view }) => view.suspend()],
  ['the workstation leaves during the passkey step', ({ view, control }) => { control(ticket); view.hold(); }],
  ['the site locks', ({ view }) => view.restrict()],
] as [string, (terminal: ReturnType<typeof watched>) => void][]) {
  test(`when ${name}, nothing leaves, then or later, and the text stays`, (t) => {
    const terminal = watched(t);
    const { view, field, send, windows, control, texts, says } = terminal;
    send('Keep me');
    lose(terminal);
    assert.deepEqual([field.value, field.readOnly, says('terminal.send.refused')], ['Keep me', false, true]);
    // What was cut comes back, and the person takes control, or ends the passkey step that goes on.
    if (name.includes('link')) view.resume();
    view.back();
    view.receive({ ...opened, v: 1, s: 5 });
    if (view.snapshot().canAcquire) view.acquire();
    else windows[0].proved!();
    control({ state: 'granted', epoch: 2 });
    assert.equal(view.snapshot().writable, true);
    assert.deepEqual([texts(), field.value], [[], 'Keep me'], 'control alone never sends a text');
  });
}

test('an empty field takes the focus, and a session that ended keeps its text', (t) => {
  const { field, send, asked, view, root, window } = watched(t);
  send('');
  assert.equal(asked(), 0);
  assert.equal(window.document.activeElement?.getAttribute('aria-label'), 'Send line to terminal');
  field.value = 'Too late';
  view.receive({ v: 1, s: 3, t: 'term.exit', ch: 2, sid: address.sid });
  assert.deepEqual([field.value, field.readOnly, button(root, 'Send').disabled], ['Too late', true, true]);
});
