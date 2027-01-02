import { openConversation } from './fixtures/ui/browser.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { inputRecords } from '../src/broker/flow.ts';
import { clockJumpLoss, leaseExpiredLoss } from '../src/broker/protocol.ts';
import type { BrowserRecord } from '../src/broker/protocol.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import { localizeTexts } from '../src/ui/i18n/text.ts';
import { OPEN_TIMEOUT_MS, openTerminal } from '../src/ui/terminal/view.ts';
import { mountWithTerminal } from './fixtures/ui/standalone.ts';
import { mountPromptBar } from '../src/ui/terminal/prompt-bar.ts';
import { createXterm, installOutputPolicy } from '../src/ui/terminal/xterm.ts';
import type { MountTerminal, TerminalCallbacks, TerminalSurface } from '../src/ui/terminal/xterm.ts';
import { Terminal } from '@xterm/xterm/lib/xterm.mjs';
import {
  address, ansiOutput, browserFixture, button, hostileOutput, mobileViewport, opened, snapshotEnd, snapshotPart, work,
} from './fixtures/ui/browser.ts';

/** What the library looks for around it, for the time of a test. */
function around(t: TestContext, window: ReturnType<typeof browserFixture>['window']) {
  for (const [name, value] of Object.entries({ window, document: window.document, ResizeObserver: window.ResizeObserver })) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, name, prior);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
}

/** The library itself, in a page that gives no place to anything. */
function library(t: TestContext, callbacks: Partial<TerminalCallbacks> = {}) {
  const { window, root } = browserFixture();
  let surface: TerminalSurface | undefined;
  t.after(async () => {
    surface?.dispose();
    await window.happyDOM.close();
  });
  around(t, window);
  surface = createXterm(root, { key() {}, paste() {}, scrolled() {}, ...callbacks });
  return { window, surface };
}

test('should replay output, guard paste and stop, and fence input loss at 390 px', async (t) => {
  const fixture = browserFixture();
  const stops: unknown[] = [];
  const app = mountWithTerminal(fixture.root, { ...fixture, async stopIfIncarnation(target) { stops.push(target); return 'stopped'; } });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  assert.equal(fixture.window.innerWidth, mobileViewport.width);
  const [socket] = fixture.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'a', [work]));
  socket.emit(snapshotEnd(2, 'desk', 'a'));
  openConversation(fixture.root, work.name!).click();
  assert.deepEqual(socket.sent.find((record) => record.t === 'term.open'), {
    t: 'term.open', ch: 2, nodeId: 'desk', sid: work.sid, mode: 'observe',
    afterSeq: null, receivedSegBytes: 0, cols: 42, rows: 18,
  });
  socket.emit(opened);
  const [{ chunks, callbacks }] = fixture.surfaces;
  const emitOutput = (value: string, seq: number) => socket.emit({
    ...address, t: 'term.out', firstSeq: seq, lastSeq: seq, seg: 0, segLast: true, dataB64: btoa(value),
  });
  emitOutput('\x1b[32mreplay\x1b[0m', 1);
  emitOutput('\r\nlive', 2);
  assert.equal(chunks.map((bytes) => new TextDecoder().decode(bytes)).join(''), '\x1b[32mreplay\x1b[0m\r\nlive');
  const keyBar = fixture.root.querySelector<HTMLElement>('[role="group"][aria-label="Terminal keys"]')!;
  assert.ok(keyBar);
  assert.equal(keyBar.getAttribute('aria-disabled'), 'true');
  assert.ok(keyBar.querySelectorAll('button').length >= 10);
  assert.equal(keyBar.querySelectorAll('button:not(.st-button)').length, 0);
  assert.equal(button(fixture.root, 'Esc').disabled, true);
  button(fixture.root, 'Take control').click();
  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  assert.equal(keyBar.getAttribute('aria-disabled'), 'false');
  assert.equal(button(fixture.root, 'Tab').disabled, false);
  assert.equal(button(fixture.root, 'Enter').disabled, false);
  assert.equal(fixture.root.querySelector<HTMLInputElement>('input[aria-label="Send line to terminal"]')!.disabled, false);
  callbacks.paste('echo hello\n');
  assert.equal(socket.sent.some((record) => record.t === 'term.in'), false);
  const pastePanel = fixture.root.querySelector<HTMLElement>('[role="group"][aria-label="Send clipboard text to the terminal"]')!;
  assert.deepEqual([...pastePanel.querySelectorAll('button')].map(button => button.textContent), ['Confirm', 'Cancel']);
  button(pastePanel, 'Cancel').click();
  callbacks.paste('echo hello\n');
  button(pastePanel, 'Confirm').click();
  const input = () => socket.sent.filter((record) => record.t === 'term.in');
  assert.equal(atob(input()[0].dataB64), 'echo hello\n');
  socket.emit({ t: 'term.in.ack', ch: 2, inSeq: 1, result: 'uncertain' });
  assert.match(fixture.root.textContent!, /may have been delivered/);
  callbacks.key('x');
  assert.equal(input().length, 1);
  socket.emit({ ...address, t: 'term.ctl.state', state: 'taken-back', epoch: 1 });
  assert.match(fixture.root.textContent!, /Control taken back/);
  assert.match(fixture.root.textContent!, /may have been delivered/);
  assert.doesNotMatch(fixture.root.textContent!, /resend/i);
  callbacks.key('x');
  assert.equal(input().length, 1);
  const resume = button(fixture.root, 'Resume');
  assert.equal(resume.previousElementSibling?.matches('p:not([hidden])'), true);
  assert.match(resume.previousElementSibling?.textContent ?? '', /Check on your workstation/);
  resume.click();
  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 2 });
  callbacks.paste('\x1b[201~echo unsafe');
  assert.equal(input().length, 1);
  assert.match(fixture.root.textContent!, /Paste blocked/);
  button(fixture.root, 'Stop').click();
  assert.deepEqual(stops, []);
  const stopPanel = fixture.root.querySelector<HTMLElement>('[role="group"][aria-label="Stop session"]')!;
  button(stopPanel, 'Confirm').click();
  assert.deepEqual(stops, [{ ...address, nodeId: 'desk' }]);
  button(fixture.root, 'Tab').click();
  button(fixture.root, 'Enter').click();
  assert.deepEqual(input().slice(-2).map((record) => atob(record.dataB64)), ['\t', '\r']);
  button(fixture.root, 'Release control').click();
  assert.deepEqual(socket.sent.filter((record) => record.t === 'term.ctl').at(-1), {
    ...address, t: 'term.ctl', action: 'release', epoch: 2,
  });
  assert.equal(fixture.window.localStorage.length + fixture.window.sessionStorage.length, 0);
  assert.doesNotMatch(fixture.root.innerHTML, /fixture-instance|session-1/);
});

