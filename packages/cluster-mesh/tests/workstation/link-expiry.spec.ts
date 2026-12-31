import { expect, it, onTestFinished, vi } from 'vitest';
import { createCatalogueProjector } from '../../src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.js';
import { createLeaseDeadlineClock } from '../../src/workstation/local/h2a/runtime/remote-agent/lease-deadline.js';
import { checkQualifiedClock, localBootDeadline } from '../../src/workstation/local/h2a/runtime/remote-agent/qualified-clock.js';
import { invalidateRunnerAuthority, publishRunnerAuthority, readRunnerAuthority } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-authority-store.js';
import { clearQualifiedClockAnchor, publishQualifiedClockAnchor, readPublishedQualifiedClock } from '../../src/workstation/local/h2a/runtime/remote-agent/qualified-clock-anchor.js';
import { readRemoteControlKillFlag } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { createRemoteUpNativeEffects } from '../../src/workstation/local/h2a/runtime/remote-agent/up-native-effects.js';
import { createEmptyCatalogueSource, createRemoteUpRunner } from '../../src/workstation/local/h2a/runtime/remote-agent/up-runner.js';
import { createStaticTrunkContractProvider } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';
import type { TrunkChannelContext, TrunkConnectionHandlers } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { controls, identity as session, settle } from './fixtures/control-link.js';
import { createRemoteAgentSandbox, FAKE_ENROLMENT } from './fixtures/remote-agent-sandbox.js';
import { epoch, identity, rollingLink } from './fixtures/rolling-link.js';

it('refuses a qualified clock sample from a longer boot even before its UTC deadline', () => {
  const sample = { bootTimeMs: 57 * 3_600_000, utcMs: epoch, utcErrorBoundMs: 10 };
  expect(checkQualifiedClock(sample, epoch + 5000, sample.bootTimeMs + 4900, 60_000))
    .toEqual({ state: 'refused', reason: 'clock-invalid' });
});

it('cannot keep a lease alive with a server mapping from a longer boot', () => {
  const clock = createLeaseDeadlineClock({
    wallNow: () => epoch, monoNow: () => 0, bootNow: () => 60_000,
    readyServerTimeMs: epoch, bootWhenAuthWasSentMs: 57 * 3_600_000, monoWhenAuthWasSentMs: 0,
  });
  expect(clock.expired(epoch + 5000)).toBe(true);
});

function liveDeadlineClock() {
  const box = createRemoteAgentSandbox();
  vi.stubEnv('XDG_RUNTIME_DIR', box.env.XDG_RUNTIME_DIR);
  let elapsed = 0;
  const options = { ...box, ...identity, runnerIncarnation: 'runner', readBootMs: () => 100_000 + elapsed,
    scope: 'link-expiry', catalogue: createCatalogueProjector(box) };
  const effects = createRemoteUpNativeEffects(options);
  onTestFinished(() => { effects.dispose(); box.dispose(); vi.unstubAllEnvs(); });
  function publish(expires: number, serverLead = 0, between?: () => void) {
    const sample = { bootTimeMs: options.readBootMs(), utcMs: epoch + elapsed, utcErrorBoundMs: 10 };
    const boundExpiresAtMs = epoch + expires;
    const bootDeadlineMs = localBootDeadline(sample, boundExpiresAtMs)!;
    expect(publishQualifiedClockAnchor({ ...box, replace: true,
      anchor: { ...identity, sample, boundExpiresAtMs, bootDeadlineMs } })).toEqual({ ok: true });
    between?.();
    expect(publishRunnerAuthority({ ...options, authorityExpiresAtMs: boundExpiresAtMs,
      serverNowMs: sample.utcMs + serverLead, now: () => sample.utcMs }).state).toBe('valid');
    return bootDeadlineMs;
  }
  function fence() {
    expect(invalidateRunnerAuthority(options)).toBe(true);
    expect(clearQualifiedClockAnchor(box)).toBe(true);
  }
  return { effects, publish, fence, at(ms: number) { elapsed = ms; } };
}

