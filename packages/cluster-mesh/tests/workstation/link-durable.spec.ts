import { existsSync, readlinkSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { nativeCatalogueSid } from '../../src/workstation/local/h2a/runtime/remote-agent/catalogue.js';
import {
  createShareRevocationController, resolveShareRevocationAckPath, resolveShareRevocationSignalPath, revokeSessionShare,
  SHARE_REVOCATION_ACK_TIMEOUT_MS, SHARE_REVOCATION_WATCH_INTERVAL_MS,
} from '../../src/workstation/local/h2a/runtime/remote-agent/share-revocation.js';
import { persistRevokedInstancesRegistry, readRevokedInstancesRegistry } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-instance.js';
import { readRemoteControlKillFlag, runRemoteControlVerbAsync } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { readRemoteControlServingState } from '../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import {
  readShareOptIn, resolveShareAllowlistFilePath, revokeAllShareOptIns, setShareOptIn, withShareGateDecision,
} from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { createTerminalBridge } from '../../src/workstation/local/h2a/runtime/remote-agent/terminal-bridge.js';
import { controls, identity, settle } from './fixtures/control-link.js';
import { createRemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';
import { epoch, rollingLink } from './fixtures/rolling-link.js';

const io = vi.hoisted(() => ({ sync: vi.fn<(path: string) => void>() }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, fsyncSync(fd: number) {
    io.sync(readlinkSync(`/proc/self/fd/${fd}`));
    fs.fsyncSync(fd);
  } };
});
afterEach(() => io.sync.mockReset());

it('syncs a refused key before its ack and queues both user interrupts behind it', async () => {
  const { attach, acquire, input, frames, send, port } = controls();
  attach(3, identity, () => null);
  acquire(3);
  await settle();
  expect(frames.at(-1)).toMatchObject({ state: 'granted', epoch: 1 });
  frames.length = 0;
  const log = input.getLog(identity.sid, identity.generation, identity.incarnation)!;
  const acksAtSync: number[] = [];
  io.sync.mockImplementation(path => {
    if (path === log.filePath()) acksAtSync.push(frames.length);
  });
  const key = { ...identity, ch: 3, v: 1, t: 'term.in', epoch: 1, origin: 'user', ackThrough: 0 } as const;
  send({ ...key, s: 2, inSeq: 1, dataB64: 'DQ==' });
  send({ ...key, s: 3, inSeq: 2, dataB64: 'Aw==' });
  send({ ...key, s: 4, inSeq: 2, dataB64: 'Aw==' });
  send({ ...key, s: 5, inSeq: 3, dataB64: 'Aw==' });
  send({ ...key, s: 6, inSeq: 4, dataB64: 'Aw==', origin: 'terminal-reply' });
  await settle();
  expect(frames).toMatchObject([
    { inSeq: 1, result: 'refused', reason: 'channel-not-ready' },
    { inSeq: 2, result: 'applied' },
    { inSeq: 2, result: 'applied' },
    { inSeq: 3, result: 'applied' },
    { inSeq: 4, result: 'refused', reason: 'reply-not-allowed' },
  ]);
  // Sync the refusal first, then reserve each new interrupt. The duplicate only gets its ack.
  expect(acksAtSync).toEqual([0, 1, 3]);
  expect(vi.mocked(port.write).mock.calls.map(([, text]) => text)).toEqual(['\x03', '\x03']);
});