test('should render ANSI with xterm, discard OSC 52 and emit only explicit live replies', async (t) => {
  const terminal = new Terminal({ disableStdin: true });
  t.after(() => terminal.dispose());
  const replies: string[] = [];
  const automatic: string[] = [];
  let clipboardCommands = 0;
  terminal.parser.registerOscHandler(52, () => { clipboardCommands++; return true; });
  terminal.onData((data) => automatic.push(data));
  let live = false;
  installOutputPolicy(terminal, (data) => { if (live) replies.push(data); });
  async function write(text: string) {
    await new Promise<void>((resolve) => terminal.write(new TextEncoder().encode(text), resolve));
  }
  await write(ansiOutput + '\x1b[5n');
  assert.equal(terminal.buffer.active.getLine(0)?.translateToString(true), 'BUILD');
  assert.match(terminal.buffer.active.getLine(1)?.translateToString(true) ?? '', /ready/);
  assert.ok(terminal.buffer.active.getLine(0)?.getCell(0)?.isBold());
  live = true;
  await write(hostileOutput.slice(0, 4));
  await write(hostileOutput.slice(4) + 'visible');
  assert.deepEqual(automatic, []);
  assert.deepEqual(replies, []);
  assert.equal(clipboardCommands, 0);
  assert.match(terminal.buffer.active.getLine(2)?.translateToString(true) ?? '', /^visible$/);
  await write('\x1b[5n');
  assert.deepEqual(replies, ['\x1b[0n']);
});

