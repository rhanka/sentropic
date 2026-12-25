import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { BrowserRecord } from '../src/broker/protocol.ts';
import { messages } from '../src/ui/i18n/messages.ts';
import { bootstrapRemoteShell } from '../src/ui/shell/app.ts';
import type { RemoteShellSessionInfo } from '../src/ui/shell/app.ts';
import { createBrowserStepUpClient } from '../src/ui/step-up/client.ts';
import type { MessageTarget, StepUpSchedule } from '../src/ui/step-up/client.ts';
import {
  STEP_UP_BLANK_PATH,
  STEP_UP_DONE_MESSAGE,
  STEP_UP_START_MESSAGE,
} from '../src/ui/step-up/port.ts';
import type { StepUpBroadcastChannel, StepUpPopupWindow } from '../src/ui/step-up/port.ts';
import { browserFixture, button } from './fixtures/ui/browser.ts';
import { same } from './fixtures/ui/same.ts';

const recoveryButtonLabels = {
  reactivate: messages['recover.reactivate'].en,
  unquarantine: messages['recover.unquarantine'].en,
};

/** What the card of the locks says and offers, line by line. */
function told(root: HTMLElement) {
  const card = root.querySelector<HTMLElement>('.remote-latch-banner')!;
  return card.hidden ? [] : [...card.children].map((node) => node.textContent);
}

/** Not free for a moment: a disabled button, or the stop of the bar while one is on its way. */
const held = (node: HTMLButtonElement) => node.disabled || node.getAttribute('aria-busy') === 'true';

const sessionOk: RemoteShellSessionInfo = {
  userId: 'owner-1', email: 'owner@sent-tech.ca', tenantId: 'sentropic', expiresAt: 1_900_000_000_000,
};

