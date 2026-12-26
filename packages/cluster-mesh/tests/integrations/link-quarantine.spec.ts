import { createPublicKey } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { expect, it, onTestFinished, vi } from 'vitest';
import { computeKeyFingerprint, InMemoryControlStateStore } from '../../../remote/src/server/control-state-store.ts';
import { createTrunkAdapter } from '../../../remote/src/server/trunk-v1.ts';
import { nativeCatalogueSid, setShareOptIn } from '../../src/workstation/link/index.js';
import { createRunnerEffectGate } from '../../src/workstation/local/h2a/runtime/remote-agent/native-effect-gate.js';
import { loadNodeKey } from '../../src/workstation/local/h2a/runtime/remote-agent/node-key.js';
import { acquireRunnerLock } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { TrunkClient } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { createStaticTrunkContractProvider } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';
import { createWebSocketTrunkConnector } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-websocket.js';
import { createEmptyCatalogueSource } from '../../src/workstation/local/h2a/runtime/remote-agent/up-runner.js';
import { createRemoteAgentSandbox, FAKE_ENROLMENT } from '../workstation/fixtures/remote-agent-sandbox.js';
import { epoch } from '../workstation/fixtures/rolling-link.js';

// Remote normally imports the published trunk codec. Exercise the source under test.
vi.mock('#cluster-mesh/trunk', () => import('../../src/trunk/index.js'));