test('should emit each keystroke and IME commit once and intercept native paste', async (t) => {
  // xterm detects Node at import time. Exercise its Windows AltGr path in the DOM fixture.
  const open = Terminal.prototype.open;
  t.mock.method(Terminal.prototype, 'open', function (this: Terminal, host: HTMLElement) {
    open.call(this, host);
    const { _core } = this as unknown as { _core: { browser: { isWindows: boolean } } };
    _core.browser = { ..._core.browser, isWindows: true };
  });
  const keys: string[] = [];
  const pastes: string[] = [];
  const { window, surface } = library(t, { key: (key) => keys.push(key), paste: (data) => pastes.push(data) });
  surface.setInputEnabled(true);
  const keyboard = window.document.querySelector('textarea')!;

  // Happy DOM does not perform native text insertion after a keyboard event.
  function dispatch(event: InstanceType<typeof window.Event>) {
    Object.defineProperty(event, 'isTrusted', { value: true });
    return keyboard.dispatchEvent(event);
  }
  function input(data: string, isComposing = false) {
    keyboard.value = data;
    dispatch(new window.InputEvent('input', { bubbles: true, data, inputType: 'insertText', isComposing }));
  }
  function type(key: string, modifiers: { shiftKey?: boolean; altKey?: boolean; ctrlKey?: boolean }) {
    const code = key.charCodeAt(0);
    const options = { bubbles: true, cancelable: true, key, keyCode: code, which: code, ...modifiers };
    if (dispatch(new window.KeyboardEvent('keydown', options)) &&
        dispatch(new window.KeyboardEvent('keypress', options))) input(key);
    dispatch(new window.KeyboardEvent('keyup', options));
  }

  const capitals = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
  for (const key of capitals) type(key, { shiftKey: true });
  type('€', { altKey: true, ctrlKey: true });
  assert.deepEqual(keys, [...capitals, '€']);

  input('à');
  dispatch(new window.CompositionEvent('compositionstart', { bubbles: true }));
  input('漢', true);
  // Happy DOM aliases CompositionEvent to Event and omits the composition data.
  const commit = new window.CompositionEvent('compositionend', { bubbles: true });
  Object.defineProperty(commit, 'data', { value: '漢' });
  dispatch(commit);
  assert.deepEqual(keys, [...capitals, '€', 'à', '漢']);

  const clipboardData = new window.DataTransfer();
  clipboardData.setData('text/plain', 'echo unsafe');
  let reachedTextarea = false;
  keyboard.addEventListener('paste', () => { reachedTextarea = true; });
  assert.equal(dispatch(new window.ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData })), false);
  assert.equal(reachedTextarea, false);
  assert.deepEqual(pastes, ['echo unsafe']);
  assert.deepEqual(keys, [...capitals, '€', 'à', '漢']);
});

/** A session that the test opens as often as it wants, on the terminal that the page is given. */
function openings(t: TestContext, terminal: MountTerminal) {
  const f = browserFixture();
  // Unmount against the same document Svelte used to register its delegated listeners.
  let app: ReturnType<typeof mountWithTerminal> | undefined;
  t.after(async () => { app?.dispose(); await f.window.happyDOM.close(); });
  around(t, f.window);
  app = mountWithTerminal(f.root, { ...f, terminal, autoReconnect: true });
  f.sockets[0].ready();
  f.sockets[0].emit(snapshotPart(1, 'desk', 'a', [work]));
  f.sockets[0].emit(snapshotEnd(2, 'desk', 'a'));
  openConversation(f.root, work.name!).click();
  return {
    root: f.root,
    emit: (...[frame]: Parameters<typeof f.sockets[0]['emit']>) => f.sockets.at(-1)!.emit(frame),
    cut() {
      f.sockets.at(-1)!.handlers.close();
      button(f.root, 'Reconnect').click();
      f.sockets.at(-1)!.ready();
      f.sockets.at(-1)!.serves();
    },
  };
}