it.each([true, false])('waits for closure after the signal rename even if directory sync fails (agent=%s)', async running => {
  const box = createRemoteAgentSandbox();
  const sid = nativeCatalogueSid('demo');
  const signal = resolveShareRevocationSignalPath(box);
  const closed = vi.fn();
  const controller = createShareRevocationController({
    root: box.root, getTermChannels: () => [2], onTermChannelClose: closed,
    onLeaseRelease() {}, onCatalogueRemove() {}, onTermClosed() {},
  });
  let failed = false;
  io.sync.mockImplementation(path => {
    if (!failed && path === dirname(signal) && existsSync(signal)) {
      failed = true;
      throw new Error('simulated directory sync failure after rename');
    }
  });
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
  try {
    expect(setShareOptIn({ ...box, sid, hostGeneration: 'g', incarnation: 'i' }).ok).toBe(true);
    if (running) controller.start();
    const off = runRemoteControlVerbAsync('off', { ...box, session: sid, isInteractive: true, confirm: 'off' });
    expect(failed).toBe(true);
    expect(readShareOptIn({ ...box, sid })).toBeUndefined();
    await vi.advanceTimersByTimeAsync(SHARE_REVOCATION_ACK_TIMEOUT_MS);
    expect(closed).toHaveBeenCalledTimes(running ? 1 : 0);
    expect(await off).toMatchObject({
      ok: true, entryRemoved: true, acked: running,
      ackWaitMs: running ? SHARE_REVOCATION_WATCH_INTERVAL_MS : SHARE_REVOCATION_ACK_TIMEOUT_MS,
      enforcement: running ? 'committed' : 'committed-cleanup-unconfirmed',
    });
    expect(readRemoteControlServingState(box.root)).toMatchObject({ serving: running, requiresFreshUp: !running });
  } finally {
    controller.stop();
    vi.useRealTimers();
    box.dispose();
  }
});

it.each([false, true])('signals only a published withdrawal when the store sync fails (all=%s)', async all => {
  const box = createRemoteAgentSandbox();
  const sid = nativeCatalogueSid('demo');
  const dir = dirname(resolveShareAllowlistFilePath(box));
  const signal = resolveShareRevocationSignalPath(box);
  const closed = vi.fn();
  const controller = createShareRevocationController({
    root: box.root, getServedSids: () => [sid], getTermChannels: () => [2], onTermChannelClose: closed,
    onLeaseRelease() {}, onCatalogueRemove() {}, onTermClosed() {},
  });
  try {
    expect(setShareOptIn({ ...box, sid, hostGeneration: 'g', incarnation: 'i' }).ok).toBe(true);
    const off = () => revokeSessionShare({ ...box, sid, all, ackTimeoutMs: 0 });
    io.sync.mockImplementation(path => {
      if (path.startsWith(join(dir, '.tmp-'))) throw new Error('file sync failed');
    });
    expect(await off()).toMatchObject({ ok: false, reason: 'share-allowlist-unavailable' });
    expect(readShareOptIn({ ...box, sid })).toBeDefined();
    expect(existsSync(signal)).toBe(false);

    io.sync.mockImplementation(path => {
      if (path === dir && !readShareOptIn({ ...box, sid })) throw new Error('directory sync failed');
    });
    const result = await off();
    expect(readShareOptIn({ ...box, sid })).toBeUndefined();
    controller.start();
    expect(closed).toHaveBeenCalledExactlyOnceWith(sid, 2);
    expect(result).toMatchObject({ ok: false, reason: 'deny-unconfirmed', message: expect.stringContaining('directory sync failed') });
  } finally {
    controller.stop();
    box.dispose();
  }
});