function pair(first: 'normal' | 'lost' | 'late with no error' | 'late and lost' | 'quarantine at activation' = 'normal') {
  const dropActivation = first === 'lost' || first === 'late with no error' || first === 'late and lost';
  const box = createRemoteAgentSandbox();
  onTestFinished(() => box.dispose());
  const key = loadNodeKey(box);
  if (key.state !== 'present') throw new Error(key.state);
  const publicKey = createPublicKey(key.publicKeyPem);
  let elapsed = 0;
  const now = () => epoch + elapsed;
  const boot = () => 100_000 + elapsed;
  const timers = new Map<() => void, number>();
  const clock = {
    now, setTimeout(fn: () => void, ms: number) { timers.set(fn, elapsed + ms); return fn; },
    clearTimeout(fn: unknown) { timers.delete(fn as () => void); },
    schedule(ms: number, fn: () => void) { clock.setTimeout(fn, ms); return () => timers.delete(fn); },
  };
  const controlState = new InMemoryControlStateStore({ now });
  let unavailableUntil = 0;
  const authority = () => ({ brokerGeneration: 1, stateGeneration: 1, bootId: 'b', trunkId: '', authorityExpiresAtMs: now() + 5800 });
  const site = createTrunkAdapter({
    ...FAKE_ENROLMENT, userId: 'owner', publicKey, clock, controlState,
    authority: () => elapsed < unavailableUntil ? undefined : authority(),
    lookup: () => ({ publicKey, operate: true, expiresAt: epoch + 120_000 }),
    v1ExpiresAtMs: epoch + 120_000, audit: { record: vi.fn() } as never,
  });
  site.install({ onAdmitted: () => ({ receive() {}, disconnect() {} }) }, '/trunk/v1');
  const wire: (() => void)[] = [];
  const sockets: { reachable: boolean; fail(): void; abort(): void }[] = [];
  const connector = createWebSocketTrunkConnector({ createSocket() {
    const events = new EventEmitter();
    const route = { reachable: true, fail() { events.emit('error', {}); },
      abort() { events.emit('close', { code: 1000, wasClean: false }); } };
    sockets.push(route);
    let send!: (data: Uint8Array) => void;
    let close: (() => void) | undefined;
    const headers = { connection: 'upgrade', upgrade: 'websocket', 'sec-websocket-key': 'sample' };
    site.dial(new Request('https://example.invalid/trunk/v1', { headers }), {
      onMessage(fn) { send = fn; }, onClose(fn) { close = fn; }, async flush() {},
      write(data) {
        if (dropActivation && sockets.length === 1 && Buffer.from(data).includes('"state.active"')) route.reachable = false;
        if (route.reachable) wire.push(() => events.emit('message', { data }));
        return true;
      },
      close(code) { if (route.reachable) wire.push(() => events.emit('close', { code })); },
    });
    return {
      binaryType: '', readyState: 1,
      addEventListener: events.on.bind(events), removeEventListener: events.off.bind(events),
      send(data) {
        if (!route.reachable) return;
        wire.push(() => {
          if (sockets.length === 1 && Buffer.from(data as Uint8Array).includes('"state.applied"')) {
            if (first === 'late and lost') {
              // The workstation sees the loss while state.applied is still in flight.
              route.reachable = false;
              route.fail();
            }
            if (first === 'late with no error' || first === 'late and lost') elapsed += 3000;
            if (first === 'quarantine at activation') void controlState.restrict('quarantined');
          }
          send(data as Uint8Array);
        });
      },
      close() { if (route.reachable && close) wire.push(close); },
    };
  } });
  const lock = acquireRunnerLock(box);
  if (!lock.ok) throw new Error(lock.reason);
  onTestFinished(() => lock.handle.release());
  const client = new TrunkClient({
    ...box, connector, clock, random: () => 0.5, enrolment: { ...FAKE_ENROLMENT, nodeId: box.nodeId },
    runnerIncarnation: lock.handle.owner.token, runnerAuthority: createRunnerEffectGate({ ...box, readBootMs: boot }),
    authorityStore: { ...box, readBootMs: boot }, nodeKeyOptions: box, contract: createStaticTrunkContractProvider(),
    catalogue: createEmptyCatalogueSource(), qualifiedClockSources: { bootTimeMs: boot, utcMs: now, utcErrorBoundMs: () => 10 },
  });
  function tick(ms: number) {
    elapsed += ms;
    for (const [fn, at] of [...timers].sort((a, b) => a[1] - b[1])) if (at <= elapsed && timers.delete(fn)) fn();
    while (wire.length) wire.shift()!();
  }
  const ended = vi.fn();
  client.watchWorkerLifetime(vi.fn(), ended);
  client.start();
  tick(0);
  if (first === 'late and lost') expect(client.getState()).toBe('disconnected');
  else if (first !== 'quarantine at activation') expect(client.getState()).toBe(dropActivation ? 'syncing' : 'ready');
  return { client, box, sockets, site, tick, controlState, ended, until: (ms: number) => tick(ms - elapsed),
    loseAuthority(ms: number) { unavailableUntil = elapsed + ms; site.closeTrunk('unconfirmed'); tick(0); },
    unlock: () => controlState.permit('unquarantine', controlState.snapshot().stateGeneration, computeKeyFingerprint(publicKey)),
    buffer() { elapsed += 2000; expect(site.renewAuthority(authority())).toBe(1); } };
}

it('survives ten seconds without broker authority and denies native input until a fresh activation', async () => {
  const { client, box, loseAuthority, until, ended, site, sockets } = pair();
  await Promise.resolve();
  const sid = nativeCatalogueSid('demo');
  const grant = setShareOptIn({ ...box, sid, hostGeneration: 'g', incarnation: 'i' });
  if (!grant.ok) throw new Error(grant.message);
  const input = { sid, generation: 'g', incarnation: 'i', shareRevision: grant.entry.shareRevision, operation: 'term.in' as const };
  const original = client.getRunnerAuthority()!;
  expect(original(input).allowed).toBe(true);
  loseAuthority(10_000);
  for (const ms of [0, 1000, 3000, 7000, 14_999]) {
    until(ms);
    expect(client.readLinkStatus()).toMatchObject({ state: 'disconnected', reason: 'broker-generation-unconfirmed' });
    expect(ended).not.toHaveBeenCalled();
    expect(site.activeLinkCount()).toBe(0);
    expect(client.getRunnerAuthority()!(input).allowed).toBe(false);
    expect(original(input).allowed).toBe(false);
  }
  expect(sockets).toHaveLength(4);
  until(15_000);
  await Promise.resolve();
  expect(site.activeLinkCount()).toBe(1);
  expect(client.getState()).toBe('ready');
  expect(client.getRunnerAuthority()!(input).allowed).toBe(true);
  expect(original(input).allowed).toBe(false);
  client.stop();
});