test('should draw each opening with the size of the workstation: the first one, the next one and after a gap', async (t) => {
  const mount = Terminal.prototype.open;
  let terminal!: Terminal;
  t.mock.method(Terminal.prototype, 'open', function (this: Terminal, host: HTMLElement) { terminal = this; mount.call(this, host); });
  const { emit, cut } = openings(t, createXterm);
  /** The program writes in the last corner of its screen. On any other size the word would land elsewhere. */
  async function write(at: number, word: string, { cols, rows }: { cols: number; rows: number }) {
    const text = `\x1b[${rows};${cols - word.length + 1}H${word}`;
    emit({ ...address, t: 'term.out', firstSeq: at, lastSeq: at, seg: 0, segLast: true, dataB64: btoa(text) });
    const corner = () => terminal.buffer.active.getLine(terminal.buffer.active.baseY + rows - 1)?.translateToString() ?? '';
    for (let wait = 0; wait < 200 && !corner().trimEnd().endsWith(word); wait++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual([terminal.cols, terminal.rows, corner()], [cols, rows, word.padStart(cols)]);
  }
  emit(opened);
  await write(1, 'first', opened.size);
  cut();
  emit({ ...opened, size: { cols: 100, rows: 30 } });
  await write(2, 'next', { cols: 100, rows: 30 });
  emit({ t: 'term.gap', ch: 2, fromSeq: 3, toSeq: 8 });
  emit({ ...opened, gap: true, latestSeq: 9, size: { cols: 120, rows: 40 } });
  await write(9, 'whole', { cols: 120, rows: 40 });
  assert.equal(terminal.buffer.active.length, 40, 'after a gap, nothing is left of what came before');
});

test('should say that a size of the workstation is of no use here, until it gives a good one', (t) => {
  const sizes: number[][] = [];
  const { root, emit, cut } = openings(t, (host, callbacks) => Object.assign(browserFixture().terminal(host, callbacks), {
    hostSize(cols: number, rows: number) { sizes.push([cols, rows]); },
  }));
  const said = () => [...root.querySelectorAll('p')].some((line) => !line.hidden && /cannot use the size/.test(line.textContent!));
  // A terminal that nobody sized, one larger than any screen, and what no workstation should send.
  for (const size of [{ cols: 65_535, rows: 65_535 }, { cols: 100, rows: 501 }, { cols: 80.5, rows: 24 }, { cols: 80 }, undefined]) {
    emit({ ...opened, size } as typeof opened);
    assert.equal(said(), true, JSON.stringify(size));
    cut();
    emit(opened);
    assert.equal(said(), false);
    cut();
  }
  assert.deepEqual(sizes, Array(5).fill([80, 24]));
});

test('should keep the former size for what came before the size of the workstation, and refuse a size out of reach', async (t) => {
  const { surface } = library(t);
  const sizes: number[][] = [];
  const write = () => new Promise<void>((resolve) => {
    surface.write(new TextEncoder().encode('.'), undefined, () => { sizes.push([surface.cols, surface.rows]); resolve(); });
  });
  const before = write();
  surface.hostSize!(100, 40);
  await Promise.all([before, write()]);
  for (const [cols, rows] of [[0, 40], [1_001, 40], [100, 0], [100, 501], [NaN, 40], [100, 40.5], [65_535, 65_535]]) surface.hostSize!(cols, rows);
  await write();
  assert.deepEqual(sizes, [[40, 18], [100, 40], [100, 40]]);
});

test('should leave alone a terminal that closes while something is on its way in', async (t) => {
  const { surface } = library(t);
  const resize = t.mock.method(Terminal.prototype, 'resize');
  let written = 0;
  surface.hostSize!(100, 40);
  surface.write(new TextEncoder().encode('late'), undefined, () => { written++; });
  surface.dispose();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual([resize.mock.callCount(), written], [0, 0]);
});

test('should wait for input reconciliation after a remap and never send pending input again', async (t) => {
  const fixture = browserFixture();
  const app = mountWithTerminal(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  const [socket] = fixture.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'a', [work]));
  socket.emit(snapshotEnd(2, 'desk', 'a'));
  openConversation(fixture.root, work.name!).click();
  socket.emit(opened);
  button(fixture.root, 'Take control').click();
  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  const [{ callbacks }] = fixture.surfaces;
  callbacks.key('a');
  socket.emit({ ...opened, controllerEpoch: 1, holderKind: 'remote' });
  assert.match(fixture.root.textContent!, /Checking input delivery/);
  callbacks.key('b');
  socket.emit({ ...address, t: 'term.in.synced', epoch: 1, syncedThroughInSeq: 0, evicted: false });
  assert.match(fixture.root.textContent!, /may have been delivered/);
  callbacks.key('c');
  assert.deepEqual(socket.sent.filter((record) => record.t === 'term.in').map((record) => atob(record.dataB64)), ['a']);
});

