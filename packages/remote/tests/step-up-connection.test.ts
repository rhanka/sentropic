import { openConversation } from './fixtures/ui/browser.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { ControlState } from '../src/broker/protocol.ts';
import { mountRemote } from '../src/ui/catalogue/index.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import { createBrowserStepUpClient } from '../src/ui/step-up/client.ts';
import type { MessageTarget, StepUpSchedule } from '../src/ui/step-up/client.ts';
import {
  STEP_UP_BLANK_PATH,
  STEP_UP_CLOSED_GRACE_MS,
  STEP_UP_DONE_MESSAGE,
  STEP_UP_POPUP_NAME,
  STEP_UP_START_MESSAGE,
  STEP_UP_TIMEOUT_MS,
} from '../src/ui/step-up/port.ts';
import type { StepUpBroadcastChannel, StepUpPopupWindow } from '../src/ui/step-up/port.ts';
import {
  address, browserFixture, button, opened, snapshotEnd, snapshotPart, work,
} from './fixtures/ui/browser.ts';

class FakeScheduler {
  #now = 0;
  #nextId = 1;
  #timers = new Map<number, { at: number; callback: () => void }>();

  readonly schedule: StepUpSchedule = (delayMs, callback) => {
    const id = this.#nextId++;
    this.#timers.set(id, { at: this.#now + delayMs, callback });
    return () => { this.#timers.delete(id); };
  };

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

class FakeBus {
  readonly peers = new Set<{ deliver(data: unknown): void }>();

  create = (): StepUpBroadcastChannel => {
    const listeners = new Set<(event: { readonly data: unknown }) => void>();
    const self = this;
    const channel: StepUpBroadcastChannel = {
      postMessage(message: unknown) {
        for (const peer of [...self.peers]) {
          if (peer !== channel) peer.deliver(message);
        }
      },
      addEventListener(_type, listener) { listeners.add(listener); },
      removeEventListener(_type, listener) { listeners.delete(listener); },
      close() { listeners.clear(); self.peers.delete(channel as unknown as { deliver(data: unknown): void }); },
      deliver(data: unknown) {
        for (const listener of [...listeners]) listener({ data });
      },
    };
    this.peers.add(channel as unknown as { deliver(data: unknown): void });
    return channel;
  };

  complete(type = 'remote-step-up-done'): void {
    const sender = this.create();
    sender.postMessage({ type });
    sender.close();
  }
}

class FakePopup implements StepUpPopupWindow {
  closed = false;
  readonly url: string;
  readonly name: string;
  readonly posted: { message: unknown; targetOrigin: string }[] = [];

  constructor(url: string, name: string) {
    this.url = url;
    this.name = name;
  }

  postMessage(message: unknown, targetOrigin: string): void {
    this.posted.push({ message, targetOrigin });
  }

  close(): void { this.closed = true; }
}

interface RecordedFetch {
  url: string;
  method: string;
  body?: unknown;
}

function makeFetch(): { fetchImpl: typeof fetch; calls: RecordedFetch[] } {
  const calls: RecordedFetch[] = [];
  const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    let body: unknown;
    if (typeof init?.body === 'string') {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    calls.push({ url, method: (init?.method ?? 'GET').toUpperCase(), body });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

// The popup's checked ready beacon: right origin, right source.
function sendReady(fixture: ReturnType<typeof browserFixture>, popup: object) {
  fixture.window.dispatchEvent(new fixture.window.MessageEvent('message', {
    data: { t: 'remote-step-up-ready' }, origin: 'https://remote.example',
    source: popup as unknown as Window,
  }));
}

// Single-use 22-character base64url tickets, exactly what the broker puts on the wire.
const ticketA = 'tk_' + 'A'.repeat(19);
const ticketB = 'tk_' + 'B'.repeat(19);
const ticketC = 'tk_' + 'C'.repeat(19);

function openSession(fixture: ReturnType<typeof browserFixture>) {
  const [socket] = fixture.sockets;
  socket.ready();
  socket.emit(snapshotPart(1, 'desk', 'snap-1', [work]));
  socket.emit(snapshotEnd(2, 'desk', 'snap-1'));
  openConversation(fixture.root, work.name!).click();
  socket.emit(opened);
  return socket;
}

type Socket = ReturnType<typeof browserFixture>['sockets'][number];

function challenge(socket: Socket, acquireChallengeId: string, startTicket?: string) {
  socket.emit({
    ...address, t: 'term.ctl.state', state: 'refused-step-up-required', acquireChallengeId,
    ...(startTicket ? { startTicket, ticketExpiresAtMs: 1_900_000_060_000 } : {}),
    expiresAtMs: 1_900_000_300_000,
  } as unknown as ControlState);
}

function acquireFrames(socket: Socket) {
  return socket.sent.filter((record) => record.t === 'term.ctl' && record.action === 'acquire');
}

// r3 harness: the popup opens on the take-control click, the ticket arrives on the socket.
function harness(options: { autoReconnect?: boolean; popupOpens?: boolean } = {}) {
  const fixture = browserFixture();
  const scheduler = new FakeScheduler();
  const bus = new FakeBus();
  const popups: FakePopup[] = [];
  const sentAtPopupOpen: number[] = [];
  const { fetchImpl, calls } = makeFetch();
  let allowPopup = options.popupOpens !== false;
  const stepUp = createBrowserStepUpClient({
    baseHref: 'https://remote.example/',
    messageTarget: fixture.window as unknown as MessageTarget,
    openPopup(url, name) {
      if (!allowPopup) return null;
      sentAtPopupOpen.push(fixture.sockets[0]?.sent.filter((r) => r.t === 'term.ctl').length ?? -1);
      const popup = new FakePopup(url, name);
      popups.push(popup);
      return popup;
    },
    createChannel: bus.create,
    schedule: scheduler.schedule,
  });
  const app = mountRemote(fixture.root, { ...fixture, stepUp, ...options });
  return {
    fixture, scheduler, bus, popups, calls, sentAtPopupOpen, app,
    allowNextPopup() { allowPopup = true; },
  };
}

test('should keep the ticket from the acquire on this connection and open the blank popup on the take-control click itself', async (t) => {
  const { fixture, bus, popups, calls, sentAtPopupOpen, app } = harness();
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSession(fixture);
  button(fixture.root, 'Take control').click();

  // The popup opened synchronously in the click, before the acquire was sent, and before any await.
  assert.equal(popups.length, 1, 'one popup, opened by the click itself');
  assert.equal(sentAtPopupOpen[0], 0, 'opened before the acquire left the tab');
  assert.equal(popups[0].url, 'https://remote.example' + STEP_UP_BLANK_PATH, 'blank and parameter-free');
  assert.equal(popups[0].name, STEP_UP_POPUP_NAME);
  assert.deepEqual(acquireFrames(socket), [
    { ...address, t: 'term.ctl', action: 'acquire' },
  ]);
  assert.equal(calls.length, 0, 'no launcher POST in r3: the target is derived server-side');

  challenge(socket, 'ch_AAAAAAAAAAAAAAAAAAA', ticketA);

  assert.match(fixture.root.textContent!, new RegExp(messages['stepUp.step-up-required'].en));
  assert.equal(popups[0].posted.length, 0, 'no handoff before the checked beacon');
  assert.equal(calls.length, 0);
  assert.equal(acquireFrames(socket).length, 1, 'no retry before the wake-up');

  // A beacon from another window, or from another origin, is ignored: the ticket stays posted once.
  fixture.window.dispatchEvent(new fixture.window.MessageEvent('message', {
    data: { t: 'remote-step-up-ready' }, origin: 'https://remote.example', source: {} as unknown as Window,
  }));
  fixture.window.dispatchEvent(new fixture.window.MessageEvent('message', {
    data: { t: 'remote-step-up-ready' }, origin: 'https://evil.example', source: popups[0] as unknown as Window,
  }));
  assert.equal(popups[0].posted.length, 0, 'a foreign beacon never triggers the handoff');
  sendReady(fixture, popups[0]);
  assert.deepEqual(popups[0].posted, [{
    message: { t: STEP_UP_START_MESSAGE, startTicket: ticketA },
    targetOrigin: 'https://remote.example',
  }], 'the ticket is handed over exactly once, to our own origin, with nothing else');
  sendReady(fixture, popups[0]);
  assert.equal(popups[0].posted.length, 1, 'a repeated beacon never adds a second handoff');

  bus.complete();
  await flushMicrotasks();

  // Every retry names the held challenge: the server consumes the proof against it.
  assert.deepEqual(acquireFrames(socket), [
    { ...address, t: 'term.ctl', action: 'acquire' },
    { ...address, t: 'term.ctl', action: 'acquire', acquireChallengeId: 'ch_AAAAAAAAAAAAAAAAAAA' },
  ]);

  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 7 });
  assert.match(fixture.root.textContent!, /You have control/);
  assert.equal(fixture.window.localStorage.length + fixture.window.sessionStorage.length, 0);
});

test('should retry acquire only once per wake-up even when the broadcast repeats', async (t) => {
  const { fixture, bus, app } = harness();
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSession(fixture);
  button(fixture.root, 'Take control').click();
  challenge(socket, 'ch_BBBBBBBBBBBBBBBBBBB', ticketA);
  bus.complete();
  bus.complete();
  bus.complete();
  await flushMicrotasks();

  assert.equal(acquireFrames(socket).length, 2);
  // r4 §2.4 step 3: every retry names the held challenge — the frozen consumption wire.
  assert.deepEqual(acquireFrames(socket)[1], {
    ...address, t: 'term.ctl', action: 'acquire', acquireChallengeId: 'ch_BBBBBBBBBBBBBBBBBBB',
  });
});

test('should drop a step-up-pending that names an unknown challenge instead of polling it', async (t) => {
  const { fixture, bus, popups, app } = harness();
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSession(fixture);
  button(fixture.root, 'Take control').click();
  challenge(socket, 'ch_BBBBBBBBBBBBBBBBBBB', ticketA);
  assert.equal(popups.length, 1);

  // A pending for a challenge this connection never held: not ours, never polled.
  socket.emit({
    ...address, t: 'term.ctl.state', state: 'step-up-pending',
    acquireChallengeId: 'ch_XXXXXXXXXXXXXXXXXXX', expiresAtMs: 1_900_000_300_000,
  } as unknown as ControlState);
  const pendingStatus = fixture.root.querySelector<HTMLElement>('[data-step-up-error]')!;
  assert.match(pendingStatus.textContent!, /Nothing to confirm/);
  const acquiresBefore = acquireFrames(socket).length;

  // A late wake-up from the cleared ceremony must not consume anything.
  bus.complete();
  await flushMicrotasks();
  assert.equal(acquireFrames(socket).length, acquiresBefore, 'no retry after an unknown pending');

  // The operator starts over explicitly with a fresh ceremony.
  button(fixture.root, 'Take control').click();
  assert.equal(popups.length, 2, 'a fresh click opens a new popup');
});

test('should drop an expired step-up-pending with the challenge-expired copy', async (t) => {
  const { fixture, bus, app } = harness();
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSession(fixture);
  button(fixture.root, 'Take control').click();
  challenge(socket, 'ch_BBBBBBBBBBBBBBBBBBB', ticketA);

  socket.emit({
    ...address, t: 'term.ctl.state', state: 'step-up-pending',
    acquireChallengeId: 'ch_BBBBBBBBBBBBBBBBBBB', expiresAtMs: Date.now() - 1_000,
  } as unknown as ControlState);
  assert.match(fixture.root.textContent!, /Confirmation timed out/);
  const acquiresBefore = acquireFrames(socket).length;
  bus.complete();
  await flushMicrotasks();
  assert.equal(acquireFrames(socket).length, acquiresBefore, 'no retry after an expired pending');
});

test('should drop the challenge when the socket reconnects and never retry a stale one', async (t) => {
  const { fixture, bus, popups, calls, app } = harness({ autoReconnect: true });
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const first = openSession(fixture);
  button(fixture.root, 'Take control').click();
  challenge(first, 'ch_CCCCCCCCCCCCCCCCCCC', ticketB);
  assert.equal(popups.length, 1);
  sendReady(fixture, popups[0]);
  assert.equal(popups[0].posted.length, 1);
  const postsBeforeReconnect = calls.length;

  // The browser connection is dropped: the ticket minted on it dies with it.
  first.handlers.close();
  await flushMicrotasks();
  const lost = messages['stepUp.connection-lost'].en;
  assert.ok(fixture.root.querySelector('.remote-step-up')!.textContent!.includes(lost), 'the person is told to start over');
  assert.equal(button(fixture.root, messages['stepUp.continue'].en).disabled, true, 'the dead ticket cannot be handed again');
  assert.equal(popups[0].closed, true, 'the abandoned popup is closed');
  // Drive the fixture's own real reconnect timer (1 s) to open the next socket.
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  assert.equal(fixture.sockets.length, 2, 'reconnect scheduled');

  const second = fixture.sockets[1];
  second.ready();
  second.emit(snapshotPart(1, 'desk', 'snap-2', [work]));
  second.emit(snapshotEnd(2, 'desk', 'snap-2'));
  second.emit(opened);

  // A late popup completion on the OLD connection's ceremony must not reach the new socket.
  bus.complete();
  await flushMicrotasks();
  assert.equal(acquireFrames(second).length, 0, 'stale challenge must never be replayed');
  assert.equal(calls.length, postsBeforeReconnect);

  assert.ok(fixture.root.querySelector('.remote-step-up')!.textContent!.includes(lost), 'the new connection does not erase it');

  // A fresh acquire on the new connection gets a fresh ticket, and that one is usable.
  button(fixture.root, 'Take control').click();
  assert.equal(popups.length, 2, 'the new click opened a new popup');
  challenge(second, 'ch_DDDDDDDDDDDDDDDDDDD', ticketC);
  sendReady(fixture, popups[1]);
  assert.deepEqual(popups[1].posted, [{
    message: { t: STEP_UP_START_MESSAGE, startTicket: ticketC }, targetOrigin: 'https://remote.example',
  }]);
  assert.equal(calls.length, postsBeforeReconnect, 'still no launcher POST');

  bus.complete();
  await flushMicrotasks();
  assert.deepEqual(acquireFrames(second), [
    { ...address, t: 'term.ctl', action: 'acquire' },
    { ...address, t: 'term.ctl', action: 'acquire', acquireChallengeId: 'ch_DDDDDDDDDDDDDDDDDDD' },
  ]);
});

test('should never retry without a ticket and never open a ceremony from a refusal', async (t) => {
  const { fixture, bus, popups, calls, app } = harness();
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSession(fixture);
  button(fixture.root, 'Take control').click();
  assert.equal(popups.length, 1, 'the click opened the popup; it stays blank without a ticket');
  // The server refuses without minting a ticket: nothing can be handed over.
  socket.emit({
    ...address, t: 'term.ctl.state', state: 'refused-step-up-required',
  } as unknown as ControlState);

  assert.match(fixture.root.textContent!, new RegExp(messages['stepUp.step-up-required'].en));
  assert.equal(button(fixture.root, messages['stepUp.continue'].en).disabled, true, 'nothing to confirm yet');
  assert.equal(popups[0].posted.length, 0, 'no ticket was ever handed over');

  bus.complete();
  await flushMicrotasks();

  assert.equal(calls.length, 0);
  assert.equal(acquireFrames(socket).length, 1, 'a wake-up without a challenge never retries');
});

test('should map each step-up refusal state to a distinct French message without retrying', async (t) => {
  const { fixture, bus, calls, app } = harness();
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSession(fixture);
  const status = () => fixture.root.querySelector<HTMLElement>('[data-step-up-error]')!;

  const cases = [
    { state: 'refused-step-up-target-mismatch', copy: messages['stepUp.step-up-target-mismatch'].en, rearm: false },
    { state: 'refused-step-up-already-consumed', copy: messages['stepUp.step-up-already-consumed'].en, rearm: false },
    { state: 'refused-step-up-expired', copy: messages['stepUp.step-up-expired'].en, rearm: true },
    { state: 'refused-acquire-challenge-expired', copy: messages['stepUp.acquire-challenge-expired'].en, rearm: false },
  ] as const;

  const seen = new Map<string, string>();
  for (const item of cases) {
    button(fixture.root, 'Take control').click();
    socket.emit({ ...address, t: 'term.ctl.state', state: item.state } as unknown as ControlState);
    assert.equal(status().textContent, item.copy, item.state);
    assert.equal(status().dataset.stepUpError, item.state.replace(/^refused-/, ''));
    // Only the two re-armable refusals keep a fallback gesture available, and only with a ticket.
    const panel = fixture.root.querySelector<HTMLElement>('.remote-step-up')!;
    assert.equal(panel.hidden, !item.rearm, item.state);
    if (item.rearm) assert.equal(button(fixture.root, messages['stepUp.continue'].en).disabled, true, item.state);
    assert.equal(seen.get(item.copy), undefined, 'each refusal keeps its own copy: ' + item.state);
    seen.set(item.copy, item.state);
  }
  assert.equal(seen.size, cases.length, 'all four refusal messages are distinct');
  assert.equal(new Set([...seen.keys(), messages['stepUp.step-up-required'].en]).size, cases.length + 1);

  const acquiresBefore = acquireFrames(socket).length;
  bus.complete();
  await flushMicrotasks();
  assert.equal(acquireFrames(socket).length, acquiresBefore);
  assert.equal(calls.length, 0);
});

test('should preserve the same challenge across step-up-pending polls with one retry in flight', async (t) => {
  const { fixture, scheduler, bus, popups, app } = harness();
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSession(fixture);
  button(fixture.root, 'Take control').click();
  challenge(socket, 'ch_PPPPPPPPPPPPPPPPPPP', ticketA);
  sendReady(fixture, popups[0]);
  assert.equal(popups[0].posted.length, 1);
  assert.equal(acquireFrames(socket).length, 1);

  // r4 §2.4: one retry chain per pending challenge, one retry in flight. The first 2 s tick
  // fires a single retry naming the held challenge...
  scheduler.advance(2_000);
  assert.equal(acquireFrames(socket).length, 2, 'the 2 s poll retries before the callback');
  assert.deepEqual(acquireFrames(socket).at(-1), {
    ...address, t: 'term.ctl', action: 'acquire', acquireChallengeId: 'ch_PPPPPPPPPPPPPPPPPPP',
  });
  // ...and while that retry is unanswered, further ticks send nothing.
  scheduler.advance(2_000);
  scheduler.advance(2_000);
  assert.equal(acquireFrames(socket).length, 2, 'no overlapping retry while one is unanswered');

  // A pending reply is non-terminal and re-arms the 2 s timer from the broker reply.
  const pending = {
    ...address, t: 'term.ctl.state', state: 'step-up-pending',
    acquireChallengeId: 'ch_PPPPPPPPPPPPPPPPPPP', expiresAtMs: 1_900_000_300_000,
  } as unknown as ControlState;
  socket.emit(pending);
  assert.match(fixture.root.textContent!, /Checking your passkey/);
  assert.equal(popups.length, 1, 'no popup is reopened by a pending reply');
  assert.equal(popups[0].posted.length, 1, 'the ticket is never handed over twice');
  scheduler.advance(2_000);
  assert.equal(acquireFrames(socket).length, 3, 'the broker reply re-arms exactly one retry');
  scheduler.advance(2_000);
  assert.equal(acquireFrames(socket).length, 3, 'the re-armed retry also stays single in flight');

  // ...and duplicate wake-ups add exactly one retry while the reply stands.
  socket.emit(pending);
  bus.complete();
  bus.complete();
  await flushMicrotasks();
  assert.equal(acquireFrames(socket).length, 4, 'duplicate wake-ups trigger a single retry');
  scheduler.advance(10_000);
  assert.equal(acquireFrames(socket).length, 4, 'no retry without a broker reply');

  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 7 });
  assert.match(fixture.root.textContent!, /You have control/);
  assert.equal(popups.length, 1, 'the pending polls never reopened a popup');
});