it.each([false, true])('releases on published opt-out without peer assistance (crossing close=%s)', async crossing => {
  const box = createRemoteAgentSandbox();
  const target = { id: 'demo', generation: identity.generation, incarnation: identity.incarnation };
  const sid = nativeCatalogueSid(target.id);
  const share = { ...box, sid, hostGeneration: target.generation, incarnation: target.incarnation };
  const release = vi.fn(async () => ({ ...target, controllerEpoch: 2 }));
  const { input, port } = controls({ release });
  const observerClosed = vi.fn();
  const bridge = createTerminalBridge({
    input,
    catalogue: {
      resolveOpen: async () => ({ ...target, sid, nativeId: target.id, socketPath: 'fake', ok: true }),
      onUnavailable: () => () => {},
      withShareAllowed(id, enqueue, frame) { return withShareGateDecision({ ...share, ...frame, sid: id }, enqueue); },
    },
    connectNativeClient: async () => ({
      attachObserver: async () => ({ ...target, role: 'observer', controllerEpoch: 0 }),
      state: async () => ({ ...target, status: 'running', latestSeq: 0, cols: 80, rows: 24,
        holderKind: 'none', exit: null, stopSignal: null, controlled: false }),
      readOutput: async () => ({ ...target, latestSeq: 0, gap: null, chunks: [] }),
      close: observerClosed,
    }),
  });
  const { send, client, advance, sent } = await rollingLink({ terminalConsumer: bridge }, 120_000, box);
  const controller = createShareRevocationController({
    root: box.root, getTermChannels: id => bridge.revokeLocal(id, readShareOptIn({ ...box, sid: id })),
    onLeaseRelease() {}, onTermChannelClose() {}, onCatalogueRemove() {}, onTermClosed() {},
  });
  try {
    const result = setShareOptIn(share);
    if (!result.ok) throw new Error(result.message);
    const address = { sid, ch: 3, shareRevision: result.entry.shareRevision };
    send('term.open', { ...address, mode: 'observe', afterSeq: null, receivedSegBytes: 0 });
    await settle();
    send('term.ctl', { ...identity, ...address, action: 'acquire' });
    await settle();
    expect(input.heldLeaseCount()).toBe(1);
    const dir = dirname(resolveShareAllowlistFilePath(box));
    io.sync.mockImplementation(path => {
      if (path === dir && !readShareOptIn(share)) throw new Error('directory sync failed');
    });
    await revokeSessionShare({ ...box, sid, ackTimeoutMs: 0 });
    expect(readShareOptIn(share)).toBeUndefined();
    controller.start();
    await settle();
    expect(input.heldLeaseCount()).toBe(0);
    expect(release).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: target.id, epoch: 1 }));
    expect(port.close).toHaveBeenCalledOnce();
    expect(observerClosed).toHaveBeenCalledOnce();
    expect(bridge.servedSids()).toEqual([]);
    expect(sent.slice(-2)).toEqual(['err', 'term.close']);
    if (crossing) {
      advance(5000, false);
      send('term.close', { ch: 3, sid });
      expect(client.getDroppedLateRecordCount()).toBe(1);
      expect(release).toHaveBeenCalledOnce();
    }
    expect(client.getState()).toBe('ready');
  } finally {
    controller.stop();
    client.stop();
    bridge.dispose();
  }
});

it.each(['single', 'all', 'failed sig', 'failed ack'])('syncs the signal and acknowledgement around closure (%s)', async mode => {
  const box = createRemoteAgentSandbox();
  const sid = nativeCatalogueSid('demo');
  const paths = { sig: resolveShareRevocationSignalPath(box), ack: resolveShareRevocationAckPath(box) };
  const steps: string[] = [];
  const controller = createShareRevocationController({
    root: box.root, getServedSids: () => [sid], getTermChannels: () => [2],
    onLeaseRelease() {}, onCatalogueRemove() {}, onTermClosed() {},
    onTermChannelClose() { steps.push('closed'); },
  });
  io.sync.mockImplementation(path => {
    if (!path.startsWith(dirname(paths.sig))) return;
    if (statSync(path).isFile()) {
      const { sys }: { sys: unknown } = JSON.parse(readFileSync(path, 'utf8'));
      if (sys !== 'sig' && sys !== 'ack') return;
      if (!existsSync(paths[sys])) steps.push(sys);
      if (mode === 'failed ' + sys) throw new Error('simulated file sync failure');
    } else {
      for (const [sys, target] of Object.entries(paths)) {
        if (path === dirname(target) && existsSync(target) && steps.at(-1) === sys) steps.push(sys + ' directory');
      }
    }
  });
  try {
    const result = await revokeSessionShare({ ...box, sid, all: mode === 'all', ackTimeoutMs: 0 });
    expect(result).toMatchObject({ ok: true, acked: false });
    controller.start();
    if (mode === 'failed sig') {
      expect(steps).toEqual(['sig']);
      expect(existsSync(paths.sig)).toBe(false);
      return;
    }
    const order = ['sig', 'sig directory', 'closed', 'ack'];
    expect(steps).toEqual(mode === 'failed ack' ? order : [...order, 'ack directory']);
    expect(controller.isRevoked(sid)).toBe(true);
    expect(existsSync(paths.ack)).toBe(mode !== 'failed ack');
    for (const path of Object.values(paths)) if (existsSync(path)) expect(statSync(path).mode & 0o777).toBe(0o600);
  } finally {
    controller.stop();
    box.dispose();
  }
});