test('should guard disabled key-bar chips and focus terminal only when pane is visible after successful send', async (t) => {
  const unit = browserFixture();
  t.after(async () => { await unit.window.happyDOM.close(); });
  let unitKeys = 0;
  let unitFocus = 0;
  const bar = mountPromptBar(unit.root, {
    withControl() {}, submit() {},
    sendKey: () => { unitKeys++; return true; },
    focusTerminal: () => { unitFocus++; },
  });
  const unitChip = button(unit.root, '1');
  unitChip.dispatchEvent(new unit.window.MouseEvent('click', { bubbles: true }));
  assert.equal(unitKeys, 0);
  assert.equal(unitFocus, 0);
  bar.dispose();

  const mobile = browserFixture();
  const mobileApp = mountWithTerminal(mobile.root, mobile);
  t.after(async () => { mobileApp.dispose(); await mobile.window.happyDOM.close(); });
  mobile.sockets[0].ready();
  mobile.sockets[0].emit(snapshotPart(1, 'desk', 'm', [work]));
  mobile.sockets[0].emit(snapshotEnd(2, 'desk', 'm'));
  openConversation(mobile.root, work.name!).click();
  mobile.sockets[0].emit(opened);

  // Synthetic click on a disabled chip must be ignored by the handler.
  const digitOne = button(mobile.root, '1');
  assert.equal(digitOne.disabled, true);
  digitOne.dispatchEvent(new mobile.window.MouseEvent('click', { bubbles: true }));
  assert.equal(mobile.sockets[0].sent.some((record) => record.t === 'term.in'), false);
  assert.equal(mobile.surfaces[0].focusCount, 0);

  // On 390px mobile, chip taps send keys without stealing focus to xterm.
  button(mobile.root, 'Take control').click();
  mobile.sockets[0].emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  const mobileFocusAfterGrant = mobile.surfaces[0].focusCount;
  button(mobile.root, 'Tab').click();
  button(mobile.root, 'Enter').click();
  assert.deepEqual(
    mobile.sockets[0].sent.filter((record) => record.t === 'term.in').map((record) => atob(record.dataB64)),
    ['\t', '\r'],
  );
  assert.equal(mobile.surfaces[0].focusCount, mobileFocusAfterGrant);

  // On desktop, chip taps focus xterm only when pane is visible AND send succeeds.
  const desktop = browserFixture();
  desktop.window.happyDOM.setInnerWidth(1280);
  desktop.window.happyDOM.setInnerHeight(800);
  const desktopApp = mountWithTerminal(desktop.root, desktop);
  t.after(async () => { desktopApp.dispose(); await desktop.window.happyDOM.close(); });
  desktop.sockets[0].ready();
  desktop.sockets[0].emit(snapshotPart(1, 'desk', 'd', [work]));
  desktop.sockets[0].emit(snapshotEnd(2, 'desk', 'd'));
  openConversation(desktop.root, work.name!).click();
  desktop.sockets[0].emit(opened);
  button(desktop.root, 'Take control').click();
  desktop.sockets[0].emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  const focusAfterGrant = desktop.surfaces[0].focusCount;

  button(desktop.root, 'Tab').click();
  assert.equal(desktop.surfaces[0].focusCount, focusAfterGrant + 1);

  // Hidden xterm pane -> no focus steal.
  const screen = desktop.root.querySelector<HTMLElement>('#terminal-output')!;
  screen.hidden = true;
  button(desktop.root, 'Enter').click();
  assert.equal(desktop.surfaces[0].focusCount, focusAfterGrant + 1);
  screen.hidden = false;

  // Failed send (input buffer full) -> no focus steal.
  for (let i = 0; i < inputRecords; i++) desktop.surfaces[0].callbacks.key('x');
  const focusBeforeFull = desktop.surfaces[0].focusCount;
  button(desktop.root, 'Esc').click();
  assert.equal(desktop.surfaces[0].focusCount, focusBeforeFull);
  assert.match(desktop.root.textContent!, /Input buffer full/);
});

test('should render a broker-confirmed opt-out separately from a workstation disconnect', async (t) => {
  const fixture = browserFixture();
  const app = mountWithTerminal(fixture.root, { ...fixture });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  const [socket] = fixture.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'o', [work]));
  socket.emit(snapshotEnd(2, 'desk', 'o'));
  openConversation(fixture.root, work.name!).click();
  socket.emit(opened);
  button(fixture.root, 'Take control').click();
  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 });

  // Broker-known opt-out: the broker relays the trunk `term.closed` as a `term.exit`
  // carrying the confirmed cause; distinct copy, never worded as a failed local revocation.
  socket.emit({ t: 'term.exit', ch: 2, sid: work.sid, reason: 'opt-out' });
  assert.match(fixture.root.textContent!, /no longer shared/);
  assert.match(fixture.root.textContent!, /the site confirms that the workstation withdrew it/);
  assert.doesNotMatch(fixture.root.textContent!, /local revocation|revocation failed/i);

  // The end that the workstation records is the one of the session itself.
  const other = browserFixture();
  const otherApp = mountWithTerminal(other.root, { ...other });
  t.after(async () => { otherApp.dispose(); await other.window.happyDOM.close(); });
  other.sockets[0].ready();
  other.sockets[0].emit(snapshotPart(1, 'desk', 'p', [work]));
  other.sockets[0].emit(snapshotEnd(2, 'desk', 'p'));
  openConversation(other.root, work.name!).click();
  other.sockets[0].emit(opened);
  other.sockets[0].emit({ t: 'term.exit', ch: 2, sid: work.sid, incarnation: work.incarnation } as never);
  assert.match(other.root.textContent!, /Session ended/);
  assert.doesNotMatch(other.root.textContent!, /no longer shared/);
});