test('should disable write controls immediately when the grant is invalidated on the connection', async (t) => {
  const { fixture, bus, popups, app } = harness();
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSession(fixture);
  const full = (extra: Record<string, unknown>) => ({
    t: 'conn.state', ch: 0, mode: 'full', control: 'active', controlGrant: true,
    latches: [] as string[],
    brokerFencePending: false, persisted: true, stateGeneration: '10',
    ...extra,
  });
  button(fixture.root, 'Take control').click();
  challenge(socket, 'ch_GGGGGGGGGGGGGGGGGGG', ticketA);
  sendReady(fixture, popups[0]);
  bus.complete();
  await flushMicrotasks();
  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 7 });
  const keys = button(fixture.root, 'Esc');
  assert.equal(keys.disabled, false, 'typing enabled while the grant is held');
  socket.emit(full({ grantExpiresAtMs: Date.now() + 60_000 }));
  assert.equal(keys.disabled, false);

  const acquiresBefore = acquireFrames(socket).length;
  // controlGrant drops to false (e.g. predecessor barrier with no durable latch): immediate M8 cut.
  socket.emit(full({ controlGrant: false }));
  assert.equal(keys.disabled, true, 'write controls disabled immediately on controlGrant=false');
  assert.match(fixture.root.textContent!, /Control revoked/);
  const send = fixture.root.querySelector<HTMLButtonElement>('#terminal-panel form button')!;
  assert.deepEqual([send.textContent, send.disabled], ['Take control and send', false], 'the one tap asks for control again');
  fixture.surfaces[0].callbacks.key('x');
  assert.equal(socket.sent.filter((record) => record.t === 'term.in').length, 0, 'no mutation is sent while fenced');
  // A late wake-up does not retry the cleared challenge.
  bus.complete();
  await flushMicrotasks();
  assert.equal(acquireFrames(socket).length, acquiresBefore, 'no acquire retry after the invalidation');

  // A state-generation change invalidates too, and a later controlGrant=true hint does not
  // re-enable the old grant: recovery success never restores it.
  socket.emit(full({ stateGeneration: '11' }));
  assert.equal(keys.disabled, true, 'the write fence survives the generation change');
  // The lease expiry is enforced live from the hint as well.
  socket.emit(full({ stateGeneration: '12', grantExpiresAtMs: Date.now() - 1 }));
  assert.equal(keys.disabled, true, 'an elapsed grant expiry disables typing immediately');

  // Only a fresh acquire step-up lifts the fence: a fresh hint with a live grant expiry still
  // does not re-enable the old grant...
  socket.emit(full({ stateGeneration: '13', grantExpiresAtMs: Date.now() + 60_000 }));
  assert.equal(keys.disabled, true, 'a new hint alone never lifts the write fence');
  // ...the click sends a new acquire (the hint says the grant is held, so no popup)...
  button(fixture.root, 'Take control again').click();
  assert.equal(acquireFrames(socket).length, acquiresBefore + 1);
  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 9 });
  assert.equal(keys.disabled, false, 'a fresh granted epoch lifts the write fence');
});

