import { EventEmitter, once } from 'node:events';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createCatalogueProjector } from '../../../src/workstation/local/h2a/runtime/remote-agent/catalogue-watch.js';
import { activeRemoteUpRunner } from '../../../src/workstation/local/h2a/runtime/remote-agent/cli-up-runner.js';
import type { QualifiedClockSampleResult } from '../../../src/workstation/local/h2a/runtime/remote-agent/qualified-clock.js';
import * as nativeClock from '../../../src/workstation/local/h2a/runtime/remote-agent/qualified-native-clock.js';
import * as control from '../../../src/workstation/local/h2a/runtime/remote-agent/runner-control.js';
import { stopDetachedRunner } from '../../../src/workstation/local/h2a/runtime/remote-agent/runner-detached.js';
import { runRemoteRunnerWorkerCli, startRemoteRunnerWorker } from '../../../src/workstation/local/h2a/runtime/remote-agent/runner-worker.js';
import { disableRemoteControlServing, readRemoteControlServingState } from '../../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { clearShareOptIn } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { revokeSessionShare } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-revocation.js';
import { createStaticTrunkContractProvider } from '../../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';
import { REMOTE_DRAIN_MAX_MS, REMOTE_KILL_DRAIN_MAX_MS } from '../../../src/workstation/local/h2a/runtime/remote-agent/up-runner.js';
import { createRemoteAgentSandbox } from '../fixtures/remote-agent-sandbox.js';
import { Broker, shared, until } from './broker.js';
import { fakeClaude, SESSION, user } from './fixtures.js';
import { idle, Reader, start } from './reader.js';

function privateFiles(home: string) {
  const folder = join(home, '.config', 'sentropic', 'live-text');
  const base = join(folder, SESSION);
  expect(existsSync(base + '.want')).toBe(true);
  for (const suffix of ['.part', '.live', '.ask']) writeFileSync(base + suffix, 'synthetic', { mode: 0o600 });
  return folder;
}

it('checks expiry again after encoding and keeps the scan open for a kill', async () => {
  let boot = 100_000;
  const { broker, watch, claude, catalogue, client } = await shared(true, 'demo', () => boot);
  const folder = join(claude.env.HOME, '.config', 'sentropic', 'live-text');
  let crossed = false;
  broker.beforeSend = record => {
    if (record.t !== 'sx.event' || record.cliSeq !== 2) return;
    boot += 6_000;
    crossed = true;
    queueMicrotask(() => broker.say({ t: 'kill', ch: 0, killId: 'queued' }));
  };
  watch();
  await until(() => crossed && client.getState() === 'killed');
  expect(broker.of('sx.event').map(r => r.cliSeq)).toEqual([1]);
  // The queued kill lands before the cancelled sender has released its pin.
  expect(broker.of('bye')).toEqual([]);
  expect(broker.closed).toBe(true);
  expect(broker.heard.map(({ record }) => record.s)).toEqual(broker.heard.map((_, i) => i + 1));
  expect(catalogue.getProjection()).toBeNull();
  await until(() => readdirSync(folder).length === 0);
});

it('finishes private file removal even when the socket detached before shutdown', async () => {
  const claude = fakeClaude(idle);
  const module = start(claude);
  const reader = new Reader(module, claude);
  reader.grant();
  await until(() => reader.events.length > 0);
  const folder = privateFiles(claude.env.HOME);
  reader.open = false;
  module.detach(reader.ch);
  await module.dispose();
  expect(readdirSync(folder)).toEqual([]);
});

async function interrupted() {
  const link = await shared(true, 'demo', undefined, undefined, true);
  const { watch, broker, claude, catalogue } = link;
  watch();
  await until(() => broker.of('sx.event').length === 4);
  const folder = privateFiles(claude.env.HOME);
  broker.cut();
  expect(catalogue.getProjection()).toBeNull();
  await until(() => broker.of('link.query').length === 2 && readdirSync(folder).length === 0);
  return { ...link, folder };
}