test('chat and terminal share one view, grant and revocation boundary', async (t) => {
  const f = browserFixture();
  const sent: string[] = [];
  const controller = openTerminal(f.root, {
    ...address, nodeId: 'desk', title: () => 'Work', close() {}, terminal: f.terminal,
    send(frame) { sent.push(frame.t); return true; },
  });
  t.after(async () => { controller.dispose(); await f.window.happyDOM.close(); });
  const changes: boolean[] = [];
  controller.subscribe(state => changes.push(state.writable));
  controller.start();
  controller.acquire();
  const chatViewRef = 'a'.repeat(32);
  controller.receive({ ...opened, v: 1, s: 1, chatViewRef });
  assert.equal(controller.snapshot().view, chatViewRef);
  assert.ok(!f.root.innerHTML.includes(chatViewRef));
  controller.acquire();
  controller.acquire();
  assert.deepEqual(sent, ['term.open', 'credit', 'term.ctl']);
  controller.receive({ ...address, v: 1, s: 2, t: 'term.ctl.state', state: 'granted', epoch: 5 });
  assert.equal(controller.snapshot().epoch, 5);
  assert.equal(changes.at(-1), true);
  controller.grantRevoked();
  assert.equal(changes.at(-1), false);
  controller.suspend();
  assert.equal(controller.snapshot().view, undefined);
  controller.release();
  assert.equal(sent.length, 3);
});

test('gap recovery credits fragments but paints only a complete host screen without replies', async t => {
  const f = browserFixture();
  const app = mountWithTerminal(f.root, { ...f, autoReconnect: true });
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const [socket] = f.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'a', [work]));
  socket.emit(snapshotEnd(2, 'desk', 'a'));
  openConversation(f.root, work.name!).click();
  const [surface] = f.surfaces;
  const gap = { ch: 2, t: 'term.gap', fromSeq: 41, toSeq: 94 } as const;
  const first = { ...address, t: 'term.out', firstSeq: 95, lastSeq: 95, seg: 0,
    segLast: false, dataB64: btoa('x'.repeat(16384)) } as const;
  socket.emit(gap);
  socket.emit({ ...opened, gap: true, latestSeq: 95 });
  socket.emit(first);
  assert.equal(surface.chunks.length, 0);
  assert.ok(button(f.root, 'Take control').disabled);
  assert.equal(socket.sent.at(-1)?.t, 'credit');
  socket.emit({ ...first, seg: 1, segLast: true, dataB64: btoa('\x1b[5n') });
  assert.deepEqual(surface.chunks.map(chunk => chunk.byteLength), [16388]);
  assert.equal(button(f.root, 'Take control').disabled, false);
  assert.ok(!socket.sent.some(r => r.t === 'term.in' || r.t === 'term.resize'));
  socket.emit({ ...gap, fromSeq: 96, toSeq: 101 });
  socket.emit({ ...opened, gap: true, latestSeq: 102 });
  socket.emit({ ...first, firstSeq: 102, lastSeq: 102 });
  socket.handlers.close();
  button(f.root, 'Reconnect').click();
  f.sockets[1].ready();
  f.sockets[1].serves();
  assert.deepEqual(f.sockets[1].sent.at(-2), {
    t: 'term.open', ch: 2, nodeId: 'desk', sid: work.sid, mode: 'observe',
    afterSeq: null, receivedSegBytes: 0, cols: 42, rows: 18,
  });
  assert.equal(surface.chunks.length, 0);
});

test('should name every way the broker ends control, and give the control back to take', async (t) => {
  // `lease-expired` and `clock-jump` are wire-only: no type of the page lists them.
  for (const state of ['released', 'taken-back', 'lost-link', 'idle-released', leaseExpiredLoss, clockJumpLoss] as const) {
    const f = browserFixture();
    const app = mountWithTerminal(f.root, f);
    t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
    const [socket] = f.sockets;
    socket.ready();
    socket.emit(snapshotPart(1, 'desk', 'o', [work]));
    socket.emit(snapshotEnd(2, 'desk', 'o'));
    openConversation(f.root, work.name!).click();
    socket.emit(opened);
    button(f.root, 'Take control').click();
    socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 });
    socket.emit({ ...address, t: 'term.ctl.state', state, epoch: 1 });
    // A cut has its own sentence, while it lasts.
    assert.ok(f.root.textContent!.includes(messages[state === 'lost-link' ? 'control.released' : `control.${state}`].en), state);
    assert.equal(button(f.root, 'Resume').disabled, false, state);
  }
});