for (const [latch, sentence] of [['killed', 'terminal.closedByStop'], ['quarantined', 'refused.node-quarantined']] as const)
test(`should clear the pending ceremony and acquire challenge when the site is ${latch}`, async (t) => {
  const { fixture, bus, popups, app } = harness();
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSession(fixture);
  button(fixture.root, 'Take control').click();
  challenge(socket, 'ch_EEEEEEEEEEEEEEEEEEE', ticketA);
  assert.equal(popups.length, 1);
  sendReady(fixture, popups[0]);
  assert.equal(popups[0].posted.length, 1, 'ticket handed to the popup');
  const acquiresBefore = acquireFrames(socket).length;

  // It lands on this very connection: the latch set arrives on the wire.
  socket.emit({
    t: 'conn.state', ch: 0, mode: 'restricted', control: latch, controlGrant: false, latches: [latch],
    brokerFencePending: false, persisted: false, stateGeneration: '9007199254740993',
  } as never);
  await flushMicrotasks();

  assert.equal(popups[0].closed, true, 'the restrictive transition closed the popup');
  assert.equal(fixture.root.querySelector<HTMLElement>('.remote-step-up')!.hidden, true, 'prompt cleared');
  assert.ok(fixture.root.textContent!.includes(messages[sentence].en));

  // A late wake-up from the cleared ceremony must not retry the acquire.
  bus.complete();
  await flushMicrotasks();
  assert.equal(acquireFrames(socket).length, acquiresBefore, 'no retry after a restrictive transition');

  button(fixture.root, 'Take control').click();
  assert.equal(popups.length, 1, 'there is no terminal to control before its lift');
  socket.emit({
    t: 'conn.state', ch: 0, mode: 'full', control: 'active', controlGrant: false, latches: [],
    brokerFencePending: false, persisted: true, stateGeneration: '9007199254740994',
  } as never);
  socket.emit({ ...opened, ch: 3 });
  if (latch === 'killed') {
    assert.equal(button(fixture.root, 'Take control').disabled, true, 'a stop ended this terminal');
    return;
  }
  // After a quarantine a fresh take-control starts a new ceremony on the same connection.
  button(fixture.root, 'Take control').click();
  assert.equal(popups.length, 2, 'a new click opens a new popup');
  assert.equal(acquireFrames(socket).length, acquiresBefore + 1);
});

