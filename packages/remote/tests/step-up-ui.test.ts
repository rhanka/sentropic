import { openConversation } from './fixtures/ui/browser.ts';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ControlState } from '../src/broker/protocol.ts';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import { bootstrapRemoteShell } from '../src/ui/shell/app.ts';
import type { RemoteShellSessionInfo } from '../src/ui/shell/app.ts';
import { createBrowserStepUpClient } from '../src/ui/step-up/client.ts';
import type { MessageTarget, StepUpSchedule } from '../src/ui/step-up/client.ts';
import {
  STEP_UP_BLANK_PATH,
  STEP_UP_CHANNEL_NAME_R3,
  STEP_UP_DONE_MESSAGE,
  STEP_UP_POPUP_NAME,
  STEP_UP_START_MESSAGE,
  STEP_UP_TIMEOUT_MS,
  classifyStepUpRefusal,
  isStepUpPagePath,
} from '../src/ui/step-up/port.ts';
import type { StepUpBroadcastChannel, StepUpPopupWindow } from '../src/ui/step-up/port.ts';
import { startStepUpPopup } from '../src/ui/step-up/popup.ts';
import { announceStepUpDone } from '../src/ui/step-up/done.ts';
import {
  address, assertCspCleanHtml, assertNoDomHtmlSinks, browserFixture, button, opened, snapshotEnd, snapshotPart, work,
} from './fixtures/ui/browser.ts';

interface RecordedFetch {
  url: string;
  method: string;
  credentials?: RequestCredentials;
  redirect?: RequestRedirect;
  body?: unknown;
}

class FakeScheduler {
  #now = 0;
  #nextId = 1;
  #timers = new Map<number, { at: number; callback: () => void }>();

  readonly schedule: StepUpSchedule = (delayMs, callback) => {
    const id = this.#nextId++;
    this.#timers.set(id, { at: this.#now + delayMs, callback });
    return () => { this.#timers.delete(id); };
  };

  get pendingCount(): number {
    return this.#timers.size;
  }

  advance(ms: number): void {
    const target = this.#now + ms;
    while (true) {
      let earliestId: number | undefined;
      let earliestAt = Infinity;
      for (const [id, timer] of this.#timers) {
        if (timer.at <= target && timer.at < earliestAt) {
          earliestAt = timer.at;
          earliestId = id;
        }
      }
      if (earliestId === undefined) break;
      const timer = this.#timers.get(earliestId)!;
      this.#timers.delete(earliestId);
      this.#now = timer.at;
      timer.callback();
    }
    this.#now = target;
  }
}

class FakeChannelBus {
  readonly channels = new Map<string, Set<FakeChannel>>();
  openedCount = 0;
  closedCount = 0;

  create = (name: string): StepUpBroadcastChannel => {
    this.openedCount++;
    const channel = new FakeChannel(this, name);
    let peers = this.channels.get(name);
    if (!peers) {
      peers = new Set();
      this.channels.set(name, peers);
    }
    peers.add(channel);
    return channel;
  };

  dispatch(sender: FakeChannel, name: string, data: unknown): void {
    const peers = this.channels.get(name);
    if (!peers) return;
    for (const peer of [...peers]) {
      if (peer !== sender && !peer.closed) {
        peer.deliver(data);
      }
    }
  }

  remove(channel: FakeChannel, name: string): void {
    this.closedCount++;
    this.channels.get(name)?.delete(channel);
  }

  /** The r3 done page: a bare wake-up on `remote-step-up`, carrying no identity at all. */
  done(): void {
    const sender = this.create(STEP_UP_CHANNEL_NAME_R3);
    sender.postMessage({ type: STEP_UP_DONE_MESSAGE });
    sender.close();
  }
}

class FakeChannel implements StepUpBroadcastChannel {
  closed = false;
  readonly #bus: FakeChannelBus;
  readonly #name: string;
  readonly #listeners = new Set<(event: { readonly data: unknown }) => void>();

  constructor(bus: FakeChannelBus, name: string) {
    this.#bus = bus;
    this.#name = name;
  }

  postMessage(message: unknown): void {
    if (this.closed) return;
    this.#bus.dispatch(this, this.#name, message);
  }

  addEventListener(_type: 'message', listener: (event: { readonly data: unknown }) => void): void {
    this.#listeners.add(listener);
  }

  removeEventListener(_type: 'message', listener: (event: { readonly data: unknown }) => void): void {
    this.#listeners.delete(listener);
  }