interface RecordedCall {
  url: string;
  method: string;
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
  advance(ms: number): void {
    const target = this.#now + ms;
    while (true) {
      let earliestId: number | undefined;
      let earliestAt = Infinity;
      for (const [id, timer] of this.#timers) {
        if (timer.at <= target && timer.at < earliestAt) { earliestAt = timer.at; earliestId = id; }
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
      postMessage(message: unknown) { for (const peer of [...self.peers]) if (peer !== channel) peer.deliver(message); },
      addEventListener(_t, listener) { listeners.add(listener); },
      removeEventListener(_t, listener) { listeners.delete(listener); },
      close() { listeners.clear(); self.peers.delete(channel as unknown as { deliver(data: unknown): void }); },
      deliver(data: unknown) { for (const listener of [...listeners]) listener({ data }); },
    };
    this.peers.add(channel as unknown as { deliver(data: unknown): void });
    return channel;
  };
  done(): void {
    const sender = this.create();
    sender.postMessage({ type: STEP_UP_DONE_MESSAGE });
    sender.close();
  }
}

class FakePopup implements StepUpPopupWindow {
  closed = false;
  readonly url: string;
  readonly posted: { message: unknown; targetOrigin: string }[] = [];
  constructor(url: string) { this.url = url; }
  postMessage(message: unknown, targetOrigin: string): void { this.posted.push({ message, targetOrigin }); }
  close(): void { this.closed = true; }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

// The popup's checked ready beacon: right origin, right source.
function sendReady(fixture: ReturnType<typeof browserFixture>, popup: object) {
  fixture.window.dispatchEvent(new fixture.window.MessageEvent('message', {
    data: { t: 'remote-step-up-ready' }, origin: 'https://remote.example',
    source: popup as unknown as Window,
  }));
}

const ticket = 'tk_' + 'R'.repeat(19);
const recoveryChallengeId = 'rc_' + 'R'.repeat(19);

interface HarnessOptions {
  // Holds the body of each answer to a stop until the promise resolves.
  killBody?: () => Promise<void>;
  killResponse?: { status: number; body?: unknown };
  reactivateResponse?: { status: number; body?: unknown };
  quarantineResponse?: { status: number; body?: unknown };
  reactivateSequence?: { status: number; body?: unknown }[];
  quarantineSequence?: { status: number; body?: unknown }[];
  popupOpens?: boolean;
  // When true, the fake fetch binds each response body to `init.signal` like a platform
  // fetch: reading the body after the signal aborted rejects instead of resolving. The
  // default fake ignores the signal, which is the blind spot that hid R2-MAJOR-1.
  signalAwareBodies?: boolean;
}

function harness(options: HarnessOptions = {}) {
  const fixture = browserFixture();
  const scheduler = new FakeScheduler();
  const bus = new FakeBus();
  const popups: FakePopup[] = [];
  const calls: RecordedCall[] = [];
  let allowPopup = options.popupOpens !== false;
  const routes: Record<string, { status: number; body?: unknown } | { status: number; body?: unknown }[]> = {
    'POST /api/v1/kill': options.killResponse ?? { status: 200, body: { fenced: true, persisted: true, workstationAcked: true, stateGeneration: '7' } },
    'POST /api/v1/reactivate': options.reactivateSequence ?? options.reactivateResponse ?? { status: 200, body: { control: 'active', latches: [], stateGeneration: '43' } },
    'POST /api/v1/quarantine/recover': options.quarantineSequence ?? options.quarantineResponse ?? { status: 200, body: { control: 'active', latches: [], stateGeneration: '44' } },
  };
  const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    let body: unknown;
    if (typeof init?.body === 'string') {
      try { body = JSON.parse(init.body); } catch { body = init.body; }
    }
    calls.push({ url, method, body });
    if (url === '/auth/session' && method === 'GET') {
      return new Response(JSON.stringify(sessionOk), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const route = routes[`${method} ${url}`];
    if (!route) return new Response(null, { status: 404 });
    // A sequence is consumed one response per call; the last one repeats.
    const next = Array.isArray(route) ? (route.length > 1 ? route.shift()! : route[0]) : route;
    const res = new Response(next.body === undefined ? null : JSON.stringify(next.body), {
      status: next.status, headers: { 'content-type': 'application/json' },
    });
    if (options.killBody && url === '/api/v1/kill') {
      const readJson = res.json.bind(res);
      res.json = async () => { await options.killBody!(); return readJson(); };
    }
    if (options.signalAwareBodies) {
      const signal = init?.signal as AbortSignal | null | undefined;
      const readJson = res.json.bind(res);
      res.json = async () => {
        if (signal?.aborted) {
          const aborted = new Error('The operation was aborted.');
          aborted.name = 'AbortError';
          throw aborted;
        }
        return readJson();
      };
    }
    return res;
  }) as typeof fetch;
  const stepUp = createBrowserStepUpClient({
    baseHref: 'https://remote.example/',
    messageTarget: fixture.window as unknown as MessageTarget,
    openPopup(url) {
      if (!allowPopup) return null;
      const popup = new FakePopup(url);
      popups.push(popup);
      return popup;
    },
    createChannel: bus.create,
    schedule: scheduler.schedule,
  });
  return { fixture, scheduler, bus, popups, calls, fetchImpl, stepUp, allowNextPopup() { allowPopup = true; } };
}

function connState(names: readonly string[], extra: Record<string, unknown> = {}) {
  return {
    t: 'conn.state', ch: 0, mode: 'restricted', control: names[0] ?? 'active', controlGrant: false,
    latches: [...names], brokerFencePending: false, persisted: true,
    // The broker names the generation of every state it holds: null only comes without any lock.
    stateGeneration: '42',
    ...extra,
  } as const;
}

const noLatches: readonly string[] = [];
const killed = ['killed'] as const;
const quarantined = ['quarantined'] as const;

function recoverState(op: string, extra: Record<string, unknown> = {}) {
  return {
    t: 'ctl.recover.state', ch: 0, op, state: 'step-up-required',
    recoveryChallengeId, startTicket: ticket,
    stateGeneration: '9007199254740993',
    ticketExpiresAtMs: 1_900_000_060_000, expiresAtMs: 1_900_000_300_000,
    ...extra,
  } as const;
}

async function mountShell(h: ReturnType<typeof harness>) {
  const shell = await bootstrapRemoteShell(h.fixture.root, {
    fetchImpl: h.fetchImpl, connect: h.fixture.connect, terminal: h.fixture.terminal, stepUp: h.stepUp,
    schedule: h.scheduler.schedule,
  });
  h.fixture.sockets[0].ready();
  return shell;
}

test('should say in one card that a stop is on its way until the site has written it, then done, with its hour and its passkey', async (t) => {
  const h = harness();
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const { root, sockets: [socket] } = h.fixture;
  const at = Date.now();
  const hour = new Intl.DateTimeFormat('en', { hour: '2-digit', minute: '2-digit' }).format(at);
  const lastStop = { reason: 'owner-kill', at } as const;
  const writing = [messages['stop.writing'].en];
  const done = `You stopped everything at ${hour}`;

  // Cut at once, written after: a restart could still forget it, and the site takes no passkey yet.
  socket.emit(connState(killed, { persisted: false, lastStop }));
  assert.deepEqual(told(root), writing);
  socket.emit(connState([], { control: 'killed', persisted: false, lastStop }));
  assert.deepEqual(told(root), writing, 'the summary alone says it too');
  socket.emit(connState(killed, { lastStop }));
  assert.deepEqual(told(root), [done, recoveryButtonLabels.reactivate]);
  // The site makes sure of its place: it would refuse the passkey, so there is no dead button.
  socket.emit(connState(killed, { lastStop, brokerFencePending: true }));
  assert.deepEqual(told(root), [done, messages['terminal.resuming'].en]);
  socket.emit(connState(killed));
  assert.deepEqual(told(root), ['You stopped everything', recoveryButtonLabels.reactivate], 'without its hour');

  // The site says its state again every two seconds: the button under the finger stays the same one.
  const lift = button(root, recoveryButtonLabels.reactivate);
  lift.focus();
  socket.emit(connState(killed));
  same(h.fixture.window.document.activeElement as unknown as Node, lift);
  socket.emit(connState([], { mode: 'full' }));
  assert.deepEqual(told(root), []);
});

test('should show what the site answered to a stop until its state says it, and send revokeKey', async (t) => {
  const h = harness({
    killResponse: { status: 200, body: { fenced: true, persisted: false, workstationAcked: false, stateGeneration: '9007199254740993' } },
  });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const { root, sockets } = h.fixture;

  button(root, 'Stop all').click();
  const panel = root.querySelector<HTMLElement>('[role="group"][aria-label="Confirm stop all"]')!;
  assert.equal(panel.hidden, false);
  const checkbox = panel.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  assert.ok(checkbox, 'the danger checkbox for key revocation is offered');
  checkbox.checked = true;
  button(root, 'Confirm stop all').click();
  await flush();
  await flush();
  const killCalls = h.calls.filter((call) => call.url === '/api/v1/kill');
  assert.deepEqual(killCalls.map(({ body }) => body), [{ revokeKey: true }], 'the checkbox state is sent as revokeKey');

  // The answer proves that the key was asked for, never that it is revoked.
  const answer = [messages['stop.writing'].en, 'Key revocation requested.'];
  assert.deepEqual(told(root), answer);
  // Today the site says « not confirmed » for a workstation that did stop: nothing is built on it.
  assert.doesNotMatch(root.textContent!, /confirm(ed)? this|did not confirm|9007199254740993/);
  sockets[0].emit(connState([], { mode: 'full' }));
  assert.deepEqual(told(root), answer, 'a state sent before the stop does not hide it');
  sockets[0].handlers.close({ code: 1006 });
  await flush();
  assert.deepEqual(told(root), answer);

  h.scheduler.advance(1_000);
  sockets[1].ready();
  sockets[1].emit(connState(killed));
  assert.deepEqual(told(root), ['You stopped everything', 'Key revocation requested.', recoveryButtonLabels.reactivate]);
  // Lifted from another screen while this one was cut: the next connection says that nothing is stopped any more.
  sockets[1].handlers.close({ code: 1006 });
  h.scheduler.advance(1_000);
  sockets[2].ready();
  sockets[2].emit(connState([], { mode: 'full' }));
  assert.deepEqual(told(root), []);
});

test('should treat an unparseable 200 kill body as a failed, unconfirmed stop', async (t) => {
  const h = harness({ killResponse: { status: 200, body: 'not-a-kill-result' } });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const { root, sockets: [socket] } = h.fixture;

  button(root, 'Stop all').click();
  button(root, 'Confirm stop all').click();
  await flush();
  await flush();
  assert.ok(h.calls.some((call) => call.url === '/api/v1/kill'), 'the kill was posted');
  // No card and no absolute claim: the stop is unconfirmed.
  assert.deepEqual(told(root), [], 'nothing is said to be stopped');
  assert.match(root.textContent!, /Stop unconfirmed/);
  // MAJOR-2: the stop was never confirmed, so the one control that can retry it stays usable.
  assert.equal(held(button(root, 'Stop all')), false, 'Stop all is free for a retry');
  // The site then says by itself that it is stopped: the doubt leaves.
  socket.emit(connState(killed));
  assert.deepEqual(told(root), ['You stopped everything', recoveryButtonLabels.reactivate]);
  assert.doesNotMatch(root.textContent!, /Stop unconfirmed/);
});

test('should stop again after a stop and a recovery, without a reload', async (t) => {
  const h = harness();
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];
  const stops = () => h.calls.filter((call) => call.url === '/api/v1/kill').length;
  const facts = h.fixture.root.querySelector<HTMLElement>('.remote-kill-facts')!;
  const stop = async () => {
    button(h.fixture.root, 'Stop all').click();
    button(h.fixture.root, 'Confirm stop all').click();
    assert.equal(held(button(h.fixture.root, 'Stop all')), true, 'one request at a time');
    assert.ok(h.fixture.root.textContent!.includes(messages['stop.sent'].en), 'its progress is on screen');
    await flush();
    await flush();
  };

  await stop();
  socket.emit(connState(killed));
  assert.equal(facts.hidden, false);
  assert.match(h.fixture.root.textContent!, /Stop active/);

  button(h.fixture.root, recoveryButtonLabels.reactivate).click();
  socket.emit(recoverState('reactivate'));
  sendReady(h.fixture, h.popups[0]);
  await flush();
  await flush();
  assert.match(h.fixture.root.textContent!, /Unlocked/);
  assert.equal(facts.hidden, true, 'the facts of a lifted stop leave with it');
  assert.equal([...h.fixture.root.querySelectorAll('[role=status]')].some((node) => /Stop active/.test(node.textContent!)), false);

  assert.equal(held(button(h.fixture.root, 'Stop all')), false);
  await stop();
  assert.equal(stops(), 2, 'the second stop reaches the server');
});

test('should send one stop at a time, from the header or the recovery card, until its answer is read', async (t) => {
  let release = () => {};
  const h = harness({ killBody: () => new Promise((resolve) => { release = resolve; }) });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const { root, sockets: [socket] } = h.fixture;
  const stops = () => h.calls.filter((call) => call.url === '/api/v1/kill').map((call) => call.body);
  const choices = () => ['Stop all', recoveryDialogCopy.keepStopped, recoveryDialogCopy.revokeKey].map((name) => button(root, name));
  const press = (node: HTMLElement) => node.dispatchEvent(new h.fixture.window.Event('click') as unknown as Event);
  socket.emit(connState(recoveryRequired));

  const [stopAll, keep, revoke] = choices();
  stopAll.click();
  // The events are sent to the nodes themselves: a disabled button is not the only guard.
  press(keep);
  press(keep);
  press(revoke);
  press(button(root, messages['stop.confirmRevoke'].en));
  press(button(root, 'Confirm stop all'));
  await flush();
  assert.deepEqual(stops(), [{ revokeKey: false }], 'the first choice alone reaches the server');
  assert.equal(root.querySelector<HTMLElement>('[role="group"][aria-label="Confirm stop all"]')!.hidden, true);
  assert.deepEqual(choices().map(held), [true, true, true], 'the answer is not read yet');
  // The stop of the bar is never disabled: pressed again, it opens no second review.
  assert.equal(stopAll.disabled, false);
  press(stopAll);
  assert.equal(root.querySelector<HTMLElement>('[role="group"][aria-label="Confirm stop all"]')!.hidden, true);
  // No passkey window opens while the stop is sent: the two answers would contradict each other.
  const resume = () => button(root, recoveryButtonLabels['resume-after-unclean']);
  assert.equal(resume().disabled, true);
  press(resume());
  assert.equal(h.popups.length, 0);

  // The connection comes back while the answer is read: the new card stays held too.
  socket.emit(connState(recoveryRequired));
  assert.deepEqual([...choices(), resume()].map(held), [true, true, true, true]);
  press(button(root, recoveryDialogCopy.revokeKey));
  press(button(root, messages['stop.confirmRevoke'].en));
  release();
  await flush();
  assert.match(root.textContent!, /Stop active/);
  assert.deepEqual([...choices(), resume()].map(held), [false, false, false, false]);
  button(root, recoveryDialogCopy.revokeKey).click();
  button(root, messages['stop.confirmRevoke'].en).click();
  await flush();
  assert.deepEqual(stops(), [{ revokeKey: false }, { revokeKey: true }]);

  // The lock lifts before the second answer is read: its facts are older than the page.
  socket.emit(connState([]));
  release();
  await flush();
  assert.doesNotMatch(root.textContent!, /Stop active|Stop requested/);
  assert.equal(held(button(root, 'Stop all')), false);
});

test('should let the site be stopped again when a stop never answers, and say that its state is unknown', async (t) => {
  for (const silent of ['answer', 'body'] as const) {
    const releases: (() => void)[] = [];
    const hold = () => new Promise<void>((resolve) => { releases.push(resolve); });
    const h = harness(silent === 'body' ? { killBody: hold } : {});
    const signals: (AbortSignal | null | undefined)[] = [];
    const fetchImpl = h.fetchImpl;
    // It answers even after an abort: the page must not count on the browser to drop a late answer.
    h.fetchImpl = (async (input, init) => {
      const answer = fetchImpl(input, init);
      if (input !== '/api/v1/kill') return answer;
      signals.push(init?.signal);
      if (silent === 'answer') await hold();
      return answer;
    }) as typeof fetch;
    const shell = await mountShell(h);
    t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
    const { root, sockets: [socket] } = h.fixture;
    const stops = () => ['Stop all', recoveryDialogCopy.keepStopped, recoveryDialogCopy.revokeKey, recoveryButtonLabels['resume-after-unclean']]
      .map((name) => held(button(root, name)));
    socket.emit(connState(recoveryRequired));
    button(root, recoveryDialogCopy.keepStopped).click();
    await flush();
    h.scheduler.advance(9_999);
    assert.deepEqual(stops(), [true, true, true, true], silent);
    h.scheduler.advance(1);
    assert.deepEqual(stops(), [false, false, false, false], silent);
    assert.equal(signals[0]?.aborted, true);
    assert.doesNotMatch(root.textContent!, /Stop active/);
    assert.ok(root.textContent!.includes(messages['stop.noAnswer'].en));

    // The late answer to the first stop neither frees the buttons of the second nor speaks for it.
    button(root, recoveryDialogCopy.keepStopped).click();
    await flush();
    assert.equal(h.calls.filter((call) => call.url === '/api/v1/kill').length, 2);
    releases[0]();
    await flush();
    assert.deepEqual(stops(), [true, true, true, true], silent);
    assert.doesNotMatch(root.textContent!, /Stop active/);
    releases[1]();
    await flush();
    assert.deepEqual(stops(), [false, false, false, false], silent);
    h.scheduler.advance(60_000);
    assert.match(root.textContent!, /Stop active/, 'a stop that answered has no limit left');
    assert.equal(root.textContent!.includes(messages['stop.noAnswer'].en), false);

    // Like every text about a stop, it leaves with the lock.
    button(root, recoveryDialogCopy.keepStopped).click();
    h.scheduler.advance(10_000);
    assert.ok(root.textContent!.includes(messages['stop.noAnswer'].en));
    socket.emit(connState([]));
    assert.equal(root.textContent!.includes(messages['stop.noAnswer'].en), false);
  }
});

test('should drop the text of a failed stop with the lock, and never hide a new failure', async (t) => {
  const h = harness({ killResponse: { status: 503 } });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const { root, sockets: [socket] } = h.fixture;
  socket.emit(connState(recoveryRequired));
  button(root, recoveryDialogCopy.keepStopped).click();
  await flush();
  assert.match(root.textContent!, /Stop unconfirmed/);
  socket.emit(connState([]));
  assert.doesNotMatch(root.textContent!, /Stop unconfirmed/);

  socket.emit(connState(recoveryRequired));
  button(root, recoveryDialogCopy.keepStopped).click();
  socket.emit(connState([]));
  await flush();
  assert.match(root.textContent!, /Stop unconfirmed/, 'this stop did not reach the site, whatever lock was lifted');
});

test('should keep the unconfirmed stop facts distinct and never infer workstation ack from socket closure', async (t) => {
  const h = harness({
    killResponse: { status: 200, body: { fenced: true, persisted: false, workstationAcked: false, stateGeneration: '9007199254740993' } },
  });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];

  button(h.fixture.root, 'Stop all').click();
  button(h.fixture.root, 'Confirm stop all').click();
  await flush();
  await flush();

  const facts = () => [...h.fixture.root.querySelectorAll<HTMLElement>('.remote-kill-facts p')].map((p) => p.textContent);
  assert.ok(facts().includes(killFactCopy.fenced));
  assert.ok(facts().includes(killFactCopy.persistedNo), 'persistence unconfirmed is its own fact');
  assert.ok(facts().includes(killFactCopy.ackedNo), 'workstation acknowledgement unconfirmed is its own fact');
  assert.ok(!facts().includes(killFactCopy.ackedYes));
  // r4 copy: local fence on the server that answered only; an abrupt restart starts locked.
  assert.match(h.fixture.root.textContent!, /The stop is active on the server that answered, but not confirmed as recorded/);
  assert.match(h.fixture.root.textContent!, /After an abrupt restart, the site starts locked and needs a recovery/);

  // After a stop without an answer, the workstation may have confirmed the first request.
  assert.match(h.fixture.root.textContent!, /Workstation did not confirm this request\./);

  // EOF / socket closure is never an acknowledgement: the facts do not change on close.
  socket.handlers.close({ code: 1006 });
  await flush();
  assert.ok(facts().includes(killFactCopy.ackedNo), 'socket closure does not confirm the workstation');
  assert.ok(!facts().includes(killFactCopy.ackedYes));
});