test('should survive the done-page self-close after handoff and settle on the broker grant', async (t) => {
  const { fixture, scheduler, bus, popups, app } = harness();
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSession(fixture);
  button(fixture.root, 'Take control').click();
  challenge(socket, 'ch_FFFFFFFFFFFFFFFFFFF', ticketA);
  sendReady(fixture, popups[0]);
  assert.equal(popups[0].posted.length, 1, 'the ticket was handed over');

  // The identity-provider round trip finishes: wake-up first, then the done page closes itself.
  bus.complete();
  await flushMicrotasks();
  assert.equal(acquireFrames(socket).length, 2, 'the wake-up retried the held challenge');
  popups[0].closed = true;
  scheduler.advance(1_000);
  await flushMicrotasks();

  // BLOCKER-2: the close after handoff and wake-up is the expected self-close — the
  // ceremony keeps polling, settles nothing, and offers no fallback gesture.
  assert.equal(acquireFrames(socket).length, 2, 'no settle, no extra retry from the close itself');
  assert.doesNotMatch(fixture.root.textContent!, /closed too early/, 'no popup-closed copy after a successful passkey');
  assert.equal(fixture.root.querySelector<HTMLElement>('.remote-step-up')!.hidden, true, 'no fallback while the ceremony is alive');
  assert.equal(popups.length, 1, 'no second popup is opened');

  // A pending broker answer after the close still re-arms the chain, and the grant lands control.
  socket.emit({
    ...address, t: 'term.ctl.state', state: 'step-up-pending',
    acquireChallengeId: 'ch_FFFFFFFFFFFFFFFFFFF', expiresAtMs: 1_900_000_300_000,
  } as unknown as ControlState);
  scheduler.advance(2_000);
  assert.equal(acquireFrames(socket).length, 3, 'the pending reply after the close retries once more');
  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 7 });
  assert.match(fixture.root.textContent!, /You have control/);
});