  deliver(data: unknown): void {
    for (const listener of [...this.#listeners]) listener({ data });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.#listeners.clear();
    this.#bus.remove(this, this.#name);
  }
}

class FakePopup implements StepUpPopupWindow {
  closed = false;
  closeCalls = 0;
  readonly url: string;
  readonly name: string;
  readonly features: string;
  readonly posted: { message: unknown; targetOrigin: string }[] = [];

  constructor(url: string, name: string, features: string) {
    this.url = url;
    this.name = name;
    this.features = features;
  }

  postMessage(message: unknown, targetOrigin: string): void {
    this.posted.push({ message, targetOrigin });
  }

  close(): void {
    this.closeCalls++;
    this.closed = true;
  }
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// The popup's checked ready beacon: right origin, right source.
function sendReady(
  fixture: ReturnType<typeof browserFixture>,
  popup: { posted: unknown[] } & object,
) {
  fixture.window.dispatchEvent(new fixture.window.MessageEvent('message', {
    data: { t: 'remote-step-up-ready' }, origin: 'https://remote.example',
    source: popup as unknown as Window,
  }));
}

// The opener never POSTs anything: no /auth/step-up, no launcher, nothing. Record every call.
function makeRecordingFetch(): { fetchImpl: typeof fetch; calls: RecordedFetch[] } {
  const calls: RecordedFetch[] = [];
  const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    let body: unknown;
    if (typeof init?.body === 'string') {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    calls.push({ url, method, credentials: init?.credentials, redirect: init?.redirect, body });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function openSessionInTerminal(fixture: ReturnType<typeof browserFixture>) {
  const [socket] = fixture.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'snap-1', [work]));
  socket.emit(snapshotEnd(2, 'desk', 'snap-1'));
  openConversation(fixture.root, work.name!).click();
  socket.emit(opened);
  return socket;
}

function emitControlRefusal(
  socket: ReturnType<typeof browserFixture>['sockets'][number],
  frame: Record<string, unknown>,
) {
  socket.emit({ ...address, t: 'term.ctl.state', ...frame } as unknown as ControlState);
}

// Connection-bound challenge minted by the broker on the first acquire of this browser connection.
const fixtureChallengeId = 'ch_' + 'Z'.repeat(19);
// Single-use 22-character base64url tickets, exactly what the broker puts on the wire.
const ticketA = 'tk_' + 'A'.repeat(19);
const ticketB = 'tk_' + 'B'.repeat(19);

function emitStepUpChallenge(
  socket: ReturnType<typeof browserFixture>['sockets'][number],
  extra: Record<string, unknown> = {},
) {
  emitControlRefusal(socket, {
    state: 'refused-step-up-required',
    acquireChallengeId: fixtureChallengeId,
    startTicket: ticketA,
    ticketExpiresAtMs: 1_900_000_060_000,
    expiresAtMs: 1_900_000_300_000,
    ...extra,
  });
}

function acquireFrames(socket: ReturnType<typeof browserFixture>['sockets'][number]) {
  return socket.sent.filter((record) => record.t === 'term.ctl' && record.action === 'acquire');
}

function acquireCount(socket: ReturnType<typeof browserFixture>['sockets'][number]): number {
  return acquireFrames(socket).length;
}

function stepUpHarness(
  fixture: ReturnType<typeof browserFixture>,
  options: { popupOpens?: boolean } = {},
) {
  const scheduler = new FakeScheduler();
  const bus = new FakeChannelBus();
  const popups: FakePopup[] = [];
  const sentAtPopupOpen: number[] = [];
  const { fetchImpl, calls } = makeRecordingFetch();
  let allowPopup = options.popupOpens !== false;
  const stepUp = createBrowserStepUpClient({
    baseHref: 'https://remote.example/',
    messageTarget: fixture.window as unknown as MessageTarget,
    openPopup(url, name, features) {
      if (!allowPopup) return null;
      sentAtPopupOpen.push(fixture.sockets[0]?.sent.filter((r) => r.t === 'term.ctl').length ?? -1);
      const popup = new FakePopup(url, name, features);
      popups.push(popup);
      return popup;
    },
    createChannel: bus.create,
    schedule: scheduler.schedule,
  });
  return {
    stepUp, scheduler, bus, popups, calls, sentAtPopupOpen,
    allowNextPopup() { allowPopup = true; },
    blockPopups() { allowPopup = false; },
  };
}

test('should open the blank popup synchronously on the take-control click, hand the ticket over once, and retry a plain acquire after the wake-up', async (t) => {
  const fixture = browserFixture();
  const { stepUp, scheduler, bus, popups, calls, sentAtPopupOpen } = stepUpHarness(fixture);
  const app = mountRemote(fixture.root, { ...fixture, stepUp });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSessionInTerminal(fixture);
  button(fixture.root, 'Take control').click();

  // The popup opened synchronously inside the click, before the acquire left the tab.
  assert.equal(popups.length, 1, 'one blank popup, opened by the click itself, before any await');
  assert.equal(sentAtPopupOpen[0], 0, 'the popup opened before the acquire was sent');
  assert.equal(popups[0].url, 'https://remote.example' + STEP_UP_BLANK_PATH, 'blank and parameter-free');
  assert.equal(popups[0].name, STEP_UP_POPUP_NAME);
  assert.ok(isStepUpPagePath(new URL(popups[0].url).pathname));
  assert.deepEqual(acquireFrames(socket), [{ ...address, t: 'term.ctl', action: 'acquire' }]);
  assert.equal(popups[0].posted.length, 0, 'no ticket before the challenge arrives');

  emitStepUpChallenge(socket);

  // No handoff before the popup's checked ready beacon: only then is the ticket held on both sides.
  assert.equal(popups[0].posted.length, 0, 'no handoff before the beacon');
  assert.equal(calls.length, 0, 'the opener never POSTs: no /auth/step-up, no launcher');
  assert.equal(acquireCount(socket), 1, 'no retry before the wake-up');
  assert.doesNotMatch(popups[0].url, /[?&#]/, 'no ticket, challenge or target in any URL');

  // A beacon from another window, another origin, or a start message is ignored.
  fixture.window.dispatchEvent(new fixture.window.MessageEvent('message', {
    data: { t: 'remote-step-up-ready' }, origin: 'https://remote.example', source: {} as unknown as Window,
  }));
  fixture.window.dispatchEvent(new fixture.window.MessageEvent('message', {
    data: { t: 'remote-step-up-ready' }, origin: 'https://evil.example', source: popups[0] as unknown as Window,
  }));
  fixture.window.dispatchEvent(new fixture.window.MessageEvent('message', {
    data: { t: 'remote-step-up-start', startTicket: ticketB }, origin: 'https://remote.example',
    source: popups[0] as unknown as Window,
  }));
  assert.equal(popups[0].posted.length, 0, 'foreign beacons never trigger the handoff');

  // The checked beacon posts the ticket exactly once, to our own origin, with nothing else.
  sendReady(fixture, popups[0]);
  assert.deepEqual(popups[0].posted, [{
    message: { t: STEP_UP_START_MESSAGE, startTicket: ticketA },
    targetOrigin: 'https://remote.example',
  }]);
  sendReady(fixture, popups[0]);
  assert.equal(popups[0].posted.length, 1, 'the ticket is posted exactly once, then the local copy is erased');

  // Unrelated or malformed messages on the wake channel never retry.
  const noise = bus.create(STEP_UP_CHANNEL_NAME_R3);
  noise.postMessage({ type: 'remote-step-up-done', extra: true });
  noise.postMessage({ type: 'unrelated' });
  noise.postMessage('not-an-object');
  noise.close();
  await flushMicrotasks();
  assert.equal(acquireCount(socket), 1);

  bus.done();
  await flushMicrotasks();

  // Every retry names the held challenge so the broker consumes the proof against it.
  assert.deepEqual(acquireFrames(socket), [
    { ...address, t: 'term.ctl', action: 'acquire' },
    { ...address, t: 'term.ctl', action: 'acquire', acquireChallengeId: fixtureChallengeId },
  ]);
  assert.equal(fixture.root.querySelector<HTMLElement>('.remote-step-up')!.hidden, true);

  // A repeated wake-up must not produce a second retry, and the wake never settles:
  // the ceremony stays armed until a broker outcome arrives.
  bus.done();
  await flushMicrotasks();
  assert.equal(acquireCount(socket), 2);
  assert.ok(scheduler.pendingCount > 0, 'the wake-up hint never settles the ceremony');

  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  await flushMicrotasks();
  assert.equal(scheduler.pendingCount, 0, 'timers are released once the broker settles the ceremony');
  assert.match(fixture.root.textContent!, /You have control/);
  assert.equal(button(fixture.root, 'Send').disabled, false);
  assert.equal(fixture.window.localStorage.length + fixture.window.sessionStorage.length, 0);
});

test('should retry on the 2 s timer while the challenge is pending, then stop at the timeout', async (t) => {
  // The 60 s mark is asserted to the millisecond: the challenge expiry and the client must
  // read the same instant, whatever time the machine takes between the two.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const fixture = browserFixture();
  const { stepUp, scheduler, bus, popups } = stepUpHarness(fixture);
  const app = mountRemote(fixture.root, { ...fixture, stepUp });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSessionInTerminal(fixture);
  button(fixture.root, 'Take control').click();
  // A challenge that expires at the 60 s mark: the ceremony bound is the challenge expiry.
  emitStepUpChallenge(socket, { expiresAtMs: Date.now() + STEP_UP_TIMEOUT_MS });
  sendReady(fixture, popups[0]);
  assert.equal(popups[0].posted.length, 1);

  // r4 §2.4: one in-flight retry per pending challenge. The first 2 s tick retries once...
  scheduler.advance(2_000);
  assert.equal(acquireCount(socket), 2, 'one retry on the first 2 s tick');
  assert.equal(
    (acquireFrames(socket).at(-1) as { acquireChallengeId?: unknown }).acquireChallengeId,
    fixtureChallengeId, 'the retry names the held challenge',
  );
  // ...and while it is unanswered, the timer sends nothing more.
  scheduler.advance(28_000);
  assert.equal(acquireCount(socket), 2, 'no overlapping retry while one is unanswered');

  // A pending broker reply re-arms exactly one retry.
  emitControlRefusal(socket, {
    state: 'step-up-pending', acquireChallengeId: fixtureChallengeId, expiresAtMs: 1_900_000_300_000,
  });
  scheduler.advance(2_000);
  assert.equal(acquireCount(socket), 3, 'the broker reply re-arms the timer');
  scheduler.advance(2_000);
  assert.equal(acquireCount(socket), 3, 'the re-armed retry also stays single in flight');

  // Just before 60 s the popup is still open; at 60 s the timeout fires and everything stops.
  scheduler.advance(STEP_UP_TIMEOUT_MS - 34_000 - 1);
  assert.equal(popups[0].closed, false);
  scheduler.advance(1);
  await flushMicrotasks();

  assert.equal(popups[0].closed, true);
  assert.equal(popups[0].closeCalls, 1);
  // MINOR-1: the copy names no duration — the same timeout fires at the 60 s ticket
  // wait and at the challenge expiry, which is usually 300 s.
  assert.match(fixture.root.textContent!, /Passkey confirmation timed out/);
  assert.doesNotMatch(fixture.root.textContent!, /60 secondes/);
  assert.equal(fixture.root.querySelector<HTMLElement>('[data-step-up-error]')!.dataset.stepUpError, 'timeout');
  assert.equal(scheduler.pendingCount, 0);
  assert.equal(bus.closedCount, bus.openedCount);
  const countAtTimeout = acquireCount(socket);
  assert.equal(countAtTimeout, 3, 'the 2 s polling stopped with the ceremony');
  scheduler.advance(10_000);
  await flushMicrotasks();
  assert.equal(acquireCount(socket), countAtTimeout, 'no retry after the timeout');
});

test('should bound the ceremony by the challenge expiry, not by the 60 s ticket wait', async (t) => {
  const fixture = browserFixture();
  const { stepUp, scheduler, bus, popups } = stepUpHarness(fixture);
  const app = mountRemote(fixture.root, { ...fixture, stepUp });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSessionInTerminal(fixture);
  button(fixture.root, 'Take control').click();
  // A challenge living 120 s: the popup must survive past the old 60 s ceremony bound.
  emitStepUpChallenge(socket, { expiresAtMs: Date.now() + 120_000 });
  sendReady(fixture, popups[0]);
  assert.equal(popups[0].posted.length, 1);

  scheduler.advance(STEP_UP_TIMEOUT_MS + 1_000);
  await flushMicrotasks();
  assert.equal(popups[0].closed, false, 'the popup is still open past 60 s while the challenge lives');
  assert.ok(scheduler.pendingCount > 0, 'the ceremony is still armed');

  scheduler.advance(60_000);
  await flushMicrotasks();
  assert.equal(popups[0].closed, true, 'the ceremony stops at the challenge expiry');
  assert.equal(scheduler.pendingCount, 0, 'all timers are released with the ceremony');
  assert.equal(bus.closedCount, bus.openedCount);
});

test('should accept the ready beacon only from our popup and our origin, and never post the ticket twice', async (t) => {
  const fixture = browserFixture();
  const { stepUp, bus, popups } = stepUpHarness(fixture);
  const app = mountRemote(fixture.root, { ...fixture, stepUp });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSessionInTerminal(fixture);
  button(fixture.root, 'Take control').click();
  emitStepUpChallenge(socket);
  assert.equal(popups[0].posted.length, 0, 'waiting for the beacon');

  fixture.window.dispatchEvent(new fixture.window.MessageEvent('message', {
    data: { t: 'remote-step-up-ready' }, origin: 'https://remote.example', source: {} as unknown as Window,
  }));
  fixture.window.dispatchEvent(new fixture.window.MessageEvent('message', {
    data: { t: 'remote-step-up-ready' }, origin: 'https://evil.example', source: popups[0] as unknown as Window,
  }));
  fixture.window.dispatchEvent(new fixture.window.MessageEvent('message', {
    data: { t: 'remote-step-up-start', startTicket: ticketB }, origin: 'https://remote.example',
    source: popups[0] as unknown as Window,
  }));
  assert.equal(popups[0].posted.length, 0, 'no foreign message ever triggers the handoff');

  sendReady(fixture, popups[0]);
  assert.equal(popups[0].posted.length, 1, 'the checked beacon triggers the handoff');
  sendReady(fixture, popups[0]);
  assert.equal(popups[0].posted.length, 1, 'never posted twice');

  bus.done();
  await flushMicrotasks();
  assert.equal(acquireCount(socket), 2);
});

test('should treat every broadcast as an untrusted wake-up: one retry, never a settle', async (t) => {
  const fixture = browserFixture();
  const { stepUp, scheduler, bus, popups } = stepUpHarness(fixture);
  const app = mountRemote(fixture.root, { ...fixture, stepUp });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSessionInTerminal(fixture);
  button(fixture.root, 'Take control').click();
  emitStepUpChallenge(socket);
  sendReady(fixture, popups[0]);
  const before = acquireCount(socket);

  // A failure-shaped broadcast is foreign noise, not a verdict: it is ignored entirely —
  // no retry, no settle, no recorded failure. Only the bare done shape wakes the retry.
  const failure = bus.create(STEP_UP_CHANNEL_NAME_R3);
  failure.postMessage({ type: 'step-up-complete', ok: false, error: 'step-up-failed' });
  failure.close();
  await flushMicrotasks();
  assert.equal(acquireCount(socket), before, 'a failure-shaped broadcast is ignored');
  assert.equal(popups[0].closed, false, 'the broadcast never settles the ceremony');
  assert.ok(scheduler.pendingCount > 0, 'retry and timeout timers keep running');
  assert.equal(
    fixture.root.querySelector<HTMLElement>('[data-step-up-error]')?.dataset.stepUpError,
    'step-up-required',
    'an untrusted broadcast never records a failure',
  );

  // A repeated failure-shaped broadcast is ignored the same way.
  const repeat = bus.create(STEP_UP_CHANNEL_NAME_R3);
  repeat.postMessage({ type: 'step-up-complete', ok: false, error: 'step-up-failed' });
  repeat.close();
  await flushMicrotasks();
  assert.equal(acquireCount(socket), before, 'repeated noise still settles nothing');
  assert.equal(popups[0].closed, false);

  // The done wake-up triggers exactly one retry and never settles: the ceremony settles on
  // broker outcomes alone.
  bus.done();
  await flushMicrotasks();
  assert.equal(acquireCount(socket), before + 1, 'the done hint triggers one retry');
  assert.deepEqual(acquireFrames(socket).at(-1), {
    ...address, t: 'term.ctl', action: 'acquire', acquireChallengeId: fixtureChallengeId,
  });
  assert.equal(popups[0].closed, false, 'the done hint never settles either');
  assert.ok(scheduler.pendingCount > 0, 'the ceremony is still armed');

  // A post on the removed legacy channel reaches nothing at all.
  const legacy = bus.create('sentropic-remote-step-up');
  legacy.postMessage({ type: 'step-up-complete', ok: true });
  legacy.close();
  await flushMicrotasks();
  assert.equal(acquireCount(socket), before + 1, 'no legacy channel is listened to');

  // Only a broker outcome settles: granted lands control.
  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  assert.match(fixture.root.textContent!, /You have control/);
});

test('should prompt in French on step-up-expired and start a fresh ceremony on the next take-control click', async (t) => {
  const fixture = browserFixture();
  const { stepUp, bus, popups } = stepUpHarness(fixture);
  const app = mountRemote(fixture.root, { ...fixture, stepUp });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSessionInTerminal(fixture);
  button(fixture.root, 'Take control').click();
  assert.equal(popups.length, 1);

  emitStepUpChallenge(socket, { reason: 'step-up-expired' });
  assert.match(fixture.root.textContent!, new RegExp(messages['stepUp.step-up-required'].en));
  assert.match(fixture.root.textContent!, /expired/i);

  // A refusal answers an acquire: a second one only lands once this flow asked for a retry.
  bus.done();
  await flushMicrotasks();
  assert.equal(acquireCount(socket), 2);
  emitControlRefusal(socket, { state: 'step-up-expired' });
  await flushMicrotasks();
  assert.equal(acquireCount(socket), 2, 'a refusal never loops on its own');
  assert.equal(popups.length, 1);

  // Without a live ticket the fallback gesture is inert until a fresh acquire mints one.
  const panel = fixture.root.querySelector<HTMLElement>('.remote-step-up')!;
  assert.equal(button(fixture.root, messages['stepUp.continue'].en).disabled, true);

  // The operator asks again explicitly: the click opens a fresh popup and gets the fresh ticket.
  button(fixture.root, 'Take control').click();
  assert.equal(popups.length, 2, 'a fresh click opens a fresh popup synchronously');
  emitStepUpChallenge(socket, { startTicket: ticketB });
  sendReady(fixture, popups[1]);
  assert.deepEqual(popups[1].posted, [{
    message: { t: STEP_UP_START_MESSAGE, startTicket: ticketB }, targetOrigin: 'https://remote.example',
  }]);
  assert.equal(button(fixture.root, messages['stepUp.continue'].en).disabled, false);
  assert.ok(panel);
});

test('should display step-up-target-mismatch and step-up-already-consumed as distinct errors without auto-retry', async (t) => {
  const fixture = browserFixture();
  const app = mountRemote(fixture.root, fixture);
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSessionInTerminal(fixture);
  const promptPanel = fixture.root.querySelector<HTMLElement>('.remote-step-up')!;

  button(fixture.root, 'Take control').click();
  emitControlRefusal(socket, { state: 'refused-step-up-required', reason: 'step-up-target-mismatch' });
  const mismatchStatus = fixture.root.querySelector<HTMLElement>('[data-step-up-error]')!;
  assert.equal(mismatchStatus.dataset.stepUpError, 'step-up-target-mismatch');
  const mismatchText = mismatchStatus.textContent!;
  assert.equal(mismatchText, messages['stepUp.step-up-target-mismatch'].en);
  assert.equal(promptPanel.hidden, true);
  assert.equal(acquireCount(socket), 1);

  button(fixture.root, 'Take control').click();
  emitControlRefusal(socket, { state: 'step-up-already-consumed' });
  const consumedStatus = fixture.root.querySelector<HTMLElement>('[data-step-up-error]')!;
  assert.equal(consumedStatus.dataset.stepUpError, 'step-up-already-consumed');
  const consumedText = consumedStatus.textContent!;
  assert.equal(consumedText, messages['stepUp.step-up-already-consumed'].en);
  assert.notEqual(consumedText, mismatchText);
  assert.equal(promptPanel.hidden, true);
  assert.equal(acquireCount(socket), 2);

  // Classifier unit checks for all supported wire encodings.
  assert.equal(classifyStepUpRefusal({ state: 'refused-step-up-required' }), 'step-up-required');
  assert.equal(classifyStepUpRefusal({ state: 'refused-step-up-expired' }), 'step-up-expired');
  assert.equal(classifyStepUpRefusal({ state: 'refused-step-up-target-mismatch' }), 'step-up-target-mismatch');
  assert.equal(classifyStepUpRefusal({ state: 'refused-step-up-already-consumed' }), 'step-up-already-consumed');
  assert.equal(classifyStepUpRefusal({ state: 'refused-step-up-required', code: 'step-up-already-consumed' }), 'step-up-already-consumed');
  assert.equal(classifyStepUpRefusal({ state: 'refused-held' }), null);
});

test('should handle closed popup cleanly and preserve the wake-up during the close grace window', async (t) => {
  const fixture = browserFixture();
  const { stepUp, scheduler, bus, popups } = stepUpHarness(fixture);
  const app = mountRemote(fixture.root, { ...fixture, stepUp });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSessionInTerminal(fixture);
  button(fixture.root, 'Take control').click();
  emitStepUpChallenge(socket);

  // Attempt 1: the user closes the popup before the ceremony completes.
  assert.equal(popups.length, 1);
  popups[0].closed = true;
  scheduler.advance(250);
  assert.doesNotMatch(fixture.root.textContent!, new RegExp(messages['stepUp.popupClosed'].en), 'still inside the grace window');
  scheduler.advance(250);
  await flushMicrotasks();

  assert.match(fixture.root.textContent!, new RegExp(messages['stepUp.popupClosed'].en));
  assert.equal(acquireCount(socket), 1);
  assert.equal(button(fixture.root, messages['stepUp.continue'].en).disabled, false, 'the fallback gesture is re-armed');
  assert.equal(scheduler.pendingCount, 0);

  // Attempt 2: the fallback button opens a fresh popup synchronously; it closes right before
  // the wake-up arrives, inside the grace window.
  button(fixture.root, messages['stepUp.continue'].en).click();
  assert.equal(popups.length, 2);
  sendReady(fixture, popups[1]);
  assert.deepEqual(popups[1].posted, [{
    message: { t: STEP_UP_START_MESSAGE, startTicket: ticketA }, targetOrigin: 'https://remote.example',
  }]);

  popups[1].closed = true;
  scheduler.advance(250);
  bus.done();
  await flushMicrotasks();

  assert.equal(acquireCount(socket), 2, 'the wake-up still retries inside the grace window');
  assert.ok(scheduler.pendingCount > 0, 'the wake-up never settles: the grace timer still runs');
  // BLOCKER-2: the ticket was handed over and the wake-up was seen, so the close is the
  // expected done-page self-close — the ceremony keeps polling and never settles on it.
  scheduler.advance(1_000);
  await flushMicrotasks();
  assert.ok(scheduler.pendingCount > 0, 'no settle on a close after handoff and wake-up');
  assert.doesNotMatch(fixture.root.textContent!, new RegExp(messages['stepUp.popupClosed'].en));
  // Only a broker outcome settles now: the pending proof lands the grant.
  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 5 });
  await flushMicrotasks();
  assert.match(fixture.root.textContent!, /You have control/);
  assert.equal(scheduler.pendingCount, 0, 'the broker grant releases every timer');
});

test('should offer the second gesture when the popup was blocked, and open it synchronously on that click', async (t) => {
  const fixture = browserFixture();
  const harness = stepUpHarness(fixture, { popupOpens: false });
  const { stepUp, bus, popups, calls } = harness;
  const app = mountRemote(fixture.root, { ...fixture, stepUp });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSessionInTerminal(fixture);
  button(fixture.root, 'Take control').click();
  await flushMicrotasks();
  assert.equal(popups.length, 0, 'window.open returned null');
  assert.match(fixture.root.textContent!, new RegExp(messages['stepUp.popupBlocked'].en));
  assert.equal(fixture.root.querySelector<HTMLElement>('[data-step-up-error]')!.dataset.stepUpError, 'popup-blocked');
  assert.equal(acquireCount(socket), 1);

  // The challenge arrives while no popup is open: the fallback button is the second gesture.
  emitStepUpChallenge(socket);
  const continueButton = button(fixture.root, messages['stepUp.continue'].en);
  assert.equal(continueButton.disabled, false, 'a ticket is held, so the gesture can start the ceremony');

  harness.allowNextPopup();
  continueButton.click();
  assert.equal(popups.length, 1, 'the second gesture opened the popup synchronously, inside its click');
  assert.equal(popups[0].url, 'https://remote.example' + STEP_UP_BLANK_PATH);
  sendReady(fixture, popups[0]);
  assert.deepEqual(popups[0].posted, [{
    message: { t: STEP_UP_START_MESSAGE, startTicket: ticketA }, targetOrigin: 'https://remote.example',
  }]);
  assert.equal(calls.length, 0, 'still no POST of any kind from the opener');

  bus.done();
  await flushMicrotasks();
  assert.equal(acquireCount(socket), 2);

  // A further refusal re-arms the fallback prompt; cancelling it clears everything.
  emitStepUpChallenge(socket, { startTicket: ticketB });
  assert.equal(button(fixture.root, messages['stepUp.continue'].en).disabled, false);
  button(fixture.root, messages['stepUp.cancel'].en).click();
  await flushMicrotasks();
  assert.equal(fixture.root.querySelector<HTMLElement>('.remote-step-up')!.hidden, true);
  assert.equal(acquireCount(socket), 2);
});

test('should not open a popup when the hint says the grant is held, and open it on the fallback when the hint was stale', async (t) => {
  const fixture = browserFixture();
  const { stepUp, bus, popups } = stepUpHarness(fixture);
  const app = mountRemote(fixture.root, { ...fixture, stepUp });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSessionInTerminal(fixture);
  // Stale hint: the connection already holds a grant, so the click must not open a popup.
  socket.emit({
    t: 'conn.state', ch: 0, mode: 'full', control: 'active', controlGrant: true,
    latches: [] as string[],
    brokerFencePending: false, persisted: true, stateGeneration: '7',
  });
  button(fixture.root, 'Take control').click();
  assert.equal(popups.length, 0, 'no popup when the hint says the grant is held');
  assert.equal(acquireCount(socket), 1);

  // The server still refuses: the hint was stale, so the fallback button opens the popup.
  emitStepUpChallenge(socket);
  const continueButton = button(fixture.root, messages['stepUp.continue'].en);
  assert.equal(continueButton.disabled, false);
  continueButton.click();
  assert.equal(popups.length, 1, 'the second gesture opened the popup synchronously');
  sendReady(fixture, popups[0]);
  assert.deepEqual(popups[0].posted, [{
    message: { t: STEP_UP_START_MESSAGE, startTicket: ticketA }, targetOrigin: 'https://remote.example',
  }]);

  bus.done();
  await flushMicrotasks();
  assert.equal(acquireCount(socket), 2);
  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 3 });
  assert.match(fixture.root.textContent!, /You have control/);
});

test('should handle blocked popup, cancel and terminal close cleanly', async (t) => {
  const fixture = browserFixture();
  const { stepUp, scheduler, bus, popups } = stepUpHarness(fixture, { popupOpens: false });
  const app = mountRemote(fixture.root, { ...fixture, stepUp });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSessionInTerminal(fixture);
  button(fixture.root, 'Take control').click();
  await flushMicrotasks();

  // Popup blocked at the click: nothing navigates, the block is reported.
  assert.equal(popups.length, 0);
  assert.match(fixture.root.textContent!, new RegExp(messages['stepUp.popupBlocked'].en));
  assert.equal(fixture.root.querySelector<HTMLElement>('[data-step-up-error]')!.dataset.stepUpError, 'popup-blocked');
  assert.equal(acquireCount(socket), 1);

  // The challenge arrives while no popup exists: the fallback gesture is offered.
  emitStepUpChallenge(socket);
  assert.equal(button(fixture.root, messages['stepUp.continue'].en).disabled, false);
  assert.equal(popups.length, 0, 'still blocked: no popup exists to hold a ticket');

  // A cancelled gesture clears the prompt.
  button(fixture.root, messages['stepUp.cancel'].en).click();
  await flushMicrotasks();
  assert.equal(fixture.root.querySelector<HTMLElement>('.remote-step-up')!.hidden, true);
  assert.equal(acquireCount(socket), 1);

  // Closing the terminal drops the challenge, so a late wake-up has nothing to retry.
  const beforeClose = acquireCount(socket);
  button(fixture.root, 'Take control').click();
  assert.equal(acquireCount(socket), beforeClose + 1, 'the next gesture asks again');
  emitStepUpChallenge(socket);
  assert.equal(popups.length, 0, 'still blocked: no popup exists to hold a ticket');
  const afterChallenge = acquireCount(socket);
  button(fixture.root, 'Close terminal').click();
  assert.equal(scheduler.pendingCount, 0, 'closing the terminal cancels its timers');
  bus.done();
  await flushMicrotasks();
  assert.equal(acquireCount(socket), afterChallenge, 'a late wake-up never retries a closed terminal');
});

test('should wire bootstrapRemoteShell with real BroadcastChannel and build CSP-clean step-up bundles', async (t) => {
  const fixture = browserFixture();
  const session: RemoteShellSessionInfo = {
    userId: 'owner-1',
    email: 'owner@sent-tech.ca',
    tenantId: 'sentropic',
    expiresAt: 1_900_000_000_000,
    siteSessionId: 'site-sess-live-99',
  };
  const popups: FakePopup[] = [];
  Object.defineProperty(fixture.window, 'open', {
    configurable: true,
    value(url: string, name: string, features: string) {
      const popup = new FakePopup(url, name, features);
      popups.push(popup);
      return popup;
    },
  });

  const { fetchImpl, calls } = makeRecordingFetch();
  const sessionFetch = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === '/auth/session' && (init?.method ?? 'GET').toUpperCase() === 'GET') {
      return new Response(JSON.stringify(session), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return fetchImpl(input, init);
  }) as typeof fetch;

  const shell = await bootstrapRemoteShell(fixture.root, {
    fetchImpl: sessionFetch,
    connect: fixture.connect,
    terminal: fixture.terminal,
  });
  t.after(async () => { shell.dispose(); await fixture.window.happyDOM.close(); });

  // The shell lists sessions itself, so the socket has to be driven before the terminal opens.
  const [socket] = fixture.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'snap-1', [work]));
  socket.emit(snapshotEnd(2, 'desk', 'snap-1'));
  openConversation(fixture.root, work.name!).click();
  socket.emit(opened);
  button(fixture.root, 'Take control').click();
  assert.equal(popups.length, 1, 'the shell-level click opened the popup synchronously');
  emitStepUpChallenge(socket);
  assert.equal(popups[0].url, 'https://remote.example' + STEP_UP_BLANK_PATH);
  assert.equal(popups[0].posted.length, 0, 'waiting for the popup beacon');
  sendReady(fixture, popups[0]);
  assert.equal(popups[0].posted.length, 1);
  assert.equal(calls.filter((call) => call.url === '/auth/step-up').length, 0, 'no POST /auth/step-up ever');