it('caps a long lease at the published boot bound and renewed server calibration', () => {
  const { effects, publish, at } = liveDeadlineClock();
  const bootDeadline = publish(5800);
  const clock = effects.deadlineClock!;
  const lease = epoch + 60_000;
  at(5700);
  expect(clock.remainingMs(lease)).toBe(bootDeadline - 105_700);
  at(5710);
  publish(5900, 100, () => expect(effects.deadlineClock).toBeUndefined());
  expect(effects.deadlineClock).toBe(clock);
  expect(clock.remainingMs(lease)).toBe(90);
  at(5800);
  expect(clock.remainingMs(lease)).toBe(0);
});

it('projects unseen deadlines from a renewed sample without extending a cached projection', () => {
  const { effects, publish, at } = liveDeadlineClock();
  publish(5800);
  const clock = effects.deadlineClock!;
  const age = 9 * 3_600_000;
  const seen = epoch + age + 20_000;
  expect(clock.checkDeadline(seen).state).toBe('valid');

  // Record a heartbeat from the same long-lived link.
  at(age);
  publish(age + 5800, 100, () => expect(effects.deadlineClock).toBeUndefined());
  expect(effects.deadlineClock).toBe(clock);
  expect(clock.estServerNow()).toBe(epoch + age + 100);
  expect(clock.checkDeadline(seen).state).toBe('expired');
  expect(clock.checkDeadline(seen + 1).state).toBe('valid');
});

const leaseExpiresAtMs = epoch + 60_000;
const answerRequest = { sid: session.sid, epoch: 1, operation: 'sx.permission',
  decision: 'allow-once', grantExpiresAtMs: leaseExpiresAtMs } as const;

function deadlineControls(effects: ReturnType<typeof createRemoteUpNativeEffects>) {
  const control = controls({
    validateRemoteOperation: async () => true,
    state: async () => ({ ...session, id: session.sid, status: 'running', cols: 80, rows: 24,
      latestSeq: 0, controlled: true, controllerEpoch: 1, holderKind: 'remote', exit: null, stopSignal: null }),
  }, {
    readDeadlineClock: () => effects.deadlineClock,
    shareRevision: '1',
    withLiveChatAllowed: (_sid, _revision, enqueue) => { enqueue(); return { allowed: true }; },
  });
  return { ...control, acquire: () => control.send({ ...session, ch: 2, v: 1, s: 1,
    t: 'term.ctl', action: 'acquire', shareRevision: '1', leaseExpiresAtMs }) };
}

it('closes the lease and refuses a phone answer after a suspend across a split renewal', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  onTestFinished(() => { vi.useRealTimers(); });
  const { effects, publish, at } = liveDeadlineClock();
  publish(5800);
  const { acquire, frames, input } = deadlineControls(effects);
  acquire();
  await settle();
  expect(frames.at(-1)).toMatchObject({ state: 'granted', epoch: 1 });
  at(1000);
  vi.advanceTimersByTime(1000);

  at(2000);
  publish(7800, 0, () => vi.advanceTimersByTime(1000));
  expect(input.heldLeaseCount()).toBe(1);
  at(4000); // Boottime advances during suspend while monotonic time stops.

  const answer = vi.fn();
  expect(await input.withChatLease(2, answerRequest, answer)).toBe(false);
  expect(answer).not.toHaveBeenCalled();
  expect(input.heldLeaseCount()).toBe(0);
  expect(frames.at(-1)).toMatchObject({ state: 'clock-jump', epoch: 1 });
});

it('admits control after fencing an invalid clock and republishing the same identity', async () => {
  const { effects, publish, fence, at } = liveDeadlineClock();
  publish(5800);
  const invalidated = effects.deadlineClock!;
  invalidated.invalidate('clock-uncertain');
  expect(effects.deadlineClock?.certain()).toBe(false);

  fence();
  expect(effects.deadlineClock).toBeUndefined();
  at(1000);
  publish(6800);
  const { acquire, frames, input } = deadlineControls(effects);
  acquire();
  await settle();
  expect(frames.at(-1)).toMatchObject({ state: 'granted', epoch: 1 });
  const answer = vi.fn();
  expect(await input.withChatLease(2, answerRequest, answer)).toBe(true);
  expect(answer).toHaveBeenCalledOnce();
});