test('should drop a handed-off ticket at the timeout instead of re-handing it', async (t) => {
  const { fixture, scheduler, popups, app } = harness();
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSession(fixture);
  button(fixture.root, 'Take control').click();
  // A short-lived challenge: the ceremony is bounded by its expiry.
  socket.emit({
    ...address, t: 'term.ctl.state', state: 'refused-step-up-required',
    acquireChallengeId: 'ch_HHHHHHHHHHHHHHHHHHH', startTicket: ticketA,
    ticketExpiresAtMs: 1_900_000_060_000, expiresAtMs: Date.now() + 5_000,
  } as unknown as ControlState);
  sendReady(fixture, popups[0]);
  assert.equal(popups[0].posted.length, 1, 'the ticket was handed over');
  // The proof never arrives: the ceremony runs until the short challenge expiry.
  scheduler.advance(6_000);
  await flushMicrotasks();

  // MAJOR-1: the timeout settles, and the possibly-spent ticket is dropped — the fallback
  // stays disabled until a fresh acquire mints a new ticket.
  assert.equal(fixture.root.querySelector<HTMLElement>('[data-step-up-error]')!.dataset.stepUpError, 'timeout');
  assert.equal(button(fixture.root, messages['stepUp.continue'].en).disabled, true, 'no re-hand of a handed-off ticket');

  // A fresh explicit gesture starts over with a new popup and a bare acquire.
  button(fixture.root, 'Take control').click();
  assert.equal(popups.length, 2, 'a fresh click opens a new popup');
  assert.deepEqual(acquireFrames(socket).at(-1), { ...address, t: 'term.ctl', action: 'acquire' });
});

