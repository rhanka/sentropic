import * as control from "../../src/workstation/local/h2a/runtime/remote-agent/runner-control.js";
import * as durable from '../../src/workstation/local/h2a/runtime/identity/durable.js';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { nativeCatalogueSid } from '../../src/workstation/local/h2a/runtime/remote-agent/catalogue.js';
import { productionUpWiring } from '../../src/workstation/local/h2a/runtime/remote-agent/cli-up-runner.js';
import { procStartInfo } from '../../src/workstation/local/h2a/runtime/local-files/succession-lock.js';
import { readRemoteRunnerRecord, remoteRunnerRecordPath, writeRemoteRunnerRecord } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-control.js';
import { stopDetachedRunner } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-detached.js';
import { acquireRunnerLock } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { startRemoteRunnerWorker } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-worker.js';
import { remoteControlKillFlagFile, runRemoteControlVerb, setRemoteControlKillFlag } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { disableRemoteControlServing, resolveShareServingStatePath, stopStamp } from '../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { setShareOptIn, shareStoreStamp } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { publishTrunkPongAnchorBootMs, readTrunkPongAnchorBootMs } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-pong-anchor.js';
import { readLinkStatusFile, writeLinkStatusFile, type TrunkConnectionHandlers } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { createRemoteAgentSandbox, FAKE_ENROLMENT } from './fixtures/remote-agent-sandbox.js';
import { withHandoff } from '../../src/workstation/conversation/handoff.js';
import { resolveExclusionsDir } from '../../src/workstation/local/h2a/runtime/remote-agent/exclusions.js';

function setup() {
  const box = createRemoteAgentSandbox();
  vi.stubEnv('XDG_RUNTIME_DIR', box.env.XDG_RUNTIME_DIR);
  onTestFinished(() => { vi.unstubAllEnvs(); box.dispose(); });
  return box;
}

it.each(['endpoint', 'enrolment', 'contract', 'socket', 'record', 'kill', 'latch', 'transport', 'disabled'])(
  'preserves local state on a refused start (%s)', async failure => {
    const box = setup();
    expect(setShareOptIn({ ...box, sid: nativeCatalogueSid('demo'), hostGeneration: 'g', incarnation: 'i' }).ok).toBe(true);
    const pairing = join(box.configDir, 'enrolment-record.json');
    writeFileSync(pairing, 'fixture');
    const kill = remoteControlKillFlagFile(box.root);
    const latch = resolveShareServingStatePath(box.root);
    setRemoteControlKillFlag(box.root);
    disableRemoteControlServing(box.root);
    publishTrunkPongAnchorBootMs(box.root, 0);
    if (failure === 'endpoint') box.env.H2A_REMOTE_ENDPOINT = 'http://invalid';
    if (failure === 'enrolment') delete box.env.H2A_REMOTE_ENROLMENT_REF;
    if (failure === 'socket') box.env.XDG_RUNTIME_DIR = '/tmp/h2a-refused';
    if (failure === 'record') mkdirSync(remoteRunnerRecordPath(box));
    if (failure === 'disabled') box.env.H2A_REMOTE_CONTROL = '0';
    if (failure === 'kill' || failure === 'latch') {
      const path = failure === 'kill' ? kill : latch;
      unlinkSync(path);
      mkdirSync(path);
    }
    const snapshot = () => ({
      shares: shareStoreStamp(box), pairing: readFileSync(pairing, 'utf8'),
      kill: failure === 'kill' ? null : readFileSync(kill, 'utf8'),
      latch: failure === 'latch' ? null : readFileSync(latch, 'utf8'),
      pong: readTrunkPongAnchorBootMs(box.root), record: readRemoteRunnerRecord(box),
    });
    const before = snapshot();
    const open = vi.fn(() => { throw new Error('transport unavailable'); });
    const wiring = { ...productionUpWiring(box), connector: { open } };
    if (failure === 'contract') delete wiring.contract;
    const result = await startRemoteRunnerWorker({ ...box, wiring });
    if (result.ok) result.cleanup();
    expect(result.ok).toBe(false);
    if (failure !== 'transport') expect(open).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
    const next = acquireRunnerLock({ ...box, waitMs: 0 });
    if (next.ok) next.handle.release();
    expect(next.ok).toBe(true);
  },
);