test('should show the quarantine latch with its own copy and the 2FA recovery button', async (t) => {
  const h = harness();
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });

  h.fixture.sockets[0].emit(connState(quarantined, { stateGeneration: '42' }));
  const banner = h.fixture.root.querySelector<HTMLElement>('.remote-latch-banner')!;
  assert.equal(banner.hidden, false);
  assert.match(banner.textContent!, /Two connections used the same key/);
  assert.ok(button(h.fixture.root, recoveryButtonLabels.unquarantine), 'the 2FA recovery path is explicit');

  h.fixture.sockets[0].emit(connState(noLatches, { mode: 'full', stateGeneration: '43' }));
  assert.equal(banner.hidden, true, 'the banner clears when the latch set is empty');
});

test('should run the recovery-required 2FA path end to end on the frozen reactivate endpoint, without any acquire', async (t) => {
  // One above the state shown, and equal to it once read as a JSON number.
  const h = harness({ reactivateResponse: { status: 200, body: { control: 'active', latches: [], stateGeneration: '9007199254740994' } } });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];

  // Unclean server restart: the recovery-required latch shows the explicit 2FA path.
  socket.emit(connState(recoveryRequired, { stateGeneration: '9007199254740993' }));
  assert.match(h.fixture.root.textContent!, /may not have been recorded/);
  assert.ok(button(h.fixture.root, recoveryButtonLabels['resume-after-unclean']));
  assert.ok(button(h.fixture.root, recoveryDialogCopy.keepStopped));
  assert.ok(button(h.fixture.root, recoveryDialogCopy.revokeKey));

  button(h.fixture.root, recoveryButtonLabels['resume-after-unclean']).click();
  // The blank popup opened synchronously in the click, before any await...
  assert.equal(h.popups.length, 1, 'popup opened by the click itself');
  assert.equal(h.popups[0].url, 'https://remote.example' + STEP_UP_BLANK_PATH);
  // ...and ctl.recover went out on the live socket with the op.
  const recoverFrames = socket.sent.filter((record: BrowserRecord) => record.t === 'ctl.recover');
  assert.deepEqual(recoverFrames, [{ t: 'ctl.recover', ch: 0, op: 'resume-after-unclean' }]);

  socket.emit(recoverState('resume-after-unclean'));
  assert.equal(h.popups[0].posted.length, 0, 'no handoff before the checked beacon');
  sendReady(h.fixture, h.popups[0]);
  assert.deepEqual(h.popups[0].posted, [{
    message: { t: STEP_UP_START_MESSAGE, startTicket: ticket }, targetOrigin: 'https://remote.example',
  }], 'the ticket is handed to the popup exactly once');

  h.bus.done();
  await flush();
  await flush();

  const reactivateCalls = h.calls.filter((call) => call.url === '/api/v1/reactivate');
  assert.equal(reactivateCalls.length, 1, 'the frozen endpoint is executed once');
  assert.equal(reactivateCalls[0].method, 'POST');
  assert.deepEqual(reactivateCalls[0].body, { recoveryChallengeId }, 'only the challenge id crosses the request');
  assert.match(h.fixture.root.textContent!, /Unlocked/);
  // Recovery never restores the previous control grant: no acquire was ever sent.
  assert.equal(socket.sent.filter((record: BrowserRecord) => record.t === 'term.ctl').length, 0, 'no acquire after a recovery');

  assert.equal(h.fixture.root.querySelector<HTMLElement>('.remote-latch-banner')!.hidden, true, 'the newer answer closes the card');
  // The next conn.state with an empty latch set keeps the banner closed.
  socket.emit(connState(noLatches, { mode: 'full', stateGeneration: '9007199254740994' }));
  assert.equal(h.fixture.root.querySelector<HTMLElement>('.remote-latch-banner')!.hidden, true);
});