test('should fail closed on a pending reply that names nothing held instead of sticking', async (t) => {
  const { fixture, bus, popups, app } = harness();
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSession(fixture);
  button(fixture.root, 'Take control').click();
  assert.equal(acquireFrames(socket).length, 1, 'the initial bare acquire went out');
  assert.match(fixture.root.textContent!, /Requesting control/);

  // MINOR-3: a malformed or unheld `step-up-pending` while waiting must not leave
  // "Requesting control…" stuck with « Take control » disabled.
  socket.emit({
    ...address, t: 'term.ctl.state', state: 'step-up-pending',
    acquireChallengeId: 'ch_XXXXXXXXXXXXXXXXXXX', expiresAtMs: 1_900_000_300_000,
  } as unknown as ControlState);
  assert.match(fixture.root.textContent!, /Nothing to confirm/);
  assert.equal(button(fixture.root, 'Take control').disabled, false, 'the gesture is usable again');
  assert.equal(button(fixture.root, messages['stepUp.continue'].en).disabled, true, 'nothing held, nothing to confirm');

  const acquiresBefore = acquireFrames(socket).length;
  bus.complete();
  await flushMicrotasks();
  assert.equal(acquireFrames(socket).length, acquiresBefore, 'no retry after the fail-closed pending');

  // The operator starts over explicitly with a fresh ceremony.
  button(fixture.root, 'Take control').click();
  assert.equal(popups.length, 2, 'a fresh click opens a new popup');
  assert.equal(acquireFrames(socket).length, acquiresBefore + 1, 'a fresh bare acquire went out');
});

test('should fence writes when the grant lease lapses with no fresh hint', async (t) => {
  const { fixture, bus, popups, app } = harness();
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSession(fixture);
  button(fixture.root, 'Take control').click();
  challenge(socket, 'ch_GGGGGGGGGGGGGGGGGGG', ticketA);
  sendReady(fixture, popups[0]);
  bus.complete();
  await flushMicrotasks();
  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 7 });
  const keys = button(fixture.root, 'Esc');
  assert.equal(keys.disabled, false, 'typing enabled while the grant is held');

  // MINOR-5: the lease lapses while the tab sits idle and the broker sends no fresh
  // `conn.state` — the display must fence at expiry, not on the next keystroke.
  const hint = (extra: Record<string, unknown>) => ({
    t: 'conn.state', ch: 0, mode: 'full', control: 'active', controlGrant: true,
    latches: [] as string[], brokerFencePending: false,
    persisted: true, stateGeneration: '20', ...extra,
  });
  socket.emit(hint({ grantExpiresAtMs: Date.now() + 40 }));
  assert.equal(keys.disabled, false, 'still enabled before the lease lapses');
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(keys.disabled, true, 'write controls fenced at the lease expiry');
  assert.match(fixture.root.textContent!, /Control revoked/);
  assert.equal(socket.sent.filter((record) => record.t === 'term.in').length, 0, 'no mutation is sent past expiry');
});