it.each([true, false])('reports private file cleanup on down and exits even if it stalls (stalled=%s)', async stalled => {
  const box = createRemoteAgentSandbox();
  vi.stubEnv('XDG_RUNTIME_DIR', box.env.XDG_RUNTIME_DIR);
  const claude = fakeClaude(idle);
  const conversation = start(claude);
  const catalogue = createCatalogueProjector(box);
  const broker = new Broker();
  let elapsed = 0;
  const readBootMs = () => 100_000 + elapsed;
  const worker = await startRemoteRunnerWorker({ ...box, wiring: {
    connector: { open: (_, handlers) => broker.open(handlers) },
    contract: createStaticTrunkContractProvider(), catalogue, catalogueSource: catalogue,
    bridge: { conversation },
    readBootMs, qualifiedClockSources: { bootTimeMs: readBootMs, utcMs: Date.now, utcErrorBoundMs: () => 10 },
    clock: { now: Date.now, monotonicNow: () => elapsed, setTimeout, clearTimeout: handle => clearTimeout(handle as never) },
  } });
  const exit = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('simulated exit'); });
  const printed = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const cleanup = vi.spyOn(conversation, 'dispose');
  if (stalled) cleanup.mockImplementation(() => {
    elapsed = REMOTE_DRAIN_MAX_MS;
    return new Promise<void>(() => {});
  });
  try {
    expect(worker.ok).toBe(true);
    await until(() => activeRemoteUpRunner()?.client?.getState() === 'ready');
    const reader = new Reader(conversation, claude);
    reader.grant();
    await until(() => reader.text === 'onetwo');
    const folder = privateFiles(claude.env.HOME);
    const result = await stopDetachedRunner({ ...box, reason: 'down' });
    expect(result).toMatchObject({ stopped: true, via: 'socket', response: { op: 'stop', ok: true, running: false } });
    expect(readRemoteControlServingState(box.root).serving).toBe(false);
    expect(broker.of('bye')).toHaveLength(1);
    expect(broker.closed).toBe(true);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
    expect.soft(result.response).toMatchObject(stalled ? { drained: false, timedOut: ['conversation'] } : { drained: true });
    if (stalled) {
      expect(readdirSync(folder)).toContain(SESSION + '.want');
      expect(readdirSync(folder)).toContain(SESSION + '.lease');
      expect(printed).toHaveBeenCalledWith(expect.stringMatching(
        /sharing stopped.*could not confirm.*private.*\.want.*\.lease.*\.live.*\.ask.*\.part.*may remain.*sentropic\/live-text/i
      ));
    } else {
      expect(readdirSync(folder)).toEqual([]);
      expect(printed).not.toHaveBeenCalled();
    }
  } finally {
    cleanup.mockRestore();
    printed.mockRestore();
    exit.mockRestore();
    if (worker.ok) worker.cleanup();
    await conversation.dispose();
    vi.unstubAllEnvs();
    box.dispose();
  }
});