test('should execute unquarantine on the frozen quarantine endpoint', async (t) => {
  const h = harness();
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];

  socket.emit(connState(quarantined));
  button(h.fixture.root, recoveryButtonLabels.unquarantine).click();
  assert.equal(h.popups.length, 1);
  assert.deepEqual(socket.sent.filter((record: BrowserRecord) => record.t === 'ctl.recover'),
    [{ t: 'ctl.recover', ch: 0, op: 'unquarantine' }]);
  socket.emit(recoverState('unquarantine'));
  sendReady(h.fixture, h.popups[0]);
  h.bus.done();
  await flush();
  await flush();

  const calls = h.calls.filter((call) => call.url === '/api/v1/quarantine/recover');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body, { recoveryChallengeId });
  assert.equal(h.calls.filter((call) => call.url === '/api/v1/reactivate').length, 0);
});

test('should map 409 refused-state-changed, 409 key-rotation-required and 503 recovery-unavailable to distinct French copy', async (t) => {
  for (const [response, copy] of [
    [{ status: 409, body: { code: 'refused-state-changed' } }, messages['recover.refused-state-changed'].en],
    [{ status: 409, body: { code: 'key-rotation-required' } }, messages['recover.key-rotation-required'].en],
    [{ status: 503, body: { code: 'recovery-unavailable' } }, messages['recover.recovery-unavailable'].en],
  ] as const) {
    const h = harness({ reactivateResponse: response });
    const shell = await mountShell(h);
    const socket = h.fixture.sockets[0];
    socket.emit(connState(killed));
    button(h.fixture.root, recoveryButtonLabels.reactivate).click();
    socket.emit(recoverState('reactivate'));
    h.bus.done();
    await flush();
    await flush();
    assert.match(h.fixture.root.textContent!, new RegExp(copy.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), JSON.stringify(response));
    // Nothing was re-enabled: the killed latch banner is still up and no grant was restored.
    assert.equal(h.fixture.root.querySelector<HTMLElement>('.remote-latch-banner')!.hidden, false);
    assert.equal(socket.sent.filter((record: BrowserRecord) => record.t === 'term.ctl').length, 0);
    shell.dispose();
    await h.fixture.window.happyDOM.close();
  }
});

test('should clear a pending recovery ceremony when a restrictive latch lands on the connection', async (t) => {
  const h = harness();
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];

  socket.emit(connState(recoveryRequired));
  button(h.fixture.root, recoveryButtonLabels['resume-after-unclean']).click();
  assert.equal(h.popups.length, 1);
  socket.emit(recoverState('resume-after-unclean'));
  sendReady(h.fixture, h.popups[0]);
  assert.equal(h.popups[0].posted.length, 1);
  const callsBefore = h.calls.length;

  // A kill lands while the recovery ceremony is pending: it clears ceremony and challenge.
  socket.emit(connState(killed, { persisted: false }));
  await flush();
  assert.equal(h.popups[0].closed, true, 'the restrictive transition closed the recovery popup');
  const notice = h.fixture.root.querySelector('.st-alert__message')!;
  assert.equal(notice.textContent, `Resume. ${messages['stepUp.restricted'].en}`, 'it names the recovery that it ends');
  // Nothing was being confirmed when the next lock lands: there is nothing to name.
  socket.emit(connState(['killed', 'quarantined']));
  assert.equal(notice.textContent, messages['stepUp.restricted'].en);

  // A late wake-up must not execute the frozen endpoint and must not retry anything.
  h.bus.done();
  await flush();
  await flush();
  assert.equal(h.calls.length, callsBefore, 'no recovery execute after a restrictive transition');
  // r4 (M1/M2): the poll started when the challenge was held — only that pre-kill POST ran.
  assert.equal(h.calls.filter((call) => call.url === '/api/v1/reactivate').length, 1, 'only the initiation poll hit the endpoint');
  assert.equal(socket.sent.filter((record: BrowserRecord) => record.t === 'term.ctl').length, 0);
});

test('should keep the blocked-popup recovery fallback across re-renders and reopen with the held ticket', async (t) => {
  const h = harness({
    popupOpens: false,
    reactivateSequence: [{ status: 202, body: { code: 'step-up-pending', retryAfterMs: 2_000 } }],
  });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];
  const esc = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  socket.emit(connState(recoveryRequired));
  button(h.fixture.root, recoveryButtonLabels['resume-after-unclean']).click();
  assert.equal(h.popups.length, 0, 'window.open returned null');
  assert.match(h.fixture.root.textContent!, new RegExp(esc(messages['stepUp.popupBlocked'].en)));
  const recoverFrames = () => socket.sent.filter((record: BrowserRecord) => record.t === 'ctl.recover');
  assert.equal(recoverFrames().length, 1, 'one challenge request went out');

  // The challenge arrives while no popup is open: it is held, not dropped, and the persistent
  // second-gesture button is offered.
  socket.emit(recoverState('resume-after-unclean'));
  const fallback = button(h.fixture.root, messages['stepUp.continue'].en);
  assert.equal(fallback.hidden, false, 'the second gesture is offered while blocked');

  // A conn.state re-render replaces the banner children but must not wipe the fallback button,
  // and a re-emit of the same latched state must not cancel the pending recovery.
  socket.emit(connState(recoveryRequired));
  assert.ok(fallback.isConnected, 'a conn.state re-render does not wipe the fallback button');
  assert.equal(recoverFrames().length, 1, 'no second challenge was minted on re-render');

  // The second gesture opens a fresh popup synchronously and hands it the held ticket.
  h.allowNextPopup();
  fallback.click();
  assert.equal(h.popups.length, 1, 'the second gesture opened a fresh popup synchronously');
  sendReady(h.fixture, h.popups[0]);
  assert.deepEqual(h.popups[0].posted, [{
    message: { t: STEP_UP_START_MESSAGE, startTicket: ticket }, targetOrigin: 'https://remote.example',
  }]);
  assert.equal(recoverFrames().length, 1, 'the fallback gesture minted no second challenge');
  assert.equal(h.calls.filter((call) => call.url === '/api/v1/reactivate').length, 1, 'the poll started once, from the held challenge');
});

test('should end the wait at once when a recovery is refused, and ignore the answer to anything else', async (t) => {
  const h = harness();
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const { root, sockets: [socket] } = h.fixture;
  const refused = (op: string, reason?: string) => ({ t: 'ctl.recover.state', ch: 0, op, state: 'refused', reason }) as const;
  const resume = () => button(root, recoveryButtonLabels['resume-after-unclean']).click();
  const waiting = messages['stepUp.inProgress'].en;
  socket.emit(connState(['killed', 'recovery-required']));

  // Another action, then the reason of ours: shown at once, and the empty window closes.
  resume();
  socket.emit(refused('reactivate', 'recovery-unavailable'));
  assert.ok(root.textContent!.includes(waiting));
  assert.equal(h.popups[0].closed, false);
  socket.emit(refused('resume-after-unclean', 'recovery-unavailable'));
  assert.equal(h.popups[0].closed, true);
  assert.ok(root.textContent!.includes(messages['recover.recovery-unavailable'].en));
  assert.equal(root.textContent!.includes(waiting), false);

  // The first of two attempts was given up: its late answer says nothing about the second one.
  resume();
  h.popups[1].closed = true;
  h.scheduler.advance(5_000);
  await flush();
  resume();
  assert.equal(h.popups.length, 3);
  socket.emit(refused('resume-after-unclean', 'refused-state-changed'));
  assert.ok(root.textContent!.includes(waiting));
  socket.emit(recoverState('resume-after-unclean'));
  sendReady(h.fixture, h.popups[2]);
  assert.equal(h.popups[2].posted.length, 1);
});