test('should close the passkey step at once when the site refuses control for good, and let the person ask again', async (t) => {
  const { fixture, scheduler, popups, app } = harness();
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSession(fixture);
  const take = button(fixture.root, 'Take control');
  for (const state of ['refused-held', 'refused-recent-human'] as const) {
    take.click();
    assert.deepEqual([popups.at(-1)!.closed, take.disabled], [false, true], state);
    socket.emit({ ...address, t: 'term.ctl.state', state });
    await flushMicrotasks();
    // No ticket will come for this request: a window left open would keep the button off for a minute.
    assert.deepEqual([popups.at(-1)!.closed, take.disabled], [true, false], state);
    scheduler.advance(STEP_UP_TIMEOUT_MS);
    await flushMicrotasks();
    assert.ok(fixture.root.textContent!.includes(messages[`control.${state}`].en), 'the reason stays on screen');
    assert.equal(fixture.root.querySelector<HTMLElement>('.remote-step-up')!.hidden, true);
  }
  assert.equal(popups.length, 2, 'each request opens its own window');
});

test('should keep asking and offer to start over when the popup reads as closed after the handoff', async (t) => {
  // R2-MAJOR-2 (acquire twin): the person closed the popup, or the provider cut it from
  // this page. The held challenge is still asked for, and « Take control » is usable.
  const { fixture, scheduler, popups, app } = harness();
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSession(fixture);
  button(fixture.root, 'Take control').click();
  challenge(socket, 'ch_FFFFFFFFFFFFFFFFFFF', ticketA);
  sendReady(fixture, popups[0]);
  assert.equal(popups[0].posted.length, 1, 'the ticket was handed over');

  // No wake-up: the person closed the popup (back gesture, wrong account, cold feet).
  popups[0].closed = true;
  scheduler.advance(1_000);
  await flushMicrotasks();

  assert.match(fixture.root.textContent!, /No window\?/);
  scheduler.advance(2_000);
  assert.deepEqual(acquireFrames(socket).at(-1),
    { ...address, t: 'term.ctl', action: 'acquire', acquireChallengeId: 'ch_FFFFFFFFFFFFFFFFFFF' }, 'the held challenge is still asked for');
  socket.emit({
    ...address, t: 'term.ctl.state', state: 'step-up-pending', acquireChallengeId: 'ch_FFFFFFFFFFFFFFFFFFF', expiresAtMs: 1_900_000_300_000,
  } as unknown as ControlState);
  assert.match(fixture.root.textContent!, /No window\?/, 'the retries do not erase the offer');

  assert.equal(button(fixture.root, 'Take control').disabled, false, 'Take control is usable again');
  button(fixture.root, 'Take control').click();
  assert.equal(popups.length, 2, 'a fresh click opens a fresh popup synchronously');
  assert.deepEqual(acquireFrames(socket).at(-1), { ...address, t: 'term.ctl', action: 'acquire' },
    'a fresh bare acquire went out');
});

test('should not let a wake-up seen before any handoff hide the closed popup', async (t) => {
  // A `{ type: 'remote-step-up-done' }` broadcast from another same-origin tab carries no
  // identity, so a wake-up that arrived before this ceremony handed anything over is
  // untrusted: a later close must still be reported.
  const { fixture, scheduler, bus, popups, app } = harness();
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSession(fixture);
  button(fixture.root, 'Take control').click();
  bus.complete();
  await flushMicrotasks();
  assert.equal(acquireFrames(socket).length, 1, 'a wake-up with no held challenge retries nothing');

  challenge(socket, 'ch_FFFFFFFFFFFFFFFFFFF', ticketA);
  sendReady(fixture, popups[0]);
  assert.equal(popups[0].posted.length, 1, 'the ticket was handed over after the stray wake-up');
  popups[0].closed = true;
  scheduler.advance(1_000);
  await flushMicrotasks();

  assert.match(fixture.root.textContent!, /No window\?/,
    'only a wake-up seen while handed off hides the close');
});

test('should release a tab whose popup closed after another tab\'s wake-up and no proof', async (t) => {
  // The broadcast has no identity: the done page of another tab reaches this one
  // while its ticket is handed off. Its own popup then ends on a refusal and is
  // closed. Only the broker can tell that from a done page: it keeps answering
  // `step-up-pending` to retries sent after the close.
  const { fixture, scheduler, bus, popups, app } = harness();
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });
  const held = 'ch_FFFFFFFFFFFFFFFFFFF';
  const socket = openSession(fixture);
  const pending = () => socket.emit({
    ...address, t: 'term.ctl.state', state: 'step-up-pending', acquireChallengeId: held, expiresAtMs: 1_900_000_300_000,
  } as unknown as ControlState);
  button(fixture.root, 'Take control').click();
  challenge(socket, held, ticketA);
  sendReady(fixture, popups[0]);
  bus.complete();
  pending();
  scheduler.advance(10_000);
  pending();
  await flushMicrotasks();
  assert.doesNotMatch(fixture.root.textContent!, /No window\?/, 'an open popup keeps its ceremony');

  scheduler.advance(2_000);
  popups[0].closed = true;
  pending();
  scheduler.advance(1_000);
  await flushMicrotasks();
  assert.doesNotMatch(fixture.root.textContent!, /No window\?/, 'this answer may predate the close');
  scheduler.advance(2_000);
  pending();
  await flushMicrotasks();

  assert.match(fixture.root.textContent!, /No window\?/, 'the broker holds no proof for a closed popup');
  assert.equal(button(fixture.root, 'Take control').disabled, false, 'the tab can start over');
  button(fixture.root, 'Take control').click();
  assert.equal(popups.length, 2);
  assert.deepEqual(acquireFrames(socket).at(-1), { ...address, t: 'term.ctl', action: 'acquire' }, 'with a fresh acquire');
});