test('should show raw key chips only and send single digits without Enter across all five CLI menus', async (t) => {
  // Permission menu vectors copied from h2a cli-question.test.ts: option 2 always remembers/allows, never denies.
  const cliMenus = [
    ['claude', '2. Yes, and don\'t ask again for npm run commands in /work/demo', '3. No, and tell Claude what to do differently (esc)'],
    ['codex', '2. Yes, and don\'t ask again for this command (a)', '3. No, and tell Codex what to do differently (esc)'],
    ['gemini', '2. Allow for this session', '3. No, suggest changes (esc)'],
    ['agy', '2. Allow always', '3. Deny'],
    ['muse', '2. Yes, always for this session', '3. No, tell Muse what to change (esc)'],
  ] as const;
  for (const [cli, option2, option3] of cliMenus) {
    assert.match(option2, /Yes,.*(don't ask again|always)|Allow (for this session|always)/u, cli);
    assert.match(option3, /No,|Deny/u, cli);
  }
  const fixture = browserFixture();
  t.after(async () => { await fixture.window.happyDOM.close(); });
  const sent: string[] = [];
  const bar = mountPromptBar(fixture.root, {
    withControl() {}, submit() {},
    sendKey: (data) => { sent.push(data); return true; },
    focusTerminal: () => {},
  });
  bar.show('send', true);
  for (const lang of ['fr', 'en']) {
    fixture.window.document.documentElement.lang = lang;
    localizeTexts(fixture.root);
    const labels = [...fixture.root.querySelectorAll('.st-filterBar button')].map((el) => el.textContent);
    for (const label of labels) assert.doesNotMatch(label ?? '', /Approve|Deny|Accepter|Refuser/iu);
    assert.deepEqual(labels.slice(0, 3), ['1', '2', '3']);
  }
  for (const key of ['1', '2', '3', 'Enter', 'Esc']) button(fixture.root, key).click();
  assert.deepEqual(sent, ['1', '2', '3', '\r', '\x1b']);
  bar.dispose();
});

test('an open grants its window at once, survives a cut and offers a retry when nothing answers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = browserFixture();
  const reconnects: (() => void)[] = [];
  const app = mountWithTerminal(f.root, { ...f, autoReconnect: true, schedule(_delay, run) { reconnects.push(run); return () => {}; } });
  t.after(async () => { app.dispose(); await f.window.happyDOM.close(); });
  const channel = (index: number, ch = 2) => f.sockets[index].sent.filter((record) => record.ch === ch).map((record) => record.t);
  const list = (index: number) => {
    f.sockets[index].ready();
    f.sockets[index].serves();
    f.sockets[index].emit(snapshotPart(1, 'desk', 'a', [work]));
    f.sockets[index].emit(snapshotEnd(2, 'desk', 'a'));
  };
  const text = () => f.root.querySelector('#terminal-panel [role="status"]')!.textContent;
  list(0);
  openConversation(f.root, work.name!).click();
  assert.deepEqual(channel(0), ['term.open', 'credit']);
  f.sockets[0].handlers.close();
  assert.equal(text(), messages['terminal.resuming'].en);
  reconnects.at(-1)!();
  list(1);
  assert.deepEqual(channel(1), ['term.open', 'credit']);
  assert.equal(text(), 'Opening terminal…');
  assert.equal(button(f.root, 'Try again').hidden, true);

  t.mock.timers.tick(OPEN_TIMEOUT_MS);
  assert.equal(text(), 'The workstation did not open this session.');
  assert.equal(button(f.root, 'Try again').hidden, false);
  button(f.root, 'Try again').click();
  assert.deepEqual(channel(1).slice(2), ['term.close']);
  assert.deepEqual(channel(1, 3), ['term.open', 'credit'], 'another try takes another channel');
  assert.equal(text(), 'Opening terminal…');
  // Late answers to the abandoned open neither open nor end the new one.
  f.sockets[1].emit(opened);
  f.sockets[1].emit({ t: 'err', ch: 2, code: 'not-available', retryable: true });
  assert.equal(button(f.root, 'Take control').disabled, true);
  t.mock.timers.tick(OPEN_TIMEOUT_MS);
  assert.equal(text(), 'The workstation did not open this session.');
  button(f.root, 'Try again').click();
  f.sockets[1].emit({ ...opened, ch: 4 });
  assert.equal(button(f.root, 'Take control').disabled, false);
  t.mock.timers.tick(OPEN_TIMEOUT_MS);
  assert.equal(button(f.root, 'Try again').hidden, true);
  assert.notEqual(text(), 'The workstation did not open this session.');
  assert.deepEqual(channel(1, 4), ['term.open', 'credit'], 'one window for each open');
});

test('a write finished after a cut credits nothing on the next connection', async t => {
  const f = browserFixture();
  const written: (() => void)[] = [];
  const sent: BrowserRecord[] = [];
  const view = openTerminal(f.root, {
    ...address, nodeId: 'desk', title: () => 'Work', close() {},
    terminal: (host, callbacks) => Object.assign(f.terminal(host, callbacks), {
      write(_bytes: Uint8Array, _reply: unknown, done: () => void) { written.push(done); },
    }),
    send(record) { sent.push(record); return true; },
  });
  t.after(async () => { view.dispose(); await f.window.happyDOM.close(); });
  view.start();
  view.receive({ ...opened, v: 1, s: 1 });
  view.receive({ ...address, v: 1, s: 2, t: 'term.out', firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: btoa('x') });
  view.suspend();
  view.resume();
  view.served();
  const before = sent.length;
  written[0]();
  assert.equal(sent.length, before);
});

test('the wait for an answer ends with its open: closed, cut, stopped or in quarantine', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const end of ['dispose', 'suspend', 'killed', 'node-quarantined'] as const) {
    const f = browserFixture();
    const view = openTerminal(f.root, {
      ...address, nodeId: 'desk', title: () => 'Work', close() {}, nextChannel: () => 3, terminal: f.terminal, send: () => true,
    });
    const retry = button(f.root, 'Try again');
    view.start();
    if (end === 'killed' || end === 'node-quarantined') view.restrict(end); else view[end]();
    const text = f.root.querySelector('[role="status"]')?.textContent;
    t.mock.timers.tick(OPEN_TIMEOUT_MS);
    assert.equal(f.root.querySelector('[role="status"]')?.textContent, text, end);
    assert.equal(retry.hidden, end !== 'node-quarantined', 'a quarantine leaves a way out');
    if (end !== 'dispose') view.dispose();
    await f.window.happyDOM.close();
  }
});