test('should name the action being confirmed, and say when its window never answered', async (t) => {
  const h = harness({ quarantineResponse: { status: 202, body: { code: 'step-up-pending', retryAfterMs: 2_000 } } });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const { root, sockets: [socket] } = h.fixture;
  const notice = () => root.querySelector('.st-alert__message')!.textContent!;
  socket.emit(connState(['quarantined', 'recovery-required']));
  button(root, 'Stop all').click();
  button(root, recoveryButtonLabels.unquarantine).click();
  assert.equal(root.querySelector<HTMLElement>('[role="group"][aria-label="Confirm stop all"]')!.hidden, true, 'another choice closes the review');
  assert.ok(root.textContent!.includes('The stop was not sent.'));
  assert.match(notice(), /^Leaving quarantine\. Confirm with your passkey/);
  socket.emit(recoverState('unquarantine', { expiresAtMs: Date.now() + 1_500 }));
  await flush();
  await flush();
  assert.match(notice(), /^Leaving quarantine\. Checking your passkey/);

  // The window never says that it is ready: nothing was confirmed, and nobody cancelled.
  h.scheduler.advance(1_500);
  await flush();
  const ending = (key: keyof typeof messages) => `Leaving quarantine. ${messages[key].en}`;
  assert.equal(notice(), ending('recover.noAnswer'));
  const again = button(root, messages['recover.restart'].en);
  assert.equal(again.hidden, false);

  // Every other ending names it too: « Start again » must say what it starts.
  again.click();
  socket.emit({ t: 'ctl.recover.state', ch: 0, op: 'unquarantine', state: 'refused', reason: 'recovery-unavailable' } as const);
  assert.equal(notice(), ending('recover.recovery-unavailable'));
  again.click();
  socket.handlers.close({ code: 1006 });
  assert.equal(notice(), ending('recover.connection-lost'));
  // The state of the next connection does not replace it.
  h.scheduler.advance(1_000);
  await flush();
  h.fixture.sockets[1].ready();
  h.fixture.sockets[1].emit(connState(quarantined));
  assert.equal(notice(), ending('recover.connection-lost'));
});

test('should say that a reviewed stop was not sent when a recovery takes its place', async (t) => {
  const h = harness();
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const { root, sockets: [socket] } = h.fixture;
  const review = root.querySelector<HTMLElement>('[role="group"][aria-label="Confirm stop all"]')!;
  const stops = () => h.calls.filter((call) => call.url === '/api/v1/kill').length;
  const resume = () => button(root, recoveryButtonLabels['resume-after-unclean'])
    .dispatchEvent(new h.fixture.window.Event('click') as unknown as Event);
  const unsent = 'The stop was not sent.';

  // The recovery is not possible yet: the review stays as it is.
  socket.emit(connState(recoveryRequired, { recoveryAvailable: false, brokerFencePending: true }));
  button(root, 'Stop all').click();
  resume();
  assert.equal(review.hidden, false);
  assert.equal(root.textContent!.includes(unsent), false);

  // The connection turns out to be dead: neither the recovery nor the stop has left.
  socket.emit(connState(recoveryRequired));
  socket.send = () => false;
  resume();
  assert.equal(review.hidden, true);
  assert.match(root.textContent!, /connection changed/);
  assert.ok(root.textContent!.includes(unsent));
  assert.equal(stops(), 0);

  button(root, 'Stop all').click();
  button(root, 'Confirm stop all').click();
  assert.equal(root.textContent!.includes(unsent), false, 'this one is sent');
  await flush();
  assert.equal(stops(), 1);
  assert.match(root.textContent!, /Stop active/);
});

test('should keep the help of a blocked window while the check waits, and offer Continue only with a live ticket', async (t) => {
  const h = harness({ popupOpens: false, reactivateResponse: { status: 202, body: { code: 'step-up-pending', retryAfterMs: 2_000 } } });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const { root, sockets: [socket] } = h.fixture;
  t.mock.timers.enable({ apis: ['Date'], now: 1_900_000_000_000 });
  socket.emit(connState(recoveryRequired));
  button(root, recoveryButtonLabels['resume-after-unclean']).click();
  await flush();
  const next = button(root, messages['stepUp.continue'].en);
  assert.equal(next.hidden, true, 'without a ticket it would do nothing');
  socket.emit(recoverState('resume-after-unclean'));
  await flush();
  await flush();
  assert.equal(next.hidden, false);
  assert.ok(root.textContent!.includes(messages['stepUp.popupBlocked'].en), 'the answer 202 does not replace the help');
  t.mock.timers.setTime(1_900_000_060_000);
  h.scheduler.advance(2_000);
  await flush();
  await flush();
  assert.equal(next.hidden, true, 'the ticket is dead');
  assert.ok(root.textContent!.includes(messages['stepUp.ticketExpired'].en));
});

test('should offer to reconnect when the answer of a recovery is lost or unreadable', async (t) => {
  for (const response of [{ status: 200, body: 'no' }, { status: 202, body: {} }, { status: 502 }, null]) {
    const h = harness(response ? { reactivateResponse: response } : {});
    const fetchImpl = h.fetchImpl;
    if (!response) h.fetchImpl = (async (input, init) => {
      if (input === '/api/v1/reactivate') throw new TypeError('network');
      return fetchImpl(input, init);
    }) as typeof fetch;
    const shell = await mountShell(h);
    t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
    const { root, sockets } = h.fixture;
    await driveRecoveryToExecution(h, 'reactivate');
    const [next, ...others] = [...root.querySelectorAll<HTMLElement>('.st-alert__actions button')].filter((item) => !item.hidden);
    assert.deepEqual([next.textContent, others], [messages['link.reconnect'].en, []], JSON.stringify(response));
    assert.ok(root.textContent!.includes(messages['recover.unconfirmed'].en));
    next.click();
    assert.equal(sockets.length, 2, 'a new connection brings the live state');
    assert.equal(root.querySelector<HTMLElement>('.st-alert')!.hidden, true);
  }
});

test('should show the predecessor-barrier state and keep recovery controls disabled while recoveryAvailable is false', async (t) => {
  const h = harness();
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];

  // Barrier pending with no durable latch: the banner still shows the distinct waiting state.
  socket.emit(connState(noLatches, {
    mode: 'full', control: 'active', controlGrant: true, recoveryAvailable: false,
    brokerFencePending: true, persisted: true, stateGeneration: '41',
  }));
  let banner = h.fixture.root.querySelector<HTMLElement>('.remote-latch-banner')!;
  assert.equal(banner.hidden, false, 'the barrier state renders even without a latch');
  assert.match(banner.textContent!, /Waiting for the previous server’s authority to expire/);
  assert.match(banner.textContent!, /No recovery yet/);

  // Barrier pending on top of the recovery-required latch: recovery buttons are disabled...
  socket.emit(connState(recoveryRequired, {
    control: 'recovery-required', recoveryAvailable: false, brokerFencePending: true,
  }));
  banner = h.fixture.root.querySelector<HTMLElement>('.remote-latch-banner')!;
  assert.match(banner.textContent!, /Waiting for the previous server’s authority to expire/);
  const resume = button(h.fixture.root, recoveryButtonLabels['resume-after-unclean']);
  assert.equal(resume.disabled, true, 'recovery control disabled while recoveryAvailable is false');
  // ...while the emergency keep-stopped / revoke-key controls stay available.
  assert.equal(button(h.fixture.root, recoveryDialogCopy.keepStopped).disabled, false);
  assert.equal(button(h.fixture.root, recoveryDialogCopy.revokeKey).disabled, false);
  resume.click();
  assert.equal(h.popups.length, 0, 'no ceremony starts while the barrier is pending');
  assert.equal(socket.sent.filter((record: BrowserRecord) => record.t === 'ctl.recover').length, 0);

  // The barrier completes: the hint re-enables the recovery controls (the server still decides).
  socket.emit(connState(recoveryRequired, {
    control: 'recovery-required', recoveryAvailable: true, brokerFencePending: false, stateGeneration: '42',
  }));
  banner = h.fixture.root.querySelector<HTMLElement>('.remote-latch-banner')!;
  assert.equal(banner.hidden, false, 'the latch banner is still up');
  assert.equal(banner.textContent!.includes('previous server'), false, 'the barrier state cleared');
  assert.equal(button(h.fixture.root, recoveryButtonLabels['resume-after-unclean']).disabled, false);
});

// Drives a recovery ceremony to its execution phase: latch -> click -> challenge -> ready -> done.
async function driveRecoveryToExecution(h: ReturnType<typeof harness>, op: 'resume-after-unclean' | 'reactivate' | 'unquarantine') {
  const socket = h.fixture.sockets[0];
  const latch = op === 'unquarantine' ? quarantined : op === 'reactivate' ? killed : recoveryRequired;
  socket.emit(connState(latch));
  button(h.fixture.root, recoveryButtonLabels[op]).click();
  assert.equal(h.popups.length, 1, 'fresh blank popup opened synchronously by the recovery click');
  socket.emit(recoverState(op));
  sendReady(h.fixture, h.popups[0]);
  assert.equal(h.popups[0].posted.length, 1, 'ticket handed to the popup');
  h.bus.done();
  await flush();
  await flush();
  return socket;
}