it('uses the effective authority end for the server-time budget', () => {
  const clock = createLeaseDeadlineClock({
    wallNow: () => epoch, monoNow: () => 10_200, bootNow: () => 10_200,
    readyServerTimeMs: epoch + 150, bootWhenAuthWasSentMs: 10_000, monoWhenAuthWasSentMs: 10_000,
    qualifiedClock: { bootTimeMs: 10_150, utcMs: epoch + 140, utcErrorBoundMs: 20 },
    authorityDeadlines: { stateExpiresAtMs: epoch + 400, authorityExpiresAtMs: epoch + 500 },
  });
  expect(clock.remainingMs(epoch + 60_000)).toBe(50);
});

it.each([
  { boot: 10_000, error: 10, mono: NaN },
  { boot: 9_999, error: 10, mono: 10_000 },
  { boot: 10_000, error: 251, mono: 10_000 },
])('returns no budget on an uncertain clock (%j)', ({ boot, error, mono }) => {
  const clock = createLeaseDeadlineClock({
    wallNow: () => epoch, monoNow: () => mono, bootNow: () => boot,
    readyServerTimeMs: epoch, bootWhenAuthWasSentMs: 9_000, monoWhenAuthWasSentMs: 9_000,
    qualifiedClock: { bootTimeMs: 10_000, utcMs: epoch, utcErrorBoundMs: error },
  });
  expect(clock.remainingMs(epoch + 5000)).toBe(0);
});

it('returns zero for a malformed or elapsed deadline', () => {
  const clock = createLeaseDeadlineClock({
    wallNow: () => epoch, monoNow: () => 10_100, bootNow: () => 10_100,
    readyServerTimeMs: epoch, bootWhenAuthWasSentMs: 10_000, monoWhenAuthWasSentMs: 10_000,
    qualifiedClock: { bootTimeMs: 10_000, utcMs: epoch, utcErrorBoundMs: 10 },
    authorityDeadlines: { stateExpiresAtMs: epoch + 200, authorityExpiresAtMs: epoch + 200 },
  });
  expect(clock.remainingMs(epoch + 300.5)).toBe(0);
  expect(clock.remainingMs(epoch + 99)).toBe(0);
});

it('rejects a delayed summary and permission check from the previous catalogue watch', async () => {
  const catalogue = createEmptyCatalogueSource();
  const watches: Parameters<typeof catalogue.startWatch>[] = [];
  catalogue.startWatch = (...args) => { watches.push(args); };
  const { send, sent } = await rollingLink({ catalogue });
  send('watch.start', { ch: 1 });
  const checking = watches[0]![2]!();
  send('watch.stop', { ch: 1 });
  send('watch.start', { ch: 1 });
  expect(await checking).toBe(false);
  expect(await watches[1]![2]!()).toBe(true);
  expect(watches[0]![1]!({ t: 'x-sx-summary', sid: 'old' }, () => true)).toBe(false);
  expect(sent).toEqual([]);
});

it('keeps the kept catalogue rows after one unreadable share read', async () => {
  let shares: readonly string[] | null = ['s-a', 's-b'];
  const catalogue = createEmptyCatalogueSource();
  const watches: Parameters<typeof catalogue.startWatch>[] = [];
  catalogue.startWatch = (...args) => { watches.push(args); };
  catalogue.currentShareSids = () => shares;
  const { send, sent } = await rollingLink({ catalogue });
  send('credit', { ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 4096 });
  send('watch.start', { ch: 1 });
  const emit = watches[0]![0];
  const projection = {
    rows: [
      { sessionId: 's-a', state: 'running', hostKind: 'native' as const, operable: true },
      { sessionId: 's-b', state: 'running', hostKind: 'native' as const, operable: true },
    ],
    truncatedRows: 0,
  };
  emit(projection);
  expect(sent).toEqual(['cat.snapshot.part', 'cat.snapshot.end']);
  // One failed read sends the empty list, but must not empty the kept rows.
  shares = null;
  emit(projection);
  expect(sent.at(-1)).toBe('cat.delta');
  shares = ['s-a', 's-b'];
  // A gained credit re-pumps the kept rows without any row changing.
  send('credit', { ch: 1, receivedThroughSeq: 0, receivedThroughBytes: 0, sendLimitSeq: 8, sendLimitBytes: 4097 });
  expect(sent.filter(t => t === 'cat.delta')).toHaveLength(2);
});