it('refuses before withdrawing shares when a previous sender cannot finish', async () => {
  const box = setup();
  expect(setShareOptIn({ ...box, sid: nativeCatalogueSid('demo'), hostGeneration: 'g', incarnation: 'i' }).ok).toBe(true);
  const stamp = shareStoreStamp(box);
  await withHandoff(resolveExclusionsDir(box), box.root, async current => {
    const wiring = { ...productionUpWiring(box), connector: { open: () => ({ close() {}, send() {} }) } };
    const worker = await startRemoteRunnerWorker({ ...box, wiring });
    if (worker.ok) worker.cleanup();
    expect(worker).toMatchObject({ ok: false, reason: 'deny-unconfirmed' });
    expect(shareStoreStamp(box)).toBe(stamp);
    expect(current()).toBe(true);
  });
});

it('replays a hello received during the first open and answers it once after admission', async () => {
  const box = setup();
  const wiring = productionUpWiring(box);
  const contract = wiring.contract!;
  const sent: { published: boolean; frame: Uint8Array }[] = [];
  const published = () => readRemoteRunnerRecord(box) !== null;
  let publishedAtOpen = false;
  const open = vi.fn((_url: string, peer: TrunkConnectionHandlers) => {
    publishedAtOpen = published();
    peer.onMessage(contract.encodeFrame({ v: 1, t: 'hello', ch: 0, s: 1, ...FAKE_ENROLMENT,
      nonce: Buffer.alloc(32, 1).toString('base64url'), serverTime: Date.now(), protocolVersions: [1, 2] }));
    return { send(frame: Uint8Array) { sent.push({ published: published(), frame }); }, close() {} };
  });
  const worker = await startRemoteRunnerWorker({ ...box, wiring: { ...wiring, connector: { open } } });
  try {
    expect(worker).toMatchObject({ ok: true });
    expect(open).toHaveBeenCalledOnce();
    expect(publishedAtOpen).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0].published).toBe(true);
    expect(contract.decodeFrame(sent[0].frame)).toMatchObject({
      ok: true, record: { t: 'auth', s: 1, nodeId: box.nodeId },
    });
  } finally { if (worker.ok) worker.cleanup(); }
});

it('honours a local kill that arrives while the first socket opens', async () => {
  const box = setup();
  expect(setShareOptIn({ ...box, sid: nativeCatalogueSid('demo'), hostGeneration: 'g', incarnation: 'i' }).ok).toBe(true);
  const stamp = shareStoreStamp(box);
  const open = () => {
    setRemoteControlKillFlag(box.root);
    return { send() {}, close() {} };
  };
  const worker = await startRemoteRunnerWorker({ ...box, wiring: { ...productionUpWiring(box), connector: { open } } });
  if (worker.ok) worker.cleanup();
  expect(worker.ok).toBe(false);
  expect(shareStoreStamp(box)).toBe(stamp);
  expect(readFileSync(remoteControlKillFlagFile(box.root), 'utf8')).toBeTruthy();
});

it('does not replace a live address whose slot has disappeared', async () => {
  const box = setup();
  const record = { pid: process.pid, runnerId: 'owner', socketPath: join(box.base, 'control') };
  expect(writeRemoteRunnerRecord(box, record)).toBe(true);
  const open = vi.fn(() => ({ send() {}, close() {} }));
  const result = await startRemoteRunnerWorker({ ...box, wiring: { ...productionUpWiring(box), connector: { open } } });
  if (result.ok) result.cleanup();
  expect(result.ok).toBe(false);
  expect(readRemoteRunnerRecord(box)).toEqual(record);
  expect(open).not.toHaveBeenCalled();
});