it.each(['quiet', 'kill'])('coalesces revocations past the cap and keeps every denial through %s', async end => {
  const { box, advance, send, sent, client } = await rollingLink();
  const ids = [1, 2, 3, 4].map(i => 'i-' + String(i).repeat(32));
  const writes: string[][] = [];
  io.sync.mockImplementation(path => {
    if (!path.startsWith(join(box.root, 'remote-control', '.revoked-instances.'))) return;
    writes.push([...sent]);
    advance(2100, false);
  });
  advance(8000);
  for (const [n, instanceId] of ids.entries()) {
    send('instance.revoked', { instanceId, stateRevision: n + 2, revokedBy: 'user', revokedAt: new Date(epoch).toISOString() });
    expect(client.getAuthority()).toBeNull();
  }
  expect(writes).toEqual([[]]);
  if (end === 'kill') send('kill', { killId: 'stop' });
  else advance(50);
  expect(writes).toEqual([[], []]);
  expect(sent).toEqual(end === 'kill' ? ['bye'] : []);
  expect(Object.values(readRevokedInstancesRegistry(box.root).entries)).toEqual([{ stateRevision: 5, revoked: ids }]);
  expect(client.getState()).toBe(end === 'kill' ? 'killed' : 'disconnected');
});

it.each(['quiet', 'kill', 'failed sync'])('keeps denials in a fenced initial sync through %s', async end => {
  const { box, advance, send, sent, client, peer, welcome } = await rollingLink();
  peer.onClose('ws-close-1000');
  advance(1000);
  welcome(2);
  expect(client.getState()).toBe('syncing');
  sent.length = 0;
  advance(5800);
  const ids = ['3', '4'].map(digit => 'i-' + digit.repeat(32));
  const writes: string[][] = [];
  io.sync.mockImplementation(path => {
    if (!path.startsWith(join(box.root, 'remote-control', '.revoked-instances.'))) return;
    writes.push([...sent]);
    advance(2100, false);
    if (end === 'failed sync' && writes.length > 1) throw new Error('disk unavailable');
  });
  for (const [i, instanceId] of ids.entries()) {
    send('instance.revoked', { instanceId, stateRevision: 5 - i, revokedBy: 'user', revokedAt: new Date(epoch).toISOString() });
  }
  if (end === 'quiet') advance(50);
  else send('kill', { killId: 'stop' });
  expect(writes).toEqual([[], []]);
  expect(sent).toEqual(end === 'kill' ? ['bye'] : []);
  if (end !== 'quiet') expect(readRemoteControlKillFlag(box.root).kill).toBe(true);
  expect(Object.values(readRevokedInstancesRegistry(box.root).entries)).toEqual([
    { stateRevision: 5, revoked: end === 'failed sync' ? ids.slice(0, 1) : ids },
  ]);
});