test('should poll the recovery endpoint on 202 step-up-pending with the same challenge until it succeeds', async (t) => {
  const h = harness({
    reactivateSequence: [
      { status: 202, body: { code: 'step-up-pending', retryAfterMs: 2_000 } },
      { status: 202, body: { code: 'step-up-pending', retryAfterMs: 2_000 } },
      { status: 200, body: { control: 'active', latches: [], stateGeneration: '43' } },
    ],
  });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });

  // Recovery without any prior proof or grant: initiation needed none.
  await driveRecoveryToExecution(h, 'resume-after-unclean');
  let calls = h.calls.filter((call) => call.url === '/api/v1/reactivate');
  assert.equal(calls.length, 1, 'first execution attempt');
  assert.deepEqual(calls[0].body, { recoveryChallengeId }, 'only the challenge id crosses the request');
  assert.match(h.fixture.root.textContent!, /Checking your passkey/, '202 is rendered as non-terminal pending');

  h.scheduler.advance(2_000);
  await flush();
  await flush();
  calls = h.calls.filter((call) => call.url === '/api/v1/reactivate');
  assert.equal(calls.length, 2, 'the same challenge is polled again after retryAfterMs');
  assert.deepEqual(calls[1].body, { recoveryChallengeId });

  h.scheduler.advance(2_000);
  await flush();
  await flush();
  calls = h.calls.filter((call) => call.url === '/api/v1/reactivate');
  assert.equal(calls.length, 3, 'polling continues while pending');
  assert.match(h.fixture.root.textContent!, /Unlocked/);
  // Recovery success never re-enables control: no acquire was sent on the socket.
  assert.equal(h.fixture.sockets[0].sent.filter((record: BrowserRecord) => record.t === 'term.ctl').length, 0);
});

test('should stop polling the recovery endpoint on a terminal refusal', async (t) => {
  const h = harness({
    reactivateSequence: [
      { status: 202, body: { code: 'step-up-pending', retryAfterMs: 2_000 } },
      { status: 409, body: { code: 'refused-state-changed' } },
    ],
  });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });

  await driveRecoveryToExecution(h, 'reactivate');
  h.scheduler.advance(2_000);
  await flush();
  await flush();
  let calls = h.calls.filter((call) => call.url === '/api/v1/reactivate');
  assert.equal(calls.length, 2, 'the terminal refusal was polled once more');
  assert.match(h.fixture.root.textContent!, new RegExp(messages['recover.refused-state-changed'].en.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  h.scheduler.advance(30_000);
  await flush();
  calls = h.calls.filter((call) => call.url === '/api/v1/reactivate');
  assert.equal(calls.length, 2, 'a terminal refusal stops the polling; a new attempt needs a user action');
  // Nothing was re-enabled: no grant, no acquire.
  assert.equal(h.fixture.sockets[0].sent.filter((record: BrowserRecord) => record.t === 'term.ctl').length, 0);
});

test('should stop polling the recovery endpoint when the connection turns restrictive', async (t) => {
  const h = harness({
    reactivateSequence: [{ status: 202, body: { code: 'step-up-pending', retryAfterMs: 2_000 } }],
  });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];

  await driveRecoveryToExecution(h, 'resume-after-unclean');
  assert.equal(h.calls.filter((call) => call.url === '/api/v1/reactivate').length, 1);

  // A restrictive transition on the same connection cancels the pending poll.
  socket.emit(connState(killed, { control: 'killed', persisted: false }));
  await flush();
  h.scheduler.advance(30_000);
  await flush();
  await flush();
  assert.equal(h.calls.filter((call) => call.url === '/api/v1/reactivate').length, 1, 'no poll after the connection turned restrictive');
});

test('should survive the done-page self-close after the wake-up and still lift the latch', async (t) => {
  const h = harness({
    reactivateSequence: [
      { status: 202, body: { code: 'step-up-pending', retryAfterMs: 2_000 } },
      { status: 202, body: { code: 'step-up-pending', retryAfterMs: 2_000 } },
      { status: 200, body: { control: 'active', latches: [], stateGeneration: '43' } },
    ],
  });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];

  socket.emit(connState(recoveryRequired));
  button(h.fixture.root, recoveryButtonLabels['resume-after-unclean']).click();
  assert.equal(h.popups.length, 1, 'popup opened by the recovery click itself');
  socket.emit(recoverState('resume-after-unclean'));
  sendReady(h.fixture, h.popups[0]);
  assert.equal(h.popups[0].posted.length, 1, 'the ticket was handed over');

  // The challenge alone starts the execution poll, independent of the wake-up.
  await flush();
  await flush();
  assert.equal(h.calls.filter((call) => call.url === '/api/v1/reactivate').length, 1, 'first execution attempt');
  assert.match(h.fixture.root.textContent!, /Checking your passkey/);

  // The identity-provider round trip finishes: wake-up first, then the done page closes itself.
  h.bus.done();
  await flush();
  await flush();
  assert.equal(h.calls.filter((call) => call.url === '/api/v1/reactivate').length, 2, 'the wake-up accelerates an immediate execution POST');
  h.popups[0].closed = true;
  h.scheduler.advance(500);
  await flush();

  // BLOCKER-2: the close after handoff and wake-up is the expected self-close — the request
  // is kept and polling continues instead of settling `popup-closed`.
  assert.doesNotMatch(h.fixture.root.textContent!, /closed too early/, 'no popup-closed copy after a successful passkey');

  h.scheduler.advance(2_000);
  await flush();
  await flush();
  const calls = h.calls.filter((call) => call.url === '/api/v1/reactivate');
  assert.equal(calls.length, 3, 'polling continued through the close to the 200');
  assert.ok(calls.every((call) => JSON.stringify(call.body) === JSON.stringify({ recoveryChallengeId })),
    'only the challenge id crosses every request');
  assert.match(h.fixture.root.textContent!, /Unlocked/);
  assert.equal(socket.sent.filter((record: BrowserRecord) => record.t === 'term.ctl').length, 0, 'no acquire after a recovery');

  h.scheduler.advance(30_000);
  await flush();
  assert.equal(h.calls.filter((call) => call.url === '/api/v1/reactivate').length, 3, 'the terminal 200 stops the polling');
});

test('should not re-hand a handed-off recovery ticket after the ceremony times out', async (t) => {
  const h = harness({
    reactivateSequence: [
      { status: 202, body: { code: 'step-up-pending', retryAfterMs: 2_000 } },
    ],
  });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];

  socket.emit(connState(recoveryRequired));
  button(h.fixture.root, recoveryButtonLabels['resume-after-unclean']).click();
  assert.equal(h.popups.length, 1);
  // A short-lived recovery challenge: the ceremony is bounded by its expiry.
  socket.emit(recoverState('resume-after-unclean', { expiresAtMs: Date.now() + 1_500 }));
  sendReady(h.fixture, h.popups[0]);
  assert.equal(h.popups[0].posted.length, 1, 'the ticket was handed over');
  await flush();
  await flush();
  assert.equal(h.calls.filter((call) => call.url === '/api/v1/reactivate').length, 1);

  // The proof never arrives: the timeout settles, and the possibly-spent ticket is dropped.
  h.scheduler.advance(2_000);
  await flush();
  await flush();
  assert.match(h.fixture.root.textContent!, /Passkey confirmation timed out/);
  const fallback = h.fixture.root.querySelectorAll('button');
  assert.ok(![...fallback].some((item) => item.textContent === messages['stepUp.continue'].en && !item.hidden),
    'MAJOR-1: no second gesture re-hands the handed-off ticket');
  assert.equal(socket.sent.filter((record: BrowserRecord) => record.t === 'term.ctl').length, 0, 'recovery never sends an acquire');
});

test('should post keep-stopped and revoke-key from the recovery-required dialog', async (t) => {
  const h = harness();
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];
  socket.emit(connState(recoveryRequired));

  button(h.fixture.root, recoveryDialogCopy.keepStopped).click();
  await flush();
  await flush();
  let killCalls = h.calls.filter((call) => call.url === '/api/v1/kill');
  assert.equal(killCalls.length, 1);
  assert.deepEqual(killCalls[0].body, { revokeKey: false });

  socket.emit(connState(recoveryRequired));
  button(h.fixture.root, recoveryDialogCopy.revokeKey).click();
  await flush();
  assert.equal(h.calls.filter((call) => call.url === '/api/v1/kill').length, 1, 'the first tap only asks');
  button(h.fixture.root, messages['stop.confirmRevoke'].en).click();
  await flush();
  await flush();
  killCalls = h.calls.filter((call) => call.url === '/api/v1/kill');
  assert.equal(killCalls.length, 2);
  assert.deepEqual(killCalls[1].body, { revokeKey: true });
});