it('refuses a stop addressed to a predecessor before shutting down the listener', async () => {
  const box = setup();
  const bind = control.startRemoteRunnerControlServer;
  const listener = vi.spyOn(control, 'startRemoteRunnerControlServer').mockImplementationOnce(options => bind({ ...options, onAnswered() {} }));
  onTestFinished(() => listener.mockRestore());
  const open = () => ({ send() {}, close() {} });
  const worker = await startRemoteRunnerWorker({ ...box, wiring: { ...productionUpWiring(box), connector: { open } } });
  if (!worker.ok) throw new Error(worker.reason);
  try {
    const current = readRemoteRunnerRecord(box)!;
    for (const predecessor of [
      { ...current, runnerId: 'predecessor' },
      { ...current, provenance: { ...current.provenance!, token: 'b'.repeat(32) } },
    ]) {
      expect(writeRemoteRunnerRecord(box, predecessor)).toBe(true);
      const stopped = await stopDetachedRunner({ ...box, reason: 'kill', commitLocalStateOnly: true }, () => {
        expect(writeRemoteRunnerRecord(box, current)).toBe(true);
        return {};
      });
      expect(stopped).toMatchObject({ stopped: false, via: 'none', response: { reason: 'worker-mismatch' } });
      expect(await control.sendRemoteRunnerControl({ ...box, timeoutMs: 1000 }, { op: 'status' })).toMatchObject({ ok: true, running: true });
    }
  } finally { worker.cleanup(); }
});

it.each(['a1'.repeat(16), ''].flatMap(id =>
  ['exited', 'exited with stale address', 'alive', 'wrong start', 'unknown start', 'wrong pid', 'successor', 'live successor'].map(mode => ({ id, mode }))))(
  'confirms a kill racing socket teardown only for the exact worker ($mode, machine-id "$id")', async ({ id, mode }) => {
    const box = setup();
    // me() caches the machine identity. Give each case a fresh reader and keep /proc real.
    vi.resetModules();
    vi.doMock('node:fs', async (original) => {
      const fs = await original<typeof import('node:fs')>();
      return {
        ...fs, default: fs,
        readFileSync: (path: string, ...rest: []) => path === '/etc/machine-id' ? id : fs.readFileSync(path, ...rest),
      };
    });
    onTestFinished(() => { vi.doUnmock('node:fs'); vi.resetModules(); });
    const runner = await import('../../src/workstation/local/h2a/runtime/remote-agent/runner-detached.js');
    const control = await import('../../src/workstation/local/h2a/runtime/remote-agent/runner-control.js');
    const locks = await import('../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js');
    const slot = locks.acquireRunnerLock(box);
    if (!slot.ok) throw new Error(slot.message);
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { env: box.env });
    const exited = once(child, 'exit');
    const next = mode === 'live successor' ? spawn(process.execPath, ['-e', 'process.stdin.resume()'], { env: box.env }) : undefined;
    const nextExit = next && once(next, 'exit');
    const signal = next && vi.spyOn(control, 'killRunnerWorkerProcessGroup').mockImplementation(() => {
      // An exit after the fallback recheck can only prove the successor died.
      next.stdin.end();
      return false;
    });
    const send = vi.spyOn(control, 'sendRemoteRunnerControl');
    try {
      const pid = child.pid!;
    const lock = JSON.parse(readFileSync(slot.handle.path, 'utf8'));
      expect(lock.provenance.hostKind).toBe(id ? 'machine-id' : 'weak');
      const start = procStartInfo(pid)?.start;
      expect(start).toBeTruthy();
      lock.pid = lock.provenance.pid = mode === 'wrong pid' ? process.pid : pid;
      lock.provenance.start = mode === 'wrong start' ? 'proc:1' : mode === 'unknown start' ? null : start;
      writeFileSync(slot.handle.path, JSON.stringify(lock));
      expect(writeRemoteRunnerRecord(box, { pid, runnerId: 'worker', socketPath: join(box.base, 'control') })).toBe(true);
      send.mockImplementationOnce(async () => {
        expect(() => readFileSync(remoteControlKillFlagFile(box.root), 'utf8')).not.toThrow();
        slot.handle.release();
        if (mode !== 'exited with stale address') control.clearRemoteRunnerRecord(box);
        if (mode === 'successor') writeRemoteRunnerRecord(box, { pid, runnerId: 'next', socketPath: join(box.base, 'next') });
        if (next) {
          const replacement = locks.acquireRunnerLock(box);
          if (!replacement.ok) throw new Error(replacement.message);
          onTestFinished(() => replacement.handle.release());
          const nextPid = next.pid!;
          const nextLock = JSON.parse(readFileSync(replacement.handle.path, 'utf8'));
          nextLock.pid = nextLock.provenance.pid = nextPid;
          nextLock.provenance.start = procStartInfo(nextPid)?.start;
          writeFileSync(replacement.handle.path, JSON.stringify(nextLock));
          expect(writeRemoteRunnerRecord(box, { pid: nextPid, runnerId: 'next', socketPath: join(box.base, 'next') })).toBe(true);
          expect(runner.resolveDetachedRunnerIdentity(box)).toMatchObject({ pid: nextPid, token: nextLock.token });
        } else if (mode !== 'alive') child.stdin.end();
        if (mode === 'exited with stale address' || (!id && mode === 'exited')) await exited;
        return { ok: false, op: 'stop', reason: 'socket-error' };
      });
      const result = await runner.stopDetachedRunner({ ...box, reason: 'kill' }, () => ({ killFlagFile: setRemoteControlKillFlag(box.root) }));
      expect(child.signalCode).toBeNull();
      expect(result).toMatchObject(mode.startsWith('exited') ? { stopped: true, via: 'socket', response: { reason: 'socket-error' } }
        : { stopped: false, via: 'none', response: { reason: 'socket-error' } });
      if (mode === 'exited with stale address') {
        expect(control.readRemoteRunnerRecord(box)).toMatchObject({ pid, runnerId: 'worker' });
        expect(control.runnerMayBeRunning(box)).toBe(false);
        expect(runner.resolveDetachedRunnerIdentity(box)).toBeUndefined();
      }
      if (next) {
        expect(signal).not.toHaveBeenCalled();
        expect(control.readRemoteRunnerRecord(box)).toMatchObject({ pid: next.pid, runnerId: 'next' });
        expect([child.exitCode, next.exitCode]).toEqual([null, null]);
      }
    } finally {
      send.mockRestore();
      signal?.mockRestore();
      child.stdin.end();
      next?.stdin.end();
      await Promise.all([exited, nextExit]);
    }
  });