it('withholds the kill reply when the first denial is still not durable', async () => {
  const { box, advance, send, sent } = await rollingLink();
  advance(8000);
  io.sync.mockImplementation(path => {
    if (path.startsWith(join(box.root, 'remote-control', '.revoked-instances.'))) throw new Error('disk unavailable');
  });
  send('instance.revoked', { instanceId: 'i-' + '6'.repeat(32), stateRevision: 2, revokedBy: 'user', revokedAt: new Date(epoch).toISOString() });
  send('kill', { killId: 'stop' });
  expect(readRemoteControlKillFlag(box.root).kill).toBe(true);
  expect(sent).toEqual([]);
});

it.each([75, 6500])('scans past a %i ms revocation sync even when timers run before the next frame', async delay => {
  const { box, advance, renew, send, sent, client, open } = await rollingLink();
  const instanceId = 'i-' + '2'.repeat(32);
  const seen: string[] = [];
  io.sync.mockImplementation(path => {
    if (!path.startsWith(join(box.root, 'remote-control', '.revoked-instances.'))) return;
    seen.push(client.getState());
    advance(delay, false);
  });
  advance(8000);
  renew(9800);
  send('instance.revoked', { instanceId, stateRevision: 5, revokedBy: 'user', revokedAt: new Date(epoch).toISOString() });
  advance(0);
  send('ping', { at: epoch + 7000 });
  send('kill', { killId: 'stop' });
  advance(60_000);
  expect(readRemoteControlKillFlag(box.root).kill).toBe(true);
  expect(seen).toEqual(['disconnected']);
  expect(Object.values(readRevokedInstancesRegistry(box.root).entries)).toEqual([{ stateRevision: 5, revoked: [instanceId] }]);
  expect(sent).toEqual(['bye']);
  expect(open).toHaveBeenCalledTimes(1);
});

// A list already empty on disk denies every share. The kill has no other denial to sync.
it.each([true, false])('acknowledges a kill only if no share denial fails to sync after the flag (one share=%s)', async shared => {
  const { box, store, send, sent } = await rollingLink();
  const shares = resolveShareAllowlistFilePath(store);
  const share = { ...store, sid: nativeCatalogueSid('demo'), hostGeneration: 'g', incarnation: 'i' };
  expect((shared ? setShareOptIn(share) : revokeAllShareOptIns(store)).ok).toBe(true);
  const seen: boolean[] = [];
  io.sync.mockImplementation(path => {
    if (path.startsWith(join(shares, '..', '.tmp-'))) {
      seen.push(readRemoteControlKillFlag(box.root).kill);
      throw new Error('simulated crash before publishing share denial');
    }
  });
  send('kill', { killId: 'stop' });
  rmSync(box.env.XDG_RUNTIME_DIR!, { recursive: true });
  expect(sent).toEqual(shared ? [] : ['bye']);
  expect(seen).toEqual(shared ? [true] : []);
  expect(readRemoteControlKillFlag(box.root).kill).toBe(true);
  expect(JSON.parse(readFileSync(shares, 'utf8')).entries).toHaveLength(shared ? 1 : 0);
});

it('syncs revocations before publication and preserves the higher revision on old writes', async () => {
  const { box } = await rollingLink();
  const dir = join(box.root, 'remote-control');
  const writes: string[] = [];
  io.sync.mockImplementation(path => {
    if (path.startsWith(join(dir, '.revoked-instances.'))) writes.push('file');
    if (path === dir && writes.at(-1) === 'file') writes.push('directory');
  });
  const revoke = (n: number) => persistRevokedInstancesRegistry(box.root, 'scope', ['i-' + String(n).repeat(32)], { stateRevision: n });
  expect(revoke(7).ok && revoke(3).ok).toBe(true);
  rmSync(box.env.XDG_RUNTIME_DIR!, { recursive: true });
  expect(readRevokedInstancesRegistry(box.root).entries.scope).toEqual({
    stateRevision: 7, revoked: ['i-' + '3'.repeat(32), 'i-' + '7'.repeat(32)],
  });
  expect(writes).toEqual(['file', 'directory', 'file', 'directory']);
});