it('ends watches when the scan starts, even if the boot clock returns before the queued kill', async () => {
  const stopWatch = vi.fn();
  const onClose = vi.fn();
  let channel!: TrunkChannelContext;
  const { store, send, sent, client } = await rollingLink({
    catalogue: { ...createEmptyCatalogueSource(), stopWatch },
    terminalConsumer: { onOpen(_, ctx) { channel = ctx; }, onClose },
  });
  send('watch.start', { ch: 1 });
  send('term.open', { ch: 2, sid: 'demo', mode: 'observe', afterSeq: null, receivedSegBytes: 0 });
  const reading = channel.authorized();
  const boot = store.readBootMs;
  store.readBootMs = () => NaN;
  send('ping', { at: epoch });
  store.readBootMs = boot;
  expect(await reading).toBe(false);
  expect(await channel.authorized()).toBe(false);
  expect(stopWatch).toHaveBeenCalledOnce();
  expect(onClose).toHaveBeenCalledExactlyOnceWith(2, 'link');
  send('kill', { killId: 'queued' });
  expect(sent).toEqual(['bye']);
  expect(client.getState()).toBe('killed');
  expect(stopWatch).toHaveBeenCalledOnce();
  expect(onClose).toHaveBeenCalledOnce();
});

it('cannot republish authority from a sample finishing during local lease release', async () => {
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  const { client, store, box } = await rollingLink({ clockSampler: { async sample() {
    await held;
    return { ok: true, sample: { bootTimeMs: 100_000, utcMs: epoch, utcErrorBoundMs: 10 } };
  } } });
  client.beginStop();
  expect(client.getAuthority()).toBeNull();
  finish();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(readRunnerAuthority(store).state).toBe('invalid');
  expect(readPublishedQualifiedClock(box).state).toBe('absent');
  expect(client.stop().byeSent).toBe(true);
});

it('lets a queued kill win when the worker lifetime timer fires before poll', async () => {
  const box = createRemoteAgentSandbox();
  const contract = createStaticTrunkContractProvider();
  let peer!: TrunkConnectionHandlers;
  let boot = 100_000;
  const now = () => epoch + boot - 100_000;
  const sent: string[] = [];
  const options = {
    ...box, now, readBootMs: () => boot, contract,
    connector: { open(_endpoint: string, handlers: TrunkConnectionHandlers) {
      peer = handlers;
      return { send(frame: Uint8Array) {
        const record = contract.decodeFrame(frame);
        if (record.ok) sent.push(record.record.t);
      }, close() {} };
    } },
  };
  const runner = createRemoteUpRunner(options);
  onTestFinished(() => { runner.stop(); box.dispose(); });
  expect(runner.start().ok).toBe(true);
  const send = (s: number, t: string, fields: object) =>
    peer.onMessage(contract.encodeFrame({ s, t, v: 1, ch: 0, ...fields }));
  send(1, 'hello', { ...FAKE_ENROLMENT, nonce: 'n'.repeat(43), serverTime: epoch, protocolVersions: [1] });
  send(2, 'ready', { ...identity, linkGeneration: 1, syncGeneration: 1, stateSync: 'full', bindNonce: 'a'.repeat(22),
    serverTime: new Date(epoch).toISOString(), hardExpiresAt: new Date(epoch + 7500).toISOString(),
    authorityExpiresAtMs: epoch + 5800 });
  expect(runner.client?.getState()).toBe('syncing');
  boot += 7500;
  const drain = runner.drain('lifetime-exceeded');
  await new Promise<void>(resolve => setImmediate(resolve));
  send(3, 'kill', { killId: 'queued' });
  expect((await drain).byeFlushed).toBe(true);
  expect(sent).toEqual(['auth', 'bye']);
  expect(readRemoteControlKillFlag(box.root).kill).toBe(true);
});