it('protects the first link when the broker activated but its state.active never arrived', () => {
  const { site, sockets, controlState, client, until } = pair('lost');
  expect(site.activeLinkCount()).toBe(1);
  until(5800);
  until(5850);
  until(7000);
  expect(controlState.snapshot().quarantined).toBe(false);
  expect(sockets).toHaveLength(1);
  until(45_000);
  expect(site.activeLinkCount()).toBe(0);
  until(47_000);
  expect(sockets).toHaveLength(1);
  // The 47 s guard starts after the 50 ms drain following authority expiry at 5.8 s.
  until(52_850);
  expect(client.getState()).toBe('ready');
  client.stop();
});

it('waits out a three-second activation delay when the reply disappears without a transport error', () => {
  const { site, sockets, controlState, client, until } = pair('late with no error');
  until(5800);
  until(5850);
  until(47_000);
  expect(site.activeLinkCount()).toBe(1);
  expect(sockets).toHaveLength(1);
  until(48_000);
  expect(site.activeLinkCount()).toBe(0);
  until(52_849);
  expect(sockets).toHaveLength(1);
  until(52_850);
  expect(sockets).toHaveLength(2);
  expect(client.getState()).toBe('ready');
  expect(controlState.snapshot().quarantined).toBe(false);
  client.stop();
});

it('retries a real duplicate at most once per 30 s and recovers only after the owner unlocks', async () => {
  const { client, sockets, site, controlState, until, tick, unlock, ended } = pair('late and lost');
  until(5800);
  until(5850);
  // Activation reached the site 3 s late. Its pong window lasts until t=48 s.
  until(47_000);
  expect(controlState.snapshot().quarantined).toBe(true);
  expect(client.readLinkStatus()?.reason).toBe('node-quarantined');
  for (const count of [2, 3]) {
    expect(client.getAuthority()).toBeNull();
    expect(site.activeLinkCount()).toBe(0);
    tick(29_999);
    expect(sockets).toHaveLength(count);
    expect(ended).not.toHaveBeenCalled();
    if (count === 3) expect((await unlock()).ok).toBe(true);
    tick(1);
  }
  expect(sockets).toHaveLength(4);
  expect(client.getState()).toBe('ready');
  expect(client.readLinkStatus()?.reason).toBeUndefined();
  expect(site.activeLinkCount()).toBe(1);
  client.stop();
});

it('rate limits quarantine at activation and retries a subsequent site stop every 5 s', async () => {
  const { client, sockets, site, controlState, tick, ended } = pair('quarantine at activation');
  expect(client.readLinkStatus()?.reason).toBe('node-quarantined');
  tick(29_999);
  expect(sockets).toHaveLength(1);
  expect(ended).not.toHaveBeenCalled();
  await controlState.restrict('killed');
  tick(1);
  expect(ended).not.toHaveBeenCalled();
  expect(client.getState()).toBe('handshake-busy');
  expect(client.readLinkStatus()).toMatchObject({ state: 'handshake-busy', reason: 'handshake_busy' });
  expect(client.getAuthority()).toBeNull();
  expect(site.activeLinkCount()).toBe(0);
  expect(sockets).toHaveLength(2);
  tick(4_999);
  expect(sockets).toHaveLength(2);
  tick(1);
  expect(sockets).toHaveLength(3);
  expect(ended).not.toHaveBeenCalled();
  expect(client.getAuthority()).toBeNull();
  expect(site.activeLinkCount()).toBe(0);
  client.stop();
});