test('another try after a resume without an answer gives up control and keeps the place in the output', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = browserFixture();
  const sent: BrowserRecord[] = [];
  const view = openTerminal(f.root, {
    ...address, nodeId: 'desk', title: () => 'Work', close() {}, nextChannel: () => 3, terminal: f.terminal,
    send(record) { sent.push(record); return true; },
  });
  t.after(async () => { view.dispose(); await f.window.happyDOM.close(); });
  view.start();
  view.receive({ ...opened, v: 1, s: 1 });
  view.receive({ ...address, v: 1, s: 2, t: 'term.out', firstSeq: 1, lastSeq: 5, seg: 0, segLast: true, dataB64: btoa('x') });
  view.acquire();
  view.receive({ ...address, v: 1, s: 3, t: 'term.ctl.state', state: 'granted', epoch: 7 });
  view.suspend();
  view.resume();
  view.served();
  const resumes = () => sent.filter((record) => record.t === 'resume').map(({ ch, epoch, afterSeq }) => [ch, epoch, afterSeq]);
  assert.deepEqual(resumes(), [[2, 7, 5]]);
  t.mock.timers.tick(OPEN_TIMEOUT_MS);
  button(f.root, 'Try again').click();
  assert.deepEqual(resumes(), [[2, 7, 5], [3, null, 5]]);
  view.receive({ ...opened, ch: 3, v: 1, s: 4 });
  assert.deepEqual([view.snapshot().writable, view.snapshot().canAcquire], [false, true]);
});

test('a control withdrawn while the terminal opens again is said once it is open, when it can be taken again', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const f = browserFixture();
  const view = openTerminal(f.root, {
    ...address, nodeId: 'desk', title: () => 'Work', close() {}, nextChannel: () => 3, terminal: f.terminal, send: () => true,
  });
  t.after(async () => { view.dispose(); await f.window.happyDOM.close(); });
  const shown = () => [...f.root.querySelectorAll('p[role="status"]')].map((node) => node.textContent).filter(Boolean);
  view.start();
  view.receive({ ...opened, v: 1, s: 1 });
  view.acquire();
  view.receive({ ...address, v: 1, s: 2, t: 'term.ctl.state', state: 'granted', epoch: 7 });
  view.suspend();
  view.resume();
  view.served();
  view.grantRevoked();
  assert.deepEqual(shown(), [messages['terminal.resuming'].en]);
  t.mock.timers.tick(OPEN_TIMEOUT_MS);
  assert.deepEqual(shown(), [messages['terminal.noAnswer'].en]);
  button(f.root, 'Try again').click();
  assert.deepEqual(shown(), [messages['terminal.resuming'].en]);
  view.receive({ ...opened, ch: 3, v: 1, s: 3 });
  assert.deepEqual([shown(), view.snapshot().canAcquire], [[messages['control.revoked'].en], true]);
});