it.each(['silence', 'hard', 'new socket', 'data'])(
  'cuts without publishing after a freeze with %s', async scenario => {
    const onOpen = vi.fn();
    const { advance, renew, send, client, peer, store, box, sent } = await rollingLink({ terminalConsumer: { onOpen } },
      scenario === 'hard' ? 7500 : 12_000);
    advance(8000);
    expect(sent).toEqual([]);
    if (scenario !== 'silence') renew(9800);
    if (scenario === 'new socket') peer.onClose('ws-close-1000');
    if (scenario === 'data') send('term.open', { ch: 2, mode: 'observe', sid: 'test', afterSeq: null, receivedSegBytes: 0 });
    await Promise.resolve();
    advance(50);
    await Promise.resolve();
    expect(onOpen).not.toHaveBeenCalled();
    expect(client.getState()).toBe(scenario === 'hard' ? 'hard-expired' : 'disconnected');
    expect(readRunnerAuthority(store).state).toBe('invalid');
    expect(readPublishedQualifiedClock(box).state).toBe('absent');
  });

it('cuts at the real deadline while awake, leaving neither half of the grant', async () => {
  const { client, advance, store, box } = await rollingLink();
  advance(5799);
  expect(client.getState()).toBe('ready');
  advance(1);
  expect(client.getState()).toBe('disconnected');
  expect(readRunnerAuthority(store).state).toBe('invalid');
  expect(readPublishedQualifiedClock(box).state).toBe('absent');
});

it.each([['bye', 'stopped'], ['enrol.lifecycle', 'hard-expired']])(
  'honours %s behind a buffered renewal', async (order, state) => {
    const { client, advance, renew, send, open } = await rollingLink();
    advance(8000);
    renew(9800);
    send(order, order === 'enrol.lifecycle' ? { kind: 'hard-expired' } : {});
    advance(50);
    advance(60_000);
    expect(client.getState()).toBe(state);
    expect(open).toHaveBeenCalledTimes(1);
  });

it('discards the pre-freeze sample and never samples a renewal after expiry', async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  let calls = 0;
  const { advance, renew, store, client } = await rollingLink({ clockSampler: { async sample() {
    if (++calls > 1) await pending;
    return { ok: true, sample: { bootTimeMs: 100000, utcMs: epoch, utcErrorBoundMs: 10 } };
  } } });
  renew(7800);
  advance(8000);
  renew(11800);
  advance(50);
  finish();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(calls).toBe(2);
  expect(client.getState()).toBe('disconnected');
  expect(readRunnerAuthority(store).state).toBe('invalid');
});

it.each([true, false])('never revives a buffered renewal in any stop order (timers first = %s)', async timers => {
  for (const stop of ['before', 'after', 'split', 'none']) {
    const { client, advance, renew, send, store, box, sent, open } = await rollingLink();
    advance(8000, timers);
    if (stop === 'before') send('kill', { killId: 'stop' });
    renew(9800);
    if (stop === 'after') send('kill', { killId: 'stop' });
    advance(35);
    send('ping', { at: epoch + 7900 });
    await Promise.resolve();
    advance(15); // The old recovery decision. The next segment has yet to arrive.
    expect(client.getAuthority()).toBeNull();
    expect(client.sendControl(0, { t: 'ping', at: epoch })).toBe(false);
    expect(readRunnerAuthority(store).state).toBe('invalid');
    expect(readPublishedQualifiedClock(box).state).toBe('absent');
    if (stop === 'split') {
      advance(15);
      send('kill', { killId: 'stop' });
    }
    renew(11800);
    advance(50);
    expect(sent).toEqual(stop === 'none' ? [] : ['bye']);
    expect(readRemoteControlKillFlag(box.root).kill).toBe(stop !== 'none');
    expect(client.getState()).toBe(stop === 'none' ? 'disconnected' : 'killed');
    advance(60_000);
    expect(open).toHaveBeenCalledTimes(stop === 'none' ? 2 : 1);
    expect(client.getAuthority()).toBeNull();
  }
});