test('should ask before it revokes, say what it does, and carry no choice to the next review', async (t) => {
  const h = harness();
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const { root, window, sockets: [socket] } = h.fixture;
  const stops = () => h.calls.filter((call) => call.url === '/api/v1/kill').map((call) => call.body);
  const review = (label: string) => root.querySelector<HTMLElement>(`[role="group"][aria-label="${label}"]`);
  const page = root.querySelector('st-chat-code-workspace')!;
  socket.emit(connState(recoveryRequired));

  // From the recovery card: the review says that the keys are lost, and has no box to tick.
  button(root, recoveryDialogCopy.revokeKey).click();
  assert.deepEqual(stops(), [], 'the first tap only asks');
  assert.ok(root.textContent!.includes(messages['lock.keepStoppedHelp'].en), 'the direct stop says its effect beside it');
  const revocation = messages['stop.revokeEffect'].en;
  const revoke = review(messages['stop.confirmRevoke'].en)!;
  assert.equal(revoke.hidden, false);
  assert.ok(revoke.textContent!.includes(revocation));
  same(revoke.querySelector('input'), null);
  assert.equal(window.document.activeElement?.textContent, messages['stop.cancel'].en, 'Enter cancels');
  assert.ok(page.closest('[inert]'), 'the terminal and the chat receive no key');
  [...revoke.querySelectorAll('button')].at(-1)!.click();
  assert.equal(revoke.hidden, true);
  same(page.closest('[inert]'), null);

  // From the header: the box starts empty, and changes the text and the button.
  button(root, 'Stop all').click();
  const stop = review('Confirm stop all')!;
  const box = stop.querySelector('input')!;
  assert.equal(box.checked, false);
  assert.equal(stop.textContent!.includes(revocation), false);
  box.checked = true;
  box.dispatchEvent(new window.Event('change') as unknown as Event);
  assert.ok(stop.textContent!.includes(revocation));
  assert.equal(stop.getAttribute('aria-label'), messages['stop.confirmRevoke'].en);

  // A lost connection closes it. The next review starts from nothing, and an old button is dead.
  const old = [...stop.querySelectorAll('button')][0];
  socket.handlers.close({ code: 1006 });
  assert.deepEqual([stop.hidden, page.closest('[inert]')], [true, null]);
  old.click();
  button(root, 'Stop all').click();
  assert.deepEqual([box.checked, stop.getAttribute('aria-label')], [false, 'Confirm stop all']);
  assert.deepEqual(stops(), [], 'nothing is sent on opening, changing, closing or an old button');
  button(root, 'Confirm stop all').click();
  await flush();
  assert.deepEqual(stops(), [{ revokeKey: false }]);
});

test('should never say that a stop failed when it may have worked, nor keep it for later', async (t) => {
  for (const [killResponse, text] of [[{ status: 503 }, 'stop.unconfirmed'], [{ status: 401 }, 'stop.signedOut']] as const) {
    const h = harness({ killResponse });
    const shell = await mountShell(h);
    t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
    button(h.fixture.root, 'Stop all').click();
    button(h.fixture.root, 'Confirm stop all').click();
    await flush();
    assert.ok(h.fixture.root.textContent!.includes(messages[text].en), text);
    await flush();
    assert.equal(h.calls.filter((call) => call.url === '/api/v1/kill').length, 1, 'it is not sent again by itself');
    assert.equal(held(button(h.fixture.root, 'Stop all')), false);
  }
});

test('should lift the latch when the terminal 200 body is bound to the fetch signal', async (t) => {
  // R2-MAJOR-1: the platform rejects a body read after its signal aborts. The terminal
  // body must be read before `finishRecovery` aborts the signal — this fake binds the
  // body to `init.signal` so the old abort-first ordering fails here instead of passing.
  const h = harness({ signalAwareBodies: true });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];

  socket.emit(connState(recoveryRequired));
  button(h.fixture.root, recoveryButtonLabels['resume-after-unclean']).click();
  socket.emit(recoverState('resume-after-unclean'));
  sendReady(h.fixture, h.popups[0]);
  await flush();
  await flush();

  assert.equal(h.calls.filter((call) => call.url === '/api/v1/reactivate').length, 1);
  assert.match(h.fixture.root.textContent!, /Unlocked/,
    'the 200 read before the abort lifts the latch instead of reporting failure');
  assert.equal(socket.sent.filter((record: BrowserRecord) => record.t === 'term.ctl').length, 0);
});

test('should keep asking for the proof when the popup reads as closed after the handoff', async (t) => {
  // The provider's `Cross-Origin-Opener-Policy` cuts the popup from this page: it reads as
  // closed while the person confirms, and the page must still unlock afterwards.
  const pending = { status: 202, body: { code: 'step-up-pending', retryAfterMs: 2_000 } };
  const h = harness({
    reactivateSequence: [pending, pending, { status: 200, body: { control: 'active', latches: [], stateGeneration: '43' } }],
  });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];
  const card = h.fixture.root.querySelector<HTMLElement>('.remote-latch-banner')!;

  socket.emit(connState(recoveryRequired));
  button(h.fixture.root, recoveryButtonLabels['resume-after-unclean']).click();
  socket.emit(recoverState('resume-after-unclean'));
  sendReady(h.fixture, h.popups[0]);
  await flush();
  await flush();
  h.popups[0].closed = true;
  for (let elapsed = 0; elapsed < 4_000; elapsed += 1_000) {
    assert.equal(card.hidden, false, 'locked until the proof is accepted');
    h.scheduler.advance(1_000);
    await flush();
    await flush();
  }
  assert.equal(h.calls.filter((call) => call.url === '/api/v1/reactivate').length, 3);
  assert.match(h.fixture.root.textContent!, /Unlocked/);
  assert.equal(card.hidden, true, 'the lock and its button are gone without a reload');
});

// Holds the answer of the recovery endpoint, so that a state can land while it is in flight.
async function heldRecovery(t: TestContext, before: readonly string[], generation: string | null, answer: unknown) {
  const h = harness({ reactivateResponse: { status: 200, body: answer } });
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const fetchImpl = h.fetchImpl;
  h.fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const res = await fetchImpl(input, init);
    if (input === '/api/v1/reactivate') await held;
    return res;
  }) as typeof fetch;
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];
  socket.emit(connState(before, { stateGeneration: generation }));
  button(h.fixture.root, recoveryButtonLabels['resume-after-unclean']).click();
  socket.emit(recoverState('resume-after-unclean'));
  sendReady(h.fixture, h.popups[0]);
  await flush();
  await flush();
  assert.equal(h.calls.filter((call) => call.url === '/api/v1/reactivate').length, 1, 'the answer is in flight');
  return {
    socket, text: () => h.fixture.root.textContent!,
    card: h.fixture.root.querySelector<HTMLElement>('.remote-latch-banner')!,
    async answer() { release(); await flush(); await flush(); },
  };
}

test('should keep a new lock that lands while the recovery answer is in flight', async (t) => {
  for (const generation of [null, '44']) {
    const page = await heldRecovery(t, recoveryRequired, '42', { control: 'active', latches: [], stateGeneration: '43' });
    page.socket.emit(connState(killed, { stateGeneration: generation }));
    await page.answer();
    assert.equal(page.card.hidden, false, `generation ${generation}: the new lock stays`);
    assert.ok(page.card.textContent!.includes(recoveryButtonLabels.reactivate));
    assert.doesNotMatch(page.text(), /Unlocked/);
  }
});

test('should not replace the locks on screen by an answer that is not proven newer', async (t) => {
  // The state shown, then the generation of the answer: unknown on either side, or older.
  for (const [shown, answered] of [[null, '43'], ['42', null], ['44', '43']]) {
    const page = await heldRecovery(t, ['killed', 'recovery-required'], shown,
      { control: 'active', latches: [], stateGeneration: answered });
    page.socket.emit(connState(killed, { stateGeneration: shown }));
    await page.answer();
    assert.equal(page.card.hidden, false, `${shown} then ${answered}: the lock stays`);
    assert.match(page.text(), /Restart lock cleared\. The stop remains\./);
    page.socket.emit(connState(noLatches, { mode: 'full', stateGeneration: '45' }));
    assert.equal(page.card.hidden, true);
    assert.match(page.text(), /Unlocked/, 'the text follows the locks on screen');
  }
});