const stops = ['killed', 'SIGTERM', 'lifetime-exceeded', 'down', 'killed with cleanup at 1200 ms'];
it.each(stops)('flushes both down replies before exit after %s', async scenario => {
  const finishes = scenario === 'killed with cleanup at 1200 ms';
  const cause = finishes ? 'killed' : scenario;
  const box = createRemoteAgentSandbox();
  const catalogue = createCatalogueProjector({
    ...box, readNativeInventory: async () => ({ complete: true, sessions: [] }),
  });
  const broker = new Broker();
  const conversation = start(fakeClaude(idle));
  let cleaned!: () => void;
  const cleanup = vi.spyOn(conversation, 'dispose').mockReturnValue(new Promise<void>(resolve => { cleaned = resolve; }));
  const events: string[] = [];
  const signals = new EventEmitter();
  const socketEvents = new EventEmitter();
  const stderr = Object.assign(new EventEmitter(), { write: vi.fn() });
  // Simulate process events without replacing the control socket or the runner.
  vi.stubGlobal('process', Object.create(process, {
    send: { value: (_msg: unknown, flushed: () => void) => flushed() },
    disconnect: { value: () => {} }, once: { value: signals.once.bind(signals) }, on: { value: signals.on.bind(signals) },
    stderr: { value: stderr }, exit: { value: () => { events.push('exit'); } },
  }));
  const listen = control.startRemoteRunnerControlServer;
  let expire!: () => void;
  const ready = once(signals, 'ready');
  const install = control.installRunnerWorkerLifetimeDeadline;
  const lifetime = vi.spyOn(control, 'installRunnerWorkerLifetimeDeadline').mockImplementation(options =>
    install({ ...options, setTimeout(fn) {
      expire = fn;
      // The CLI replaces its startup ceiling once the link is ready.
      if (options.maxLifetimeMs !== undefined) signals.emit('ready');
    }, clearTimeout() {} }));
  const server = vi.spyOn(control, 'startRemoteRunnerControlServer').mockImplementation(options =>
    listen({ ...options, handle(request) {
      const response = options.handle(request);
      if (request.op === 'stop') socketEvents.emit('stop');
      return response;
    }, onAnswered(response) {
      events.push('flushed');
      options.onAnswered?.(response);
    } }));
  let finishSample!: (sample: QualifiedClockSampleResult) => void;
  const pendingSample = new Promise<QualifiedClockSampleResult>(resolve => { finishSample = resolve; });
  const sample = vi.fn(() => pendingSample);
  const sampler = vi.spyOn(nativeClock, 'createChronyClockSampler').mockReturnValue({ sample });
  try {
    vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
    const worker = runRemoteRunnerWorkerCli({ ...box, wiring: {
      connector: { open: (_, handlers) => broker.open(handlers) },
      contract: createStaticTrunkContractProvider(), catalogue, catalogueSource: catalogue, bridge: { conversation },
      readBootMs: () => 100_000 + performance.now(),
    } });
    await ready;
    expect.soft(sample).toHaveBeenCalledExactlyOnceWith({ fresh: true });
    const runner = activeRemoteUpRunner()!;
    const originalDrain = runner.drain;
    const drain = vi.spyOn(runner, 'drain');
    if (cause === 'down') {
      broker.say({ t: 'watch.start', ch: 1 });
      await vi.waitFor(() => expect(catalogue.getProjection()).not.toBeNull());
      drain.mockImplementationOnce((...args) => {
        expect.soft(catalogue.getProjection()).toBeNull();
        return originalDrain.apply(runner, args);
      });
    }
    const down = () => stopDetachedRunner({ ...box, reason: 'down' });
    if (cause === 'killed') broker.say({ t: 'kill', ch: 0, killId: 'stop' });
    else if (cause === 'SIGTERM') {
      signals.emit(cause, cause);
      expect.soft(signals.emit(cause, cause)).toBe(true);
    } else if (cause === 'lifetime-exceeded') expire();
    const firstAccepted = once(socketEvents, 'stop');
    const first = down();
    // Down latches synchronously. Finish the pending sample before the socket handler runs.
    finishSample({ ok: false, reason: 'clock-unqualified' });
    await firstAccepted;
    if (cause === 'down') signals.emit('SIGINT', 'SIGINT');
    const secondAccepted = once(socketEvents, 'stop');
    const second = down();
    await secondAccepted;

    const deadlineMs = cause === 'killed' ? REMOTE_KILL_DRAIN_MAX_MS : REMOTE_DRAIN_MAX_MS;
    expect(drain).toHaveBeenCalledExactlyOnceWith(cause, expect.objectContaining({ deadlineMs }));
    expect.soft(broker.of('bye')).toMatchObject([
      { ch: 0, ...(cause === 'killed' && { reason: 'killed', killId: 'stop' }) },
    ]);
    const drainSettled = vi.fn();
    void drain.mock.results[0]!.value.then(drainSettled);
    if (finishes) setTimeout(cleaned, 1_200);
    await vi.advanceTimersByTimeAsync((finishes ? 1_200 : REMOTE_DRAIN_MAX_MS) - 1);
    expect.soft(drainSettled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(drainSettled).toHaveBeenCalledTimes(1);
    const replies = await Promise.all([first, second]);
    if (cause === 'killed') await worker;
    // Signal and lifetime handlers exit in a finally callback after the drain.
    await new Promise(resolve => setImmediate(resolve));
    for (const result of replies) expect.soft(result.response).toMatchObject({
      ok: true, op: 'stop', drained: finishes, ...(!finishes && { timedOut: ['conversation'] }),
    });
    expect.soft(stderr.write).toHaveBeenCalledTimes(finishes ? 0 : 2);
    expect(events).toEqual(['flushed', 'flushed', 'exit']);
  } finally {
    vi.useRealTimers();
    lifetime.mockRestore();
    server.mockRestore();
    sampler.mockRestore();
    vi.unstubAllGlobals();
    cleanup.mockRestore();
    await conversation.dispose();
    box.dispose();
  }
});

it('applies a socket withdrawal to parked readers before the worker answers', async () => {
  const box = createRemoteAgentSandbox();
  const claude = fakeClaude(idle);
  const conversation = start(claude);
  const catalogue = createCatalogueProjector(box);
  const worker = await startRemoteRunnerWorker({ ...box, wiring: {
    connector: { open: () => ({ send() {}, close() {} }) },
    contract: createStaticTrunkContractProvider(), catalogue, catalogueSource: catalogue,
    bridge: { conversation },
  } });
  try {
    expect(worker.ok).toBe(true);
    const reader = new Reader(conversation, claude);
    reader.grant();
    await until(() => reader.events.length > 0);
    reader.open = false;
    conversation.detach(reader.ch);
    const sid = reader.channel.sid;
    expect(conversation.parkedSids()).toEqual([sid]);
    expect(await control.sendRemoteRunnerControl({ ...box, timeoutMs: 500 }, { op: 'revoke-session', sid }))
      .toMatchObject({ ok: true, ack: true });
    expect(conversation.parkedSids()).toEqual([]);
  } finally {
    if (worker.ok) worker.cleanup();
    await conversation.dispose();
    box.dispose();
  }
});

it('forgets a parked reader before acknowledging withdrawal during link.query', async () => {
  const { broker, bridge, sid, where, root, claude, client, folder } = await interrupted();
  const close = vi.spyOn(bridge, 'revokeLocal');
  expect(bridge.servedSids()).toEqual([sid]);
  expect(await revokeSessionShare({ ...where, sid, root })).toMatchObject({ ok: true, acked: true });
  expect(close).toHaveBeenCalledWith(sid, undefined);
  expect(bridge.servedSids()).toEqual([]);
  claude.append(user('later', 'private'));
  broker.clear();
  await until(() => client.getState() === 'ready');
  expect(broker.of('auth').map(record => record.s)).toEqual([2, 2]);
  expect(broker.of('sx.event')).toHaveLength(4);
  expect(readdirSync(folder)).toEqual([]);
});

it('ends a parked conversation when sharing is disabled between query and clear', async () => {
  const { broker, client, root, bridge } = await interrupted();
  disableRemoteControlServing(root);
  broker.clear();
  expect(broker.of('auth')).toHaveLength(1);
  expect(bridge.servedSids()).toEqual([]);
  expect(client.resumeRecovery('clock-jump').ok).toBe(false);
  expect(client.getState()).toBe('disabled');
});

it('resumes the same producer on clear and closes it synchronously on local off', async () => {
  const { broker, attach, bridge, sid, where, claude, watch, runner, folder, client } = await interrupted();
  const last = broker.of('sx.event').at(-1)!;
  broker.clear();
  await attach();
  // A delayed off cannot take down the newly authorised channel.
  expect(runner!.revokeSession(sid)).toEqual([]);
  claude.append(user('next', 'back'));
  watch(last.producer, last.cliSeq);
  // Two events follow: the capabilities again, then the message. Both can arrive between two looks.
  await until(() => broker.of('sx.event').length > 4);
  expect(broker.of('sx.event')[4]).toMatchObject({ producer: last.producer, cliSeq: last.cliSeq + 1 });
  privateFiles(claude.env.HOME);
  expect(clearShareOptIn(sid, where).ok).toBe(true);
  expect(runner!.revokeSession(sid)).toEqual([2]);
  expect(bridge.servedSids()).toEqual([]);
  watch();
  expect(broker.of('term.close')).toMatchObject([{ ch: 2, sid }]);
  expect(client.getState()).toBe('ready');
  await until(() => readdirSync(folder).length === 0);
});

it('stops readers before a delayed lease release and still sends bye after it', async () => {
  const { runner, broker, catalogue, bridge, watch, claude } = await shared(true, 'demo', undefined, undefined, true);
  watch();
  await until(() => broker.of('sx.event').length === 4);
  const folder = privateFiles(claude.env.HOME);
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(bridge, 'releaseAllLeases').mockImplementation(async () => {
    await held;
    return { released: 1, timedOut: false };
  });
  const draining = runner!.drain();
  try {
    broker.say({ t: 'watch.start', ch: 1 });
    watch();
    expect(catalogue.getProjection()).toBeNull();
    await until(() => readdirSync(folder).length === 0);
    expect(broker.of('bye')).toHaveLength(0);
  } finally { release(); }
  expect(await draining).toMatchObject({ leasesReleased: 1, byeFlushed: true });
  expect(broker.closed).toBe(true);
});