  // Native Node BroadcastChannel end-to-end between opener and the done page.
  const done = new BroadcastChannel(STEP_UP_CHANNEL_NAME_R3);
  done.postMessage({ type: STEP_UP_DONE_MESSAGE });
  done.close();
  await new Promise((resolve) => setTimeout(resolve, 25));

  assert.equal(acquireCount(socket), 2);
  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  assert.match(fixture.root.textContent!, /You have control/);

  // Verify build.mjs produces CSP-clean blank/popup and done bundles. The legacy outcome
  // return page is gone: no bundle, no channel, no trust in any page post.
  const buildResult = spawnSync(process.execPath, [fileURLToPath(new URL('../build.mjs', import.meta.url))], { encoding: 'utf8' });
  assert.equal(buildResult.status, 0, buildResult.stderr);
  const distUi = fileURLToPath(new URL('../dist/ui/', import.meta.url));
  assert.equal(existsSync(distUi + 'step-up-return.html'), false, 'legacy return page is not bundled');
  assert.equal(existsSync(distUi + 'assets/step-up-return.js'), false, 'legacy return script is not bundled');
  assert.ok(existsSync(distUi + 'auth/step-up/blank.html'));
  assert.ok(existsSync(distUi + 'assets/step-up-popup.js'));
  assert.ok(existsSync(distUi + 'auth/step-up/done.html'));
  assert.ok(existsSync(distUi + 'assets/step-up-done.js'));