test('should name the lock that remains when the state of our own success arrives before its answer', async (t) => {
  const h = harness({ reactivateSequence: [
    { status: 202, body: { code: 'step-up-pending', retryAfterMs: 2_000 } },
    { status: 200, body: { control: 'quarantined', latches: ['quarantined'], stateGeneration: '43' } },
  ] });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];
  socket.emit(connState(['quarantined', 'recovery-required']));
  button(h.fixture.root, recoveryButtonLabels['resume-after-unclean']).click();
  socket.emit(recoverState('resume-after-unclean'));
  sendReady(h.fixture, h.popups[0]);
  await flush();
  await flush();
  socket.emit(connState(quarantined));
  h.scheduler.advance(2_000);
  await flush();
  await flush();
  assert.match(h.fixture.root.textContent!, /Restart lock cleared\. Quarantine remains\./);
  assert.equal(h.fixture.root.querySelector<HTMLElement>('.remote-latch-banner')!.hidden, false, 'the other lock still shows');
});

test('should report a connection renewed during the confirmation instead of waiting on a dead challenge', async (t) => {
  const h = harness({ reactivateResponse: { status: 202, body: { code: 'step-up-pending', retryAfterMs: 2_000 } } });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];
  socket.emit(connState(recoveryRequired));
  button(h.fixture.root, recoveryButtonLabels['resume-after-unclean']).click();
  socket.emit(recoverState('resume-after-unclean'));
  sendReady(h.fixture, h.popups[0]);
  await flush();
  await flush();
  socket.handlers.close({ code: 1006 });
  await flush();
  assert.match(h.fixture.root.textContent!, /connection changed/);
  h.scheduler.advance(30_000);
  await flush();
  assert.equal(h.calls.filter((call) => call.url === '/api/v1/reactivate').length, 1, 'the dead challenge is not asked again');
});

test('should offer to start over when the user closes the popup after the handoff with no wake-up', async (t) => {
  // R2-MAJOR-2 (recovery twin): closing the popup before the passkey completes must not
  // pin the ceremony until expiry: the lock's own button starts a fresh one.
  const h = harness({ reactivateResponse: { status: 202, body: { code: 'step-up-pending', retryAfterMs: 2_000 } } });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];
  const esc = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

  socket.emit(connState(recoveryRequired));
  button(h.fixture.root, recoveryButtonLabels['resume-after-unclean']).click();
  assert.equal(h.popups.length, 1);
  socket.emit(recoverState('resume-after-unclean'));
  sendReady(h.fixture, h.popups[0]);
  assert.equal(h.popups[0].posted.length, 1, 'the ticket was handed over');

  // No wake-up: the person closed the popup (back gesture, wrong account, cold feet).
  h.popups[0].closed = true;
  h.scheduler.advance(1_000);
  await flush();
  await flush();
  assert.match(h.fixture.root.textContent!, new RegExp(esc(messages['stepUp.detached'].en)),
    'the close after handoff with no wake-up is reported');

  button(h.fixture.root, recoveryButtonLabels['resume-after-unclean']).click();
  assert.equal(h.popups.length, 2, 'a fresh recovery starts over');
  assert.equal(socket.sent.filter((record: BrowserRecord) => record.t === 'ctl.recover').length, 2,
    'a fresh challenge is minted for the retry');
});

test('should release a recovery whose popup closed after another tab\'s wake-up and no proof', async (t) => {
  // The recovery twin of the acquire case in `step-up-connection.test.ts`: the
  // wake-up came from another tab, and the endpoint still holds no proof.
  const h = harness({ reactivateResponse: { status: 202, body: { code: 'step-up-pending', retryAfterMs: 2_000 } } });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];
  const attempts = () => h.calls.filter((call) => call.url === '/api/v1/reactivate').length;
  const poll = async () => { h.scheduler.advance(2_000); await flush(); await flush(); };

  socket.emit(connState(recoveryRequired));
  button(h.fixture.root, recoveryButtonLabels['resume-after-unclean']).click();
  socket.emit(recoverState('resume-after-unclean'));
  sendReady(h.fixture, h.popups[0]);
  h.bus.done();
  await flush();
  await flush();
  await poll();
  h.popups[0].closed = true;
  await poll();
  assert.doesNotMatch(h.fixture.root.textContent!, /No window\?/, 'this answer may predate the close');
  await poll();
  assert.match(h.fixture.root.textContent!, /No window\?/, 'the endpoint holds no proof for a closed popup');

  button(h.fixture.root, recoveryButtonLabels['resume-after-unclean']).click();
  assert.equal(h.popups.length, 2, 'the tab can start over');
  const replaced = attempts();
  await poll();
  assert.equal(attempts(), replaced, 'the replaced recovery polls nothing');
});

test('should pace the recovery poll on retryAfterMs instead of the 2 s acquire tick', async (t) => {
  // R2-MINOR-1: the endpoint answers 202 with `retryAfterMs: 30_000`. The 2 s retry tick
  // is acquire-only and must not POST; only the scheduled poll — or a genuine wake-up —
  // fires the next execution.
  const h = harness({
    reactivateSequence: [
      { status: 202, body: { code: 'step-up-pending', retryAfterMs: 30_000 } },
      { status: 200, body: { control: 'active', latches: [], stateGeneration: '43' } },
    ],
  });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];
  const reactivateCalls = () => h.calls.filter((call) => call.url === '/api/v1/reactivate');

  socket.emit(connState(recoveryRequired));
  button(h.fixture.root, recoveryButtonLabels['resume-after-unclean']).click();
  socket.emit(recoverState('resume-after-unclean'));
  sendReady(h.fixture, h.popups[0]);
  await flush();
  await flush();
  assert.equal(reactivateCalls().length, 1, 'first execution attempt');
  assert.match(h.fixture.root.textContent!, /Checking your passkey/);

  // No wake-up anywhere in this test: the ticks must stay quiet for the whole window.
  h.scheduler.advance(2_000);
  await flush();
  await flush();
  assert.equal(reactivateCalls().length, 1, 'no POST on the 2 s tick while retryAfterMs runs');
  h.scheduler.advance(2_000);
  await flush();
  await flush();
  assert.equal(reactivateCalls().length, 1, 'still no POST on the next tick');

  // A genuine wake-up accelerates one immediate execution POST.
  h.bus.done();
  await flush();
  await flush();
  assert.equal(reactivateCalls().length, 2, 'the wake-up fires one immediate execution');
  assert.match(h.fixture.root.textContent!, /Unlocked/);
});

test('should run a second recovery poll to 200 after a timed-out first one, with no wake-up', async (t) => {
  // R2-MINOR-2: ceremony endings must reset the poll chain, or the next attempt's own
  // poll never starts. No wake-up anywhere: both attempts poll on their own schedule.
  const h = harness({
    reactivateSequence: [
      { status: 202, body: { code: 'step-up-pending', retryAfterMs: 5_000 } },
      { status: 200, body: { control: 'active', latches: [], stateGeneration: '43' } },
    ],
  });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];
  const reactivateCalls = () => h.calls.filter((call) => call.url === '/api/v1/reactivate');

  socket.emit(connState(recoveryRequired));
  button(h.fixture.root, recoveryButtonLabels['resume-after-unclean']).click();
  assert.equal(h.popups.length, 1);
  // A short-lived first challenge: the ceremony is bounded by its expiry.
  socket.emit(recoverState('resume-after-unclean', { expiresAtMs: Date.now() + 1_500 }));
  sendReady(h.fixture, h.popups[0]);
  await flush();
  await flush();
  assert.equal(reactivateCalls().length, 1, 'the first attempt polls once, then waits');
  assert.match(h.fixture.root.textContent!, /Checking your passkey/);

  // The proof never arrives: the timeout settles and must release the poll chain.
  h.scheduler.advance(2_000);
  await flush();
  await flush();
  assert.match(h.fixture.root.textContent!, /Passkey confirmation timed out/);
  assert.equal(reactivateCalls().length, 1, 'no stray poll after the timeout');

  // The operator retries: the second attempt's own poll reaches the 200 on its own.
  button(h.fixture.root, recoveryButtonLabels['resume-after-unclean']).click();
  assert.equal(h.popups.length, 2, 'a fresh popup for the second attempt');
  socket.emit(recoverState('resume-after-unclean'));
  sendReady(h.fixture, h.popups[1]);
  assert.equal(h.popups[1].posted.length, 1, 'the fresh ticket was handed over');
  await flush();
  await flush();
  assert.equal(reactivateCalls().length, 2, 'the second attempt polls on its own, with no wake-up');
  assert.deepEqual(reactivateCalls()[1].body, { recoveryChallengeId },
    'only the challenge id crosses the request');
  assert.match(h.fixture.root.textContent!, /Unlocked/);
  assert.equal(socket.sent.filter((record: BrowserRecord) => record.t === 'term.ctl').length, 0,
    'recovery never sends an acquire');
});