/** The popup has its ticket and stays open: the person is at the passkey, or has lost its window. */
function atPasskey(t: TestContext) {
  const h = harness();
  const { window, root } = h.fixture;
  t.after(async () => { h.app.dispose(); await window.happyDOM.close(); });
  const held = 'ch_FFFFFFFFFFFFFFFFFFF';
  const socket = openSession(h.fixture);
  button(root, 'Take control').click();
  challenge(socket, held, ticketA);
  sendReady(h.fixture, h.popups[0]);
  return {
    ...h, socket,
    /** The site answers the last retry: it has no proof yet. */
    pending: () => socket.emit({
      ...address, t: 'term.ctl.state', state: 'step-up-pending', acquireChallengeId: held, expiresAtMs: 1_900_000_300_000,
    } as unknown as ControlState),
    /** This tab of a phone comes to the front, or leaves it. */
    tab(state: 'visible' | 'hidden') {
      Object.defineProperty(window.document, 'visibilityState', { value: state, configurable: true });
      window.document.dispatchEvent(new window.Event('visibilitychange', { bubbles: true }));
    },
    /** Another moment, and whether the page offers to start over. */
    async offers(after = STEP_UP_CLOSED_GRACE_MS) {
      h.scheduler.advance(after);
      await flushMicrotasks();
      const said = /No window\?/.test(root.textContent!);
      assert.equal(button(root, 'Take control').disabled, !said);
      return said;
    },
  };
}

test('should offer to start over to who comes back to this window while the popup is still open, and close it then', async (t) => {
  const { fixture, popups, socket, pending, offers } = atPasskey(t);
  assert.equal(await offers(10_000), false, 'the person is at the passkey');
  pending();
  fixture.window.dispatchEvent(new fixture.window.Event('focus'));
  assert.equal(await offers(STEP_UP_CLOSED_GRACE_MS - 1), false, 'the done page can close itself meanwhile');
  assert.equal(await offers(1), true);
  button(fixture.root, 'Take control').click();
  assert.deepEqual(popups.map(({ closed }) => closed), [true, false]);
  assert.deepEqual(acquireFrames(socket).at(-1), { ...address, t: 'term.ctl', action: 'acquire' }, 'with a fresh acquire');
});

test('should offer the same to who comes back to this tab of a phone, and still take the proof of the popup', async (t) => {
  const { fixture, scheduler, socket, pending, tab, offers } = atPasskey(t);
  tab('hidden');
  assert.equal(await offers(10_000), false);
  pending();
  tab('visible');
  assert.equal(await offers(), true);
  scheduler.advance(2_000);
  pending();
  assert.equal(await offers(0), true, 'the retries do not erase the offer');
  scheduler.advance(2_000);
  socket.emit({ ...address, t: 'term.ctl.state', state: 'granted', epoch: 1 });
  assert.equal(button(fixture.root, 'Release control').disabled, false);
});

test('should wait for the site to deny the proof before it offers to start over after a wake-up', async (t) => {
  const { bus, pending, tab, offers } = atPasskey(t);
  // Our done page wakes this one up, then gives the front back. Another tab wakes it up in the same way.
  bus.complete();
  tab('visible');
  assert.equal(await offers(), false);
  pending();
  assert.equal(await offers(2_000), false, 'this answer may predate the proof');
  pending();
  assert.equal(await offers(0), true);
});

test('should settle popup-closed instead of posting to a popup closed before the handoff', async (t) => {
  // The popup closed in the window between its ready beacon and the ticket post:
  // `postMessage` to a closed window is silently dropped, so no phantom handoff may be
  // recorded — settle while the never-posted ticket stays re-handable.
  const { fixture, scheduler, popups, app } = harness();
  t.after(async () => { app.dispose(); await fixture.window.happyDOM.close(); });

  const socket = openSession(fixture);
  button(fixture.root, 'Take control').click();
  challenge(socket, 'ch_FFFFFFFFFFFFFFFFFFF', ticketA);
  popups[0].closed = true;
  sendReady(fixture, popups[0]);

  assert.equal(popups[0].posted.length, 0, 'nothing is posted to a closed popup');
  scheduler.advance(1_000);
  await flushMicrotasks();
  assert.match(fixture.root.textContent!, /closed too early/);
  assert.equal(button(fixture.root, messages['stepUp.continue'].en).disabled, false,
    'the never-posted ticket stays re-handable through the fallback gesture');
});
