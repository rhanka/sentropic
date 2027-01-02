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

const reopenCopy = [messages['recover.reactivate.explain'].en, messages['recover.reactivate.short'].en];
const leaveCopy = [messages['recover.unquarantine.explain'].en, messages['recover.unquarantine.short'].en];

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
  /** The number of a stop, as the header says it. */
  key?: string;
}

/** The whole confirmation of a stop. The harness adds the number of the stop that it answers. */
const stopped = { ok: true, fenced: true, persisted: true, enforced: true, stateGeneration: '7' };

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
  killResponse?: { status: number; body?: object };
  killSequence?: { status: number; body?: object }[];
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
    'POST /api/v1/kill': options.killSequence ?? options.killResponse ?? { status: 200, body: stopped },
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
    const key = new Headers(init?.headers).get('idempotency-key') ?? undefined;
    calls.push({ url, method, body, ...(key && { key }) });
    if (url === '/auth/session' && method === 'GET') {
      return new Response(JSON.stringify(sessionOk), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    const route = routes[`${method} ${url}`];
    if (!route) return new Response(null, { status: 404 });
    // A sequence is consumed one response per call; the last one repeats.
    const next = Array.isArray(route) ? (route.length > 1 ? route.shift()! : route[0]) : route;
    const said = key && next.body ? { orderId: key, ...next.body } : next.body;
    const res = new Response(said === undefined ? null : JSON.stringify(said), {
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

/** The stops that reached the site, in order. */
const stopsOf = (h: ReturnType<typeof harness>) => h.calls.filter((call) => call.url === '/api/v1/kill');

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
  assert.deepEqual(told(root), [done, ...reopenCopy]);
  // The site makes sure of its place: it would refuse the passkey, so there is no dead button.
  socket.emit(connState(killed, { lastStop, brokerFencePending: true }));
  assert.deepEqual(told(root), [done, messages['terminal.resuming'].en]);
  socket.emit(connState(killed));
  assert.deepEqual(told(root), ['You stopped everything', ...reopenCopy], 'without its hour');

  // The site says its state again every two seconds: the button under the finger stays the same one.
  const lift = button(root, recoveryButtonLabels.reactivate);
  lift.focus();
  socket.emit(connState(killed));
  same(h.fixture.window.document.activeElement as unknown as Node, lift);
  socket.emit(connState([], { mode: 'full' }));
  assert.deepEqual(told(root), []);
});

test('should stop the site without its keys, and show what the site answered until its state says it', async (t) => {
  const h = harness({
    killSequence: [
      { status: 503, body: { ...stopped, ok: false, persisted: false, code: 'stop-pending', stateGeneration: '9007199254740993' } },
      { status: 200, body: { ...stopped, stateGeneration: '9007199254740994' } },
    ],
  });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const { root, sockets } = h.fixture;

  button(root, messages['account.menu'].en).click();
  button(root, 'Stop all').click();
  const panel = root.querySelector<HTMLElement>('[role="group"][aria-label="Disconnect Remote"]')!;
  assert.equal(panel.hidden, false);
  // Without its keys the site would open for no passkey, and only a new installation would bring it back.
  assert.equal(panel.querySelector('input, label'), null, 'nothing offers to revoke the keys');
  assert.deepEqual([...panel.children].map((node) => node.textContent), [messages['stop.remote'].en, messages['stop.explain'].en, 'Confirm', 'Cancel']);
  assert.ok(button(panel, 'Confirm').classList.contains('st-button--danger'));
  button(root, 'Confirm').click();
  const writing = [messages['stop.writing'].en];
  assert.deepEqual(told(root), writing, 'said at once');
  await flush();
  await flush();
  const [{ key: orderId, body }] = stopsOf(h);
  assert.deepEqual(body, { orderId, revokeKey: false });

  assert.deepEqual(told(root), writing);
  assert.doesNotMatch(root.textContent!, /confirm(ed)? this|did not confirm|900719925474099/);
  sockets[0].emit(connState([], { mode: 'full' }));
  assert.deepEqual(told(root), writing, 'a state sent before the stop does not hide it');
  sockets[0].handlers.close({ code: 1006 });
  await flush();
  assert.deepEqual(told(root), writing);

  // On the next link the same stop leaves first. Its answer is enough to say that it is done.
  h.scheduler.advance(1_000);
  sockets[1].ready();
  await flush();
  assert.deepEqual(stopsOf(h).map(({ key }) => key), [orderId, orderId]);
  assert.deepEqual(told(root), ['You stopped everything']);
  sockets[1].emit(connState([], { mode: 'full' }));
  assert.deepEqual(told(root), ['You stopped everything'], 'nor does it hide one that is done');
  sockets[1].emit(connState(killed, { orderId }));
  assert.deepEqual(told(root), ['You stopped everything', ...reopenCopy]);
  // Lifted from another screen while this one was cut: the next connection says that nothing is stopped any more.
  sockets[1].handlers.close({ code: 1006 });
  h.scheduler.advance(1_000);
  sockets[2].ready();
  sockets[2].emit(connState([], { mode: 'full' }));
  assert.deepEqual(told(root), []);
});

test('should go on with a stop whose answer confirms nothing', async (t) => {
  const h = harness({ killResponse: { status: 200, body: { ...stopped, enforced: false } } });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const { root, sockets: [socket] } = h.fixture;

  button(root, messages['account.menu'].en).click();
  button(root, 'Stop all').click();
  button(root, 'Confirm').click();
  await flush();
  await flush();
  const [{ key: orderId }] = stopsOf(h);
  const writing = [messages['stop.writing'].en];
  assert.deepEqual(told(root), writing, 'nothing is said to be stopped');
  assert.ok(root.textContent!.includes(messages['stop.noAnswer'].en));
  // A tap does not wait for the next try, and it is still the same stop.
  button(root, messages['account.menu'].en).click();
  button(root, 'Stop all').click();
  await flush();
  assert.deepEqual(stopsOf(h).map(({ key }) => key), [orderId, orderId]);
  // The site is stopped by another screen: the doubt leaves, and this stop is not written yet.
  socket.emit(connState(killed, { orderId: 'the-stop-of-another-screen' }));
  assert.equal(root.textContent!.includes(messages['stop.noAnswer'].en), false);
  assert.deepEqual(told(root), writing);
  socket.emit(connState(killed, { orderId }));
  assert.deepEqual(told(root), ['You stopped everything'], 'the site says that it has written this one');
});

test('should stop again after a stop and a recovery, without a reload', async (t) => {
  const h = harness();
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const { root, sockets: [socket] } = h.fixture;
  const stops = () => h.calls.filter((call) => call.url === '/api/v1/kill').length;
  const stop = async () => {
    button(root, messages['account.menu'].en).click();
    button(root, 'Stop all').click();
    button(root, 'Confirm').click();
    assert.equal(held(button(root, 'Stop all')), true, 'one request at a time');
    assert.deepEqual(told(root), [messages['stop.writing'].en], 'its progress is on screen');
    await flush();
    await flush();
  };

  await stop();
  assert.deepEqual(told(root), ['You stopped everything']);
  socket.emit(connState(killed));
  button(root, recoveryButtonLabels.reactivate).click();
  socket.emit(recoverState('reactivate'));
  sendReady(h.fixture, h.popups[0]);
  await flush();
  await flush();
  assert.match(root.textContent!, /Stop lifted\./);
  assert.deepEqual(told(root), [], 'the card leaves with the stop');
  socket.emit(connState(noLatches, { mode: 'full', stateGeneration: '43' }));
  assert.match(root.textContent!, /Remote is open again/);

  assert.equal(held(button(root, 'Stop all')), false);
  await stop();
  assert.equal(stops(), 2, 'the second stop reaches the server');
  assert.notEqual(stopsOf(h)[0].key, stopsOf(h)[1].key, 'it is another one');
  assert.deepEqual(told(root), ['You stopped everything']);
  // What was opened is closed again: nothing says the contrary.
  socket.emit(connState(killed, { stateGeneration: '44' }));
  assert.equal(root.querySelector<HTMLElement>('.st-alert')!.hidden, true);
});

test('should send one stop at a time, and lift nothing, until its answer is read', async (t) => {
  let release = () => {};
  const h = harness({ killBody: () => new Promise((resolve) => { release = resolve; }) });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const { root, sockets: [socket] } = h.fixture;
  const press = (node: HTMLElement) => node.dispatchEvent(new h.fixture.window.Event('click') as unknown as Event);
  const review = root.querySelector<HTMLElement>('[role="group"][aria-label="Disconnect Remote"]')!;
  socket.emit(connState(killed));
  const lift = button(root, recoveryButtonLabels.reactivate);

  const stopAll = button(root, 'Stop all');
  button(root, messages['account.menu'].en).click();
  stopAll.click();
  // The events are sent to the nodes themselves: a disabled button is not the only guard.
  press(button(root, 'Confirm'));
  press(button(root, 'Confirm'));
  await flush();
  assert.equal(stopsOf(h).length, 1, 'the first tap alone reaches the server');
  assert.equal(review.hidden, true);
  assert.equal(held(stopAll), true, 'the answer is not read yet');
  // The stop of the bar is never disabled: pressed again, it opens no second review.
  assert.equal(stopAll.disabled, false);
  press(stopAll);
  assert.equal(review.hidden, true);
  // No passkey window opens while the stop is sent: the two answers would contradict each other.
  press(lift);
  assert.equal(h.popups.length, 0);

  // The state comes again while the answer is read: it offers no passkey either.
  const writing = messages['stop.writing'].en;
  assert.deepEqual(told(root), [writing]);
  socket.emit(connState(['killed', 'quarantined']));
  assert.deepEqual(told(root), [writing, messages['lock.quarantined'].en]);
  release();
  await flush();
  assert.equal(held(stopAll), false);
  assert.equal(button(root, recoveryButtonLabels.reactivate).disabled, false);
  button(root, messages['account.menu'].en).click();
  stopAll.click();
  button(root, 'Confirm').click();
  await flush();
  assert.equal(stopsOf(h).length, 2);

  // The lock lifts before the second answer is read: this answer is older than the page.
  socket.emit(connState([], { mode: 'full' }));
  release();
  await flush();
  assert.deepEqual(told(root), []);
  assert.equal(held(stopAll), false);
});

test('should send a stop again when it never answers, and say that everything may not be stopped', async (t) => {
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
    const doubt = () => root.textContent!.includes(messages['stop.noAnswer'].en);
    socket.emit(connState(quarantined));
    const [why, ...lift] = told(root);
    const waits = [messages['stop.writing'].en, why];
    button(root, messages['account.menu'].en).click();
    button(root, 'Stop all').click();
    button(root, 'Confirm').click();
    await flush();
    h.scheduler.advance(9_999);
    assert.deepEqual([told(root), doubt(), signals[0]?.aborted], [waits, false, false], silent);
    h.scheduler.advance(1);
    assert.deepEqual([told(root), doubt(), signals[0]?.aborted], [waits, true, true], `${silent}: nothing is said to be stopped`);

    // The same stop leaves again by itself. The late answer to the first try says nothing for the second.
    h.scheduler.advance(1_999);
    assert.equal(stopsOf(h).length, 1);
    h.scheduler.advance(1);
    await flush();
    const [first, second] = stopsOf(h);
    assert.deepEqual([second.key, second.body], [first.key, first.body], silent);
    releases[0]();
    await flush();
    assert.deepEqual(told(root), waits);
    releases[1]();
    await flush();
    h.scheduler.advance(60_000);
    assert.deepEqual([told(root), doubt()], [['You stopped everything', why, ...lift], false], 'a stop that answered has no limit left');
    assert.equal(stopsOf(h).length, 2);
    assert.equal(held(button(root, 'Stop all')), false);
  }
});

test('should drop the text of a silent stop with the lock, and never the stop itself', async (t) => {
  const h = harness({ killResponse: { status: 502 } });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const { root, sockets: [socket] } = h.fixture;
  const doubt = () => root.textContent!.includes(messages['stop.noAnswer'].en);
  socket.emit(connState(killed));
  button(root, messages['account.menu'].en).click();
  button(root, 'Stop all').click();
  button(root, 'Confirm').click();
  await flush();
  assert.equal(doubt(), true);
  // The lock that lifts is the one of another stop: this one did not reach the site.
  socket.emit(connState([], { mode: 'full' }));
  assert.equal(doubt(), false);
  assert.deepEqual(told(root), [messages['stop.writing'].en]);
  h.scheduler.advance(2_000);
  await flush();
  assert.equal(doubt(), true, 'whatever lock was lifted');
  assert.equal(stopsOf(h).length, 2);
});

test('should show the quarantine with its own copy and the 2FA recovery button, once it is written', async (t) => {
  const h = harness();
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const { root, sockets: [socket] } = h.fixture;
  const why = messages['lock.quarantined'].en;

  socket.emit(connState(quarantined, { persisted: false }));
  assert.deepEqual(told(root), [why], 'the site would refuse the passkey');
  socket.emit(connState(quarantined));
  assert.deepEqual(told(root), [why, ...leaveCopy], 'the 2FA recovery path is explicit');
  socket.emit(connState(['killed', 'quarantined']));
  assert.deepEqual(told(root), ['You stopped everything', ...reopenCopy, why, ...leaveCopy],
    'each lock has its own words and its own passkey');
  socket.emit(connState(noLatches, { mode: 'full', stateGeneration: '43' }));
  assert.deepEqual(told(root), [], 'the card leaves with the last lock');
});

test('should lift a stop with a passkey end to end on the frozen reactivate endpoint, without any acquire', async (t) => {
  // One above the state shown, and equal to it once read as a JSON number.
  const h = harness({ reactivateResponse: { status: 200, body: { control: 'active', latches: [], stateGeneration: '9007199254740994' } } });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];

  socket.emit(connState(killed, { stateGeneration: '9007199254740993' }));
  button(h.fixture.root, recoveryButtonLabels.reactivate).click();
  // The blank popup opened synchronously in the click, before any await...
  assert.equal(h.popups.length, 1, 'popup opened by the click itself');
  assert.equal(h.popups[0].url, 'https://remote.example' + STEP_UP_BLANK_PATH);
  // ...and ctl.recover went out on the live socket with the op.
  const recoverFrames = socket.sent.filter((record: BrowserRecord) => record.t === 'ctl.recover');
  assert.deepEqual(recoverFrames, [{ t: 'ctl.recover', ch: 0, op: 'reactivate' }]);

  socket.emit(recoverState('reactivate'));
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
  const notice = h.fixture.root.querySelector('.st-alert__message')!;
  assert.equal(notice.textContent, 'Stop lifted.');
  // Recovery never restores the previous control grant: no acquire was ever sent.
  assert.equal(socket.sent.filter((record: BrowserRecord) => record.t === 'term.ctl').length, 0, 'no acquire after a recovery');

  assert.deepEqual(told(h.fixture.root), [], 'the newer answer closes the card');
  // The site serves again: only then is Remote open.
  socket.emit(connState(noLatches, { mode: 'full', stateGeneration: '9007199254740994' }));
  assert.deepEqual(told(h.fixture.root), []);
  assert.equal(notice.textContent, messages['recover.done'].en);
  socket.emit(connState(noLatches, { stateGeneration: '9007199254740994' }));
  assert.equal(notice.textContent, 'Stop lifted.', 'and it holds again');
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

test('should clear a pending recovery ceremony when a new lock lands on the connection', async (t) => {
  const h = harness();
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];

  socket.emit(connState(quarantined));
  button(h.fixture.root, recoveryButtonLabels.unquarantine).click();
  assert.equal(h.popups.length, 1);
  socket.emit(recoverState('unquarantine'));
  sendReady(h.fixture, h.popups[0]);
  assert.equal(h.popups[0].posted.length, 1);
  const callsBefore = h.calls.length;

  // A stop lands while the recovery ceremony is pending: it clears ceremony and challenge.
  socket.emit(connState(['killed', 'quarantined'], { persisted: false }));
  await flush();
  assert.equal(h.popups[0].closed, true, 'the new lock closed the recovery popup');
  const notice = h.fixture.root.querySelector('.st-alert__message')!;
  const ended = `Leaving quarantine. ${messages['recover.refused-state-changed'].en}`;
  assert.equal(notice.textContent, ended, 'it names the recovery that it ends');
  // Nothing was being confirmed when the next state lands: there is nothing more to say.
  socket.emit(connState(killed));
  assert.equal(notice.textContent, ended);

  // A late wake-up must not execute the frozen endpoint and must not retry anything.
  h.bus.done();
  await flush();
  await flush();
  assert.equal(h.calls.length, callsBefore, 'no recovery execute after a new lock');
  // r4 (M1/M2): the poll started when the challenge was held — only that POST ran before the stop.
  assert.equal(h.calls.filter((call) => call.url === '/api/v1/quarantine/recover').length, 1, 'only the initiation poll hit the endpoint');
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

  socket.emit(connState(killed));
  button(h.fixture.root, recoveryButtonLabels.reactivate).click();
  assert.equal(h.popups.length, 0, 'window.open returned null');
  assert.match(h.fixture.root.textContent!, new RegExp(esc(messages['stepUp.popupBlocked'].en)));
  const recoverFrames = () => socket.sent.filter((record: BrowserRecord) => record.t === 'ctl.recover');
  assert.equal(recoverFrames().length, 1, 'one challenge request went out');

  // The challenge arrives while no popup is open: it is held, not dropped, and the persistent
  // second-gesture button is offered.
  socket.emit(recoverState('reactivate'));
  const fallback = button(h.fixture.root, messages['stepUp.continue'].en);
  assert.equal(fallback.hidden, false, 'the second gesture is offered while blocked');

  // A conn.state re-render replaces the banner children but must not wipe the fallback button,
  // and a re-emit of the same latched state must not cancel the pending recovery.
  socket.emit(connState(killed));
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

/** The page runs installed: only the standalone display mode answers true, every other query is the window's own. */
function installed(h: ReturnType<typeof harness>, matches = true) {
  const orig = h.fixture.window.matchMedia.bind(h.fixture.window);
  h.fixture.window.matchMedia = ((query: string) => query === '(display-mode: standalone)'
    ? { media: query, matches, addEventListener() {}, removeEventListener() {} } as unknown as MediaQueryList
    : orig(query)) as typeof h.fixture.window.matchMedia;
}

test('should add the browser sentence to a blocked window in the installed app', async (t) => {
  const h = harness({ popupOpens: false });
  installed(h);
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  h.fixture.sockets[0].emit(connState(killed));
  button(h.fixture.root, recoveryButtonLabels.reactivate).click();
  assert.equal(h.popups.length, 0, 'window.open returned null');
  const notice = h.fixture.root.querySelector('.st-alert__message')!.textContent!;
  assert.equal(notice, `Reopening. ${messages['stepUp.popupBlocked'].en} ${messages['stepUp.useBrowser'].en}`);
});

test('should not add the browser sentence to a blocked window in a browser tab', async (t) => {
  const h = harness({ popupOpens: false });
  installed(h, false);
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  h.fixture.sockets[0].emit(connState(killed));
  button(h.fixture.root, recoveryButtonLabels.reactivate).click();
  assert.equal(h.popups.length, 0, 'window.open returned null');
  const notice = h.fixture.root.querySelector('.st-alert__message')!.textContent!;
  assert.equal(notice, `Reopening. ${messages['stepUp.popupBlocked'].en}`);
  assert.equal(notice.includes(messages['stepUp.useBrowser'].en), false);
});

test('should end the wait at once when a recovery is refused, and ignore the answer to anything else', async (t) => {
  const h = harness();
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const { root, sockets: [socket] } = h.fixture;
  const refused = (op: string, reason?: string) => ({ t: 'ctl.recover.state', ch: 0, op, state: 'refused', reason }) as const;
  const resume = () => button(root, recoveryButtonLabels.reactivate).click();
  const waiting = messages['stepUp.inProgress'].en;
  socket.emit(connState(['killed', 'quarantined']));

  // Another action, then the reason of ours: shown at once, and the empty window closes.
  resume();
  socket.emit(refused('unquarantine', 'recovery-unavailable'));
  assert.ok(root.textContent!.includes(waiting));
  assert.equal(h.popups[0].closed, false);
  socket.emit(refused('reactivate', 'recovery-unavailable'));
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
  socket.emit(refused('reactivate', 'refused-state-changed'));
  assert.ok(root.textContent!.includes(waiting));
  socket.emit(recoverState('reactivate'));
  sendReady(h.fixture, h.popups[2]);
  assert.equal(h.popups[2].posted.length, 1);
});

test('should name the action being confirmed, and say when its window never answered', async (t) => {
  const h = harness({ quarantineResponse: { status: 202, body: { code: 'step-up-pending', retryAfterMs: 2_000 } } });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const { root, sockets: [socket] } = h.fixture;
  const notice = () => root.querySelector('.st-alert__message')!.textContent!;
  socket.emit(connState(quarantined));
  button(root, messages['account.menu'].en).click();
  button(root, 'Stop all').click();
  button(root, recoveryButtonLabels.unquarantine).click();
  assert.equal(root.querySelector<HTMLElement>('[role="group"][aria-label="Disconnect Remote"]')!.hidden, true, 'another choice closes the review');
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
  const review = root.querySelector<HTMLElement>('[role="group"][aria-label="Disconnect Remote"]')!;
  const stops = () => h.calls.filter((call) => call.url === '/api/v1/kill').length;
  const unsent = 'The stop was not sent.';

  // The connection turns out to be dead: neither the recovery nor the stop has left.
  socket.emit(connState(quarantined));
  button(root, messages['account.menu'].en).click();
  button(root, 'Stop all').click();
  assert.equal(root.textContent!.includes(unsent), false);
  socket.send = () => false;
  button(root, recoveryButtonLabels.unquarantine).click();
  assert.equal(review.hidden, true);
  assert.ok(root.textContent!.includes(messages['recover.connection-lost'].en));
  assert.ok(root.textContent!.includes(unsent));
  assert.equal(stops(), 0);

  button(root, messages['account.menu'].en).click();
  button(root, 'Stop all').click();
  button(root, 'Confirm').click();
  assert.equal(root.textContent!.includes(unsent), false, 'this one is sent');
  await flush();
  assert.equal(stops(), 1);
  assert.ok(told(root).includes('You stopped everything'));
});

test('should keep the help of a blocked window while the check waits, and offer Continue only with a live ticket', async (t) => {
  const h = harness({ popupOpens: false, reactivateResponse: { status: 202, body: { code: 'step-up-pending', retryAfterMs: 2_000 } } });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const { root, sockets: [socket] } = h.fixture;
  t.mock.timers.enable({ apis: ['Date'], now: 1_900_000_000_000 });
  socket.emit(connState(killed));
  button(root, recoveryButtonLabels.reactivate).click();
  await flush();
  const next = button(root, messages['stepUp.continue'].en);
  assert.equal(next.hidden, true, 'without a ticket it would do nothing');
  socket.emit(recoverState('reactivate'));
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

test('should have no card and no passkey for a site that only holds, whatever holds it', async (t) => {
  const h = harness();
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const { root, sockets: [socket] } = h.fixture;
  // The database is silent, the log is down, or a reason that this page does not know.
  for (const extra of [{ reason: 'broker-generation-unconfirmed', brokerFencePending: true }, { reason: 'audit-unavailable' },
    { reason: 'held', control: 'held', latches: ['held'], persisted: false, recoveryAvailable: true }]) {
    socket.emit(connState(noLatches, extra));
    assert.deepEqual(told(root), [], extra.reason);
    assert.doesNotMatch(root.querySelector('main')!.textContent!, /passkey|lock|server|recover/i, extra.reason);
    assert.ok(root.textContent!.includes(messages['terminal.resuming'].en));
  }
});

// Drives a recovery ceremony to its execution phase: latch -> click -> challenge -> ready -> done.
async function driveRecoveryToExecution(h: ReturnType<typeof harness>, op: 'reactivate' | 'unquarantine') {
  const socket = h.fixture.sockets[0];
  socket.emit(connState(op === 'unquarantine' ? quarantined : killed));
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
  await driveRecoveryToExecution(h, 'reactivate');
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
  assert.match(h.fixture.root.textContent!, /Stop lifted\./);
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

  await driveRecoveryToExecution(h, 'reactivate');
  assert.equal(h.calls.filter((call) => call.url === '/api/v1/reactivate').length, 1);

  // A restrictive transition on the same connection cancels the pending poll.
  socket.emit(connState(['killed', 'quarantined'], { persisted: false }));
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

  socket.emit(connState(killed));
  button(h.fixture.root, recoveryButtonLabels.reactivate).click();
  assert.equal(h.popups.length, 1, 'popup opened by the recovery click itself');
  socket.emit(recoverState('reactivate'));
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
  assert.match(h.fixture.root.textContent!, /Stop lifted\./);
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

  socket.emit(connState(killed));
  button(h.fixture.root, recoveryButtonLabels.reactivate).click();
  assert.equal(h.popups.length, 1);
  // A short-lived recovery challenge: the ceremony is bounded by its expiry.
  socket.emit(recoverState('reactivate', { expiresAtMs: Date.now() + 1_500 }));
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

test('should ask before it stops, and send nothing on opening, closing or an old button', async (t) => {
  const h = harness();
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const { root, window, sockets: [socket] } = h.fixture;
  const page = root.querySelector('st-chat-code-workspace')!;

  button(root, messages['account.menu'].en).click();
  button(root, 'Stop all').click();
  const stop = root.querySelector<HTMLElement>('[role="group"][aria-label="Disconnect Remote"]')!;
  assert.equal(window.document.activeElement?.textContent, messages['confirmation.cancel'].en, 'Enter cancels');
  assert.ok(page.closest('[inert]'), 'the terminal and the chat receive no key');
  [...stop.querySelectorAll('button')].at(-1)!.click();
  assert.deepEqual([stop.hidden, page.closest('[inert]')], [true, null]);
  button(root, messages['account.menu'].en).click();
  button(root, 'Stop all').click();

  // A lost connection closes it, and an old button is dead.
  const old = [...stop.querySelectorAll('button')][0];
  socket.handlers.close({ code: 1006 });
  assert.deepEqual([stop.hidden, page.closest('[inert]')], [true, null]);
  old.click();
  button(root, messages['account.menu'].en).click();
  button(root, 'Stop all').click();
  assert.equal(stop.querySelector('p')!.textContent, messages['stop.explain'].en);
  assert.deepEqual(stopsOf(h), []);
  button(root, 'Confirm').click();
  await flush();
  assert.equal(stopsOf(h).length, 1);
});

test('should lift the latch when the terminal 200 body is bound to the fetch signal', async (t) => {
  // R2-MAJOR-1: the platform rejects a body read after its signal aborts. The terminal
  // body must be read before `finishRecovery` aborts the signal — this fake binds the
  // body to `init.signal` so the old abort-first ordering fails here instead of passing.
  const h = harness({ signalAwareBodies: true });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];

  socket.emit(connState(killed));
  button(h.fixture.root, recoveryButtonLabels.reactivate).click();
  socket.emit(recoverState('reactivate'));
  sendReady(h.fixture, h.popups[0]);
  await flush();
  await flush();

  assert.equal(h.calls.filter((call) => call.url === '/api/v1/reactivate').length, 1);
  assert.match(h.fixture.root.textContent!, /Stop lifted\./,
    'the 200 read before the abort lifts the latch instead of reporting failure');
  assert.equal(socket.sent.filter((record: BrowserRecord) => record.t === 'term.ctl').length, 0);
});

test('should keep asking for the proof when the popup reads as closed after the handoff', async (t) => {
  // The provider's `Cross-Origin-Opener-Policy` cuts the popup from this page: it reads as
  // closed while the person confirms, and the page must still open again afterwards.
  const pending = { status: 202, body: { code: 'step-up-pending', retryAfterMs: 2_000 } };
  const h = harness({
    reactivateSequence: [pending, pending, { status: 200, body: { control: 'active', latches: [], stateGeneration: '43' } }],
  });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];
  const card = h.fixture.root.querySelector<HTMLElement>('.remote-latch-banner')!;

  socket.emit(connState(killed));
  button(h.fixture.root, recoveryButtonLabels.reactivate).click();
  socket.emit(recoverState('reactivate'));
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
  assert.match(h.fixture.root.textContent!, /Stop lifted\./);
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
  button(h.fixture.root, recoveryButtonLabels.reactivate).click();
  socket.emit(recoverState('reactivate'));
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
    const page = await heldRecovery(t, killed, '42', { control: 'active', latches: [], stateGeneration: '43' });
    page.socket.emit(connState(quarantined, { stateGeneration: generation }));
    await page.answer();
    assert.equal(page.card.hidden, false, `generation ${generation}: the new lock stays`);
    assert.ok(page.card.textContent!.includes(leaveCopy[0]));
    assert.doesNotMatch(page.text(), /Stop lifted|open again/);
  }
});

test('should not replace the locks on screen by an answer that is not proven newer', async (t) => {
  // The state shown, then the generation of the answer: unknown on either side, or older.
  for (const [shown, answered] of [[null, '43'], ['42', null], ['44', '43']]) {
    const page = await heldRecovery(t, ['killed', 'quarantined'], shown,
      { control: 'active', latches: [], stateGeneration: answered });
    page.socket.emit(connState(quarantined, { stateGeneration: shown }));
    await page.answer();
    assert.equal(page.card.hidden, false, `${shown} then ${answered}: the lock stays`);
    assert.match(page.text(), /Stop lifted\. Quarantine remains\./);
    page.socket.emit(connState(noLatches, { mode: 'full', stateGeneration: '45' }));
    assert.equal(page.card.hidden, true);
    assert.match(page.text(), /Remote is open again/, 'the text follows the locks on screen');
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
  socket.emit(connState(['killed', 'quarantined']));
  button(h.fixture.root, recoveryButtonLabels.reactivate).click();
  socket.emit(recoverState('reactivate'));
  sendReady(h.fixture, h.popups[0]);
  await flush();
  await flush();
  socket.emit(connState(quarantined));
  h.scheduler.advance(2_000);
  await flush();
  await flush();
  assert.match(h.fixture.root.textContent!, /Stop lifted\. Quarantine remains\./);
  assert.equal(h.fixture.root.querySelector<HTMLElement>('.remote-latch-banner')!.hidden, false, 'the other lock still shows');
});

test('should report a connection renewed during the confirmation instead of waiting on a dead challenge', async (t) => {
  const h = harness({ reactivateResponse: { status: 202, body: { code: 'step-up-pending', retryAfterMs: 2_000 } } });
  const shell = await mountShell(h);
  t.after(async () => { shell.dispose(); await h.fixture.window.happyDOM.close(); });
  const socket = h.fixture.sockets[0];
  socket.emit(connState(killed));
  button(h.fixture.root, recoveryButtonLabels.reactivate).click();
  socket.emit(recoverState('reactivate'));
  sendReady(h.fixture, h.popups[0]);
  await flush();
  await flush();
  socket.handlers.close({ code: 1006 });
  await flush();
  assert.ok(h.fixture.root.textContent!.includes(messages['recover.connection-lost'].en));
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

  socket.emit(connState(killed));
  button(h.fixture.root, recoveryButtonLabels.reactivate).click();
  assert.equal(h.popups.length, 1);
  socket.emit(recoverState('reactivate'));
  sendReady(h.fixture, h.popups[0]);
  assert.equal(h.popups[0].posted.length, 1, 'the ticket was handed over');

  // No wake-up: the person closed the popup (back gesture, wrong account, cold feet).
  h.popups[0].closed = true;
  h.scheduler.advance(1_000);
  await flush();
  await flush();
  assert.match(h.fixture.root.textContent!, new RegExp(esc(messages['stepUp.detached'].en)),
    'the close after handoff with no wake-up is reported');

  button(h.fixture.root, recoveryButtonLabels.reactivate).click();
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

  socket.emit(connState(killed));
  button(h.fixture.root, recoveryButtonLabels.reactivate).click();
  socket.emit(recoverState('reactivate'));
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

  button(h.fixture.root, recoveryButtonLabels.reactivate).click();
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

  socket.emit(connState(killed));
  button(h.fixture.root, recoveryButtonLabels.reactivate).click();
  socket.emit(recoverState('reactivate'));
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
  assert.match(h.fixture.root.textContent!, /Stop lifted\./);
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

  socket.emit(connState(killed));
  button(h.fixture.root, recoveryButtonLabels.reactivate).click();
  assert.equal(h.popups.length, 1);
  // A short-lived first challenge: the ceremony is bounded by its expiry.
  socket.emit(recoverState('reactivate', { expiresAtMs: Date.now() + 1_500 }));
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
  button(h.fixture.root, recoveryButtonLabels.reactivate).click();
  assert.equal(h.popups.length, 2, 'a fresh popup for the second attempt');
  socket.emit(recoverState('reactivate'));
  sendReady(h.fixture, h.popups[1]);
  assert.equal(h.popups[1].posted.length, 1, 'the fresh ticket was handed over');
  await flush();
  await flush();
  assert.equal(reactivateCalls().length, 2, 'the second attempt polls on its own, with no wake-up');
  assert.deepEqual(reactivateCalls()[1].body, { recoveryChallengeId },
    'only the challenge id crosses the request');
  assert.match(h.fixture.root.textContent!, /Stop lifted\./);
  assert.equal(socket.sent.filter((record: BrowserRecord) => record.t === 'term.ctl').length, 0,
    'recovery never sends an acquire');
});