  await assertCspCleanHtml(readFileSync(distUi + 'auth/step-up/blank.html', 'utf8'), {
    scripts: ['/assets/step-up-popup.js'],
    stylesheets: ['/assets/entropic.css', '/assets/design-system.css', '/assets/base.css'],
  });
  const popupScript = readFileSync(distUi + 'assets/step-up-popup.js', 'utf8');
  assertNoDomHtmlSinks(popupScript);
  assert.doesNotMatch(popupScript, /\bstartTicket\s*[=+]/u, 'the popup never reads a ticket from a URL');
  await assertCspCleanHtml(readFileSync(distUi + 'auth/step-up/done.html', 'utf8'), {
    scripts: ['/assets/step-up-done.js'],
    stylesheets: ['/assets/entropic.css', '/assets/design-system.css', '/assets/base.css'],
  });
  const doneScript = readFileSync(distUi + 'assets/step-up-done.js', 'utf8');
  assertNoDomHtmlSinks(doneScript);
  assert.doesNotMatch(doneScript, /startTicket|acquireChallengeId|recoveryChallengeId/u, 'the done page carries no identifier');
  // The popup posts exactly one form, to /auth/step-up/start, with the single field startTicket.
  assert.match(popupScript, /\/auth\/step-up\/start/);
  assert.doesNotMatch(popupScript, /\/auth\/step-up["'`]/, 'the popup never targets /auth/step-up itself');
});

test('popup should accept exactly one checked start message, and be inert on any input or without an opener', async (t) => {
  const fixture = browserFixture();
  t.after(async () => { await fixture.window.happyDOM.close(); });
  const g = globalThis as unknown as { window?: unknown; document?: unknown };
  const prevWindow = g.window;
  const prevDocument = g.document;
  g.window = fixture.window;
  g.document = fixture.window.document;
  try {
    const status = fixture.window.document.createElement('p');
    status.id = 'step-up-blank-status';
    fixture.window.document.body.append(status);
    fixture.window.document.documentElement.lang = 'en';
    // No opener: inert, nothing starts.
    const noOpener = startStepUpPopup({ opener: null, submit: () => { throw new Error('must not submit'); } });
    assert.deepEqual(noOpener, { started: false, reason: 'no-opener' });

    assert.match(status.textContent, /Start the confirmation from the Remote tab/);
    fixture.window.document.documentElement.lang = 'fr';
    // A query string or a fragment on the blank page: inert refusal, no ceremony.
    for (const extra of [{ search: '?startTicket=' + ticketA }, { hash: '#startTicket=' + ticketA }]) {
      const inert = startStepUpPopup({ opener: {}, submit: () => { throw new Error('must not submit'); }, ...extra });
      assert.equal(inert.started, false);
      assert.equal(inert.reason, 'unexpected-input');
      assert.match(status.textContent, /aucun paramètre/);
    }

    // With an opener: exactly one message is accepted — right origin, right source, right
    // type, 22-char base64url ticket. Everything else is ignored, and a second valid
    // message after the first is refused.
    const submissions: string[] = [];
    const opener = {};
    const started = startStepUpPopup({
      opener,
      origin: 'https://remote.example',
      timeoutMs: 60_000,
      submit: (value) => { submissions.push(value); },
    });
    assert.deepEqual(started, { started: true });
    const fire = (data: unknown, origin: string, source: unknown) => fixture.window.dispatchEvent(
      new fixture.window.MessageEvent('message', { data, origin, source: source as Window }),
    );
    fire({ t: 'remote-step-up-start', startTicket: ticketA }, 'https://evil.example', opener);
    fire({ t: 'remote-step-up-start', startTicket: ticketA }, 'https://remote.example', {});
    fire({ t: 'remote-step-up-start', startTicket: 'short' }, 'https://remote.example', opener);
    fire({ t: 'remote-step-up-ready' }, 'https://remote.example', opener);
    fire('not-an-object', 'https://remote.example', opener);
    assert.equal(submissions.length, 0, 'nothing but the one valid message starts the ceremony');
    fire({ t: 'remote-step-up-start', startTicket: ticketA }, 'https://remote.example', opener);
    fire({ t: 'remote-step-up-start', startTicket: ticketB }, 'https://remote.example', opener);
    assert.deepEqual(submissions, [ticketA], 'accepted exactly once');
  } finally {
    g.window = prevWindow;
    g.document = prevDocument;
  }
});

test('the done page should post the bare wake-up on remote-step-up and close itself', async (t) => {
  const posted: unknown[] = [];
  let closed = 0;
  const channel = {
    postMessage(message: unknown) { posted.push(message); },
    close() { closed++; },
  };
  const status = { textContent: '', ownerDocument: { documentElement: { lang: 'fr' } } } as unknown as HTMLElement;
  const message = announceStepUpDone({
    createChannel: () => channel,
    closeWindow: () => { closed++; },
    statusElement: status,
  });
  assert.deepEqual(message, { type: STEP_UP_DONE_MESSAGE });
  assert.deepEqual(Object.keys(message), ['type'], 'the wake-up carries no identifier and no trust');
  assert.deepEqual(posted, [{ type: STEP_UP_DONE_MESSAGE }]);
  assert.equal(closed, 2, 'channel closed and window closed');
  assert.match(status.textContent!, /enregistrée/);
});