it.each(['missing', 'unreachable'])('down refuses to confirm a live owner when the address is %s', async mode => {
  const box = setup();
  const slot = acquireRunnerLock(box);
  if (!slot.ok) throw new Error(slot.message);
  try {
    if (mode === 'unreachable') writeRemoteRunnerRecord(box, {
      pid: process.pid, runnerId: 'owner', socketPath: join(box.base, 'absent'),
    });
    const prior = { state: 'ready' as const, updatedAt: 123 };
    writeLinkStatusFile(box.root, prior);
    const result = runRemoteControlVerb('down', { ...box, stopAgent: () => false });
    const stopped = await stopDetachedRunner({ ...box, reason: 'down' });
    expect(stopped.stopped).toBe(false);
    expect(result).toMatchObject({ ok: false, reason: 'stop-unconfirmed', message: 'Could not confirm that Remote stopped.' });
    expect(readLinkStatusFile(box.root)).toEqual(prior);
  } finally { slot.handle.release(); }
});

it.each(['down', 'kill', 'flag alone'])('keeps %s between socket bind and runner start', async mode => {
  const box = setup();
  disableRemoteControlServing(box.root);
  const bind = control.startRemoteRunnerControlServer;
  const spy = vi.spyOn(control, 'startRemoteRunnerControlServer').mockImplementationOnce(async options => {
    const bound = await bind({ ...options, onAnswered() {} });
    if (!bound.ok) throw new Error(bound.reason);
    expect(readRemoteRunnerRecord(box)).toBeNull();
    if (mode !== 'down') setRemoteControlKillFlag(box.root);
    if (mode !== 'flag alone') {
      const answer = await control.sendRemoteRunnerControl({ ...box, timeoutMs: 1000 }, { op: 'stop', reason: mode });
      expect(answer).toMatchObject({ ok: true, running: false });
    }
    return bound;
  });
  onTestFinished(() => { spy.mockRestore(); });
  const open = () => ({ send() {}, close() {} });
  const worker = await startRemoteRunnerWorker({ ...box, wiring: { ...productionUpWiring(box), connector: { open } } });
  try {
    expect(spy).toHaveBeenCalledOnce();
    expect(worker).toMatchObject({ ok: false, reason: 'local-stop-changed' });
    expect(JSON.parse(readFileSync(resolveShareServingStatePath(box.root), 'utf8')).serving).toBe(false);
    if (mode !== 'down') expect(readFileSync(remoteControlKillFlagFile(box.root), 'utf8')).toBeTruthy();
  } finally { if (worker.ok) worker.cleanup(); }
});