it('ends the quarantined worker when the site revokes its key', async () => {
  const { client, sockets, site, tick, ended } = pair('quarantine at activation');
  await site.killAll({ revokeKey: true });
  tick(30_000);
  expect(ended).toHaveBeenCalledWith('auth-refused');
  expect(client.readLinkStatus()).toMatchObject({ state: 'auth-refused', reason: 'public-key-revoked' });
  tick(30_000);
  expect(sockets).toHaveLength(2);
  expect(client.getAuthority()).toBeNull();
  expect(site.activeLinkCount()).toBe(0);
});

it.each(['on time', 'blocked', 'address changed after a buffered renewal'])(
  'avoids duplicate quarantine when the peer keeps the old socket (%s)', scenario => {
    const { client, sockets, site, tick, controlState, until, buffer } = pair();
    if (scenario.startsWith('address')) buffer();
    sockets[0].reachable = false;
    until(scenario === 'on time' ? 5800 : 8000);
    tick(50);
    expect(client.getAuthority()).toBeNull();
    expect(site.activeLinkCount()).toBe(1);
    tick(1000);
    expect(controlState.snapshot().quarantined).toBe(false);
    expect(sockets).toHaveLength(1);
    until(45_000);
    expect(site.activeLinkCount()).toBe(0);
    until(46_999);
    expect(sockets).toHaveLength(1);
    until(47_000);
    expect(sockets).toHaveLength(2);
    expect(client.getState()).toBe('ready');
    expect(controlState.snapshot().quarantined).toBe(false);
    client.stop();
  });

it.each(['transport error', 'clock jump', 'jump during expiry'])(
  'returns on the close reply after a local %s on a reachable site', cause => {
    const { client, sockets, site, tick, controlState } = pair();
    if (cause === 'transport error') sockets[0].fail();
    else {
      if (cause === 'jump during expiry') tick(8000);
      client.resumeRecovery();
    }
    tick(50);
    expect(client.getAuthority()).toBeNull();
    expect(site.activeLinkCount()).toBe(0);
    tick(1000);
    expect(sockets).toHaveLength(2);
    expect(client.getState()).toBe('ready');
    expect(controlState.snapshot().quarantined).toBe(false);
    client.stop();
  });

it('keeps the full wait after an explicitly unclean close even with status 1000', () => {
  const { client, sockets, controlState, until } = pair();
  sockets[0].abort();
  until(1000);
  expect(sockets).toHaveLength(1);
  until(46_999);
  expect(sockets).toHaveLength(1);
  until(47_000);
  expect(client.getState()).toBe('ready');
  expect(controlState.snapshot().quarantined).toBe(false);
  client.stop();
});

it('holds a replacement off after a crash between state.applied and state.active', () => {
  const { box, site } = pair('lost');
  expect(site.activeLinkCount()).toBe(1);
  // No more callbacks on the dead process. Only the replacement clock runs.
  let boot = 101_000;
  let tick!: () => void;
  const open = vi.fn(() => ({ send() {}, close() {} }));
  const replacement = new TrunkClient({
    ...box, connector: { open }, enrolment: { ...FAKE_ENROLMENT, nodeId: box.nodeId },
    authorityStore: { ...box, readBootMs: () => boot }, nodeKeyOptions: box,
    contract: createStaticTrunkContractProvider(), catalogue: createEmptyCatalogueSource(),
    clock: { now: () => epoch + boot, setTimeout(fn) { tick = fn; return fn; }, clearTimeout() {} },
  });
  replacement.start();
  expect(open).not.toHaveBeenCalled();
  boot += 46_999;
  tick();
  expect(open).not.toHaveBeenCalled();
  ++boot;
  tick();
  expect(open).toHaveBeenCalledOnce();
  replacement.stop();
});