it('keeps a kill committed during publication', async () => {
  const box = setup();
  disableRemoteControlServing(box.root);
  const publish = control.writeRemoteRunnerRecord;
  const spy = vi.spyOn(control, 'writeRemoteRunnerRecord').mockImplementationOnce((options, record) => {
    const written = publish(options, record);
    setRemoteControlKillFlag(box.root);
    return written;
  });
  onTestFinished(() => { spy.mockRestore(); });
  const open = () => ({ send() {}, close() {} });
  const worker = await startRemoteRunnerWorker({ ...box, wiring: { ...productionUpWiring(box), connector: { open } } });
  try {
    expect(spy).toHaveBeenCalledOnce();
    expect(worker).toMatchObject({ ok: false, reason: 'local-stop-changed' });
    expect(readFileSync(remoteControlKillFlagFile(box.root), 'utf8')).toBeTruthy();
    expect(JSON.parse(readFileSync(resolveShareServingStatePath(box.root), 'utf8')).serving).toBe(false);
  } finally { if (worker.ok) worker.cleanup(); }
});

it('kill preserves a legacy address with an unverified live pid', async () => {
  const box = setup();
  const legacy = { pid: process.pid, runnerId: 'legacy', socketPath: join(box.base, 'absent') };
  expect(writeRemoteRunnerRecord(box, legacy)).toBe(true);
  const result = await stopDetachedRunner({ ...box, reason: 'kill' }, () => ({ killFlagFile: setRemoteControlKillFlag(box.root) }));
  expect(result).toMatchObject({ stopped: false, via: 'none' });
  expect(readRemoteRunnerRecord(box)).toEqual(legacy);
  expect(runRemoteControlVerb('down', box)).toMatchObject({ ok: false, reason: 'stop-unconfirmed' });
});

it.each(['kill', 'down'])('keeps a %s after spawn but before worker entry', async mode => {
  const box = setup();
  disableRemoteControlServing(box.root, Date.now(), 'down');
  box.env.H2A_REMOTE_UP_STAMP = stopStamp(box.root);
  if (mode === 'kill') setRemoteControlKillFlag(box.root);
  else expect(runRemoteControlVerb('down', box)).toMatchObject({ ok: true });
  const open = vi.fn(() => ({ send() {}, close() {} }));
  const worker = await startRemoteRunnerWorker({ ...box, wiring: { ...productionUpWiring(box), connector: { open } } });
  if (worker.ok) worker.cleanup();
  expect(worker).toMatchObject({ ok: false, reason: 'local-stop-changed' });
  expect(open).not.toHaveBeenCalled();
  if (mode === 'kill') expect(readFileSync(remoteControlKillFlagFile(box.root), 'utf8')).toBeTruthy();
});

it.each(['down', 'up'])('fails closed when %s cannot write serving.json', async mode => {
  const box = setup();
  disableRemoteControlServing(box.root, Date.now(), 'down');
  if (mode === 'up') setRemoteControlKillFlag(box.root);
  const write = durable.replaceDurably;
  const spy = vi.spyOn(durable, 'replaceDurably').mockImplementation((...args) => {
    if (args[1] === resolveShareServingStatePath(box.root)) throw new Error('ENOSPC');
    write(...args);
  });
  onTestFinished(() => { spy.mockRestore(); });
  if (mode === 'down') {
    expect(runRemoteControlVerb('down', box)).toMatchObject({
      ok: false, reason: 'deny-unconfirmed', message: expect.stringContaining('concurrent up'),
    });
    return;
  }
  const open = () => ({ send() {}, close() {} });
  const worker = await startRemoteRunnerWorker({ ...box, wiring: { ...productionUpWiring(box), connector: { open } } });
  if (worker.ok) worker.cleanup();
  expect(worker).toMatchObject({ ok: false, message: 'ENOSPC' });
  expect(readFileSync(remoteControlKillFlagFile(box.root), 'utf8')).toBeTruthy();
});
