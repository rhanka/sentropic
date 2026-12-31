import { HISTORY_CONSENT } from '../../../src/workstation/conversation/consent.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createRemoteAgentSandbox, FAKE_ENROLMENT } from '../fixtures/remote-agent-sandbox.js';
import { handleRemoteKillAsync, handleRemoteOffAsync } from '../../../src/workstation/local/h2a/runtime/mcp/handlers.js';
import { nativeCatalogueSid } from '../../../src/workstation/local/h2a/runtime/remote-agent/catalogue.js';
import { resolveNodeKeyDir } from '../../../src/workstation/local/h2a/runtime/remote-agent/keyring.js';
import {
  remoteRunnerSocketPath, startRemoteRunnerControlServer, writeRemoteRunnerRecord,
} from '../../../src/workstation/local/h2a/runtime/remote-agent/runner-control.js';
import { resolveQualifiedClockPath } from '../../../src/workstation/local/h2a/runtime/remote-agent/qualified-clock-anchor.js';
import { resolveRunnerAuthorityPath } from '../../../src/workstation/local/h2a/runtime/remote-agent/runner-authority-store.js';
import { readRemoteControlKillFlag, remoteControlDurableKill, runRemoteControlVerb, runRemoteControlVerbAsync } from '../../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { readRemoteControlServingState } from '../../../src/workstation/local/h2a/runtime/remote-agent/serving-state.js';
import { readShareAllowlist, setShareOptIn } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { resolveShareRevocationAckPath, resolveShareRevocationSignalPath } from '../../../src/workstation/local/h2a/runtime/remote-agent/share-revocation.js';
import { makeLockRec } from '../../../src/workstation/local/h2a/runtime/local-files/succession-lock.js';
import { resolveRunnerLockPath } from '../../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { readLinkStatusFile, TrunkClient, writeLinkStatusFile } from '../../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { createStaticTrunkContractProvider } from '../../../src/workstation/local/h2a/runtime/remote-agent/trunk-contract.js';
import { createEmptyCatalogueSource, createRemoteUpRunner } from '../../../src/workstation/local/h2a/runtime/remote-agent/up-runner.js';
import { Broker, until } from './broker.js';
import { stalled } from './stalled.js';

const cleanups: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanups.splice(0).reverse()) dispose(); });

function setup(fromEnvironment = false) {
  const sandbox = createRemoteAgentSandbox();
  cleanups.push(() => sandbox.dispose());
  const { root, configDir, env, nodeId } = sandbox;
  const where = { root, configDir: fromEnvironment ? resolveNodeKeyDir({ env }) : configDir, env };
  const share = () => {
    expect(setShareOptIn({ ...where, sid: nativeCatalogueSid('demo'), hostGeneration: 'g', incarnation: 'i',
      liveChat: true, historyConsent: HISTORY_CONSENT }).ok).toBe(true);
    mkdirSync(root + '/remote-control', { recursive: true });
    writeFileSync(resolveRunnerAuthorityPath(where), 'synthetic authority');
    writeFileSync(resolveQualifiedClockPath(root), 'synthetic clock');
  };
  const checkFence = () => {
    expect(readShareAllowlist(where)).toMatchObject({ ok: true, file: { entries: [] } });
    expect(existsSync(resolveRunnerAuthorityPath(where))).toBe(false);
    expect(existsSync(resolveQualifiedClockPath(root))).toBe(false);
  };
  return { where, root, nodeId, share, checkFence };
}

it('withdraws the shares on down even if the link status directory cannot be created', () => {
  const { where, root } = setup();
  expect(setShareOptIn({ ...where, sid: nativeCatalogueSid('demo'), hostGeneration: 'g', incarnation: 'i' }).ok).toBe(true);
  writeFileSync(root + '/remote-control', 'not a directory');
  runRemoteControlVerb('down', where);
  expect(readShareAllowlist(where)).toMatchObject({ ok: true, file: { entries: [] } });
  expect(writeLinkStatusFile(root, { state: 'stopped' })).toEqual({ ok: false });
});

it.each(['off', 'down', 'revoke'])('reports a committed %s awaiting confirmation and accepts a retry', async verb => {
  const { where, root, share, checkFence } = setup();
  share();
  const run = () => runRemoteControlVerbAsync(verb, { ...where, session: nativeCatalogueSid('demo'),
    isInteractive: true, confirm: verb, ackTimeoutMs: 0 });
  await stalled(where, async () => {
    expect(await run()).toMatchObject({ ok: false, reason: 'deny-unconfirmed',
      message: expect.stringMatching(/withdrawal is in force.*retry.*confirm/i) });
    expect(readShareAllowlist(where)).toMatchObject({ ok: true, file: { entries: [] } });
    if (verb === 'down') {
      expect(readLinkStatusFile(root)?.state).toBe('stopped');
      checkFence();
    }
    expect(JSON.parse(readFileSync(resolveShareRevocationSignalPath(where), 'utf8'))).toMatchObject({
      t: 'revoke', sys: 'sig', ...(verb === 'off' ? { sid: nativeCatalogueSid('demo') } : { all: true }),
    });
  });
  expect((await run()).ok).toBe(true);
});

it.each(['kill', 'off'])('delivers %s over the control socket even when a sender has stalled', async verb => {
  const { where, root, share } = setup(true);
  share();
  const socketPath = remoteRunnerSocketPath(where);
  const requests: unknown[] = [];
  const runnerId = 'synthetic-runner';
  const control = await startRemoteRunnerControlServer({ ...where, runnerId, socketPath, handle(request) {
    requests.push(request);
    return { ok: true, op: request.op, running: false, ack: true };
  } });
  if (!control.ok) throw new Error(control.reason);
  cleanups.push(() => control.server.close());
  expect(writeRemoteRunnerRecord(where, { pid: process.pid, runnerId, socketPath })).toBe(true);
  const sid = nativeCatalogueSid('demo');
  await stalled(where, async () => {
    for (const key of ['XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'HOME', 'H2A_REMOTE_CONTROL']) vi.stubEnv(key, where.env[key]);
    vi.stubEnv('H2A_REMOTE_OFF', undefined);
    try {
      const result = verb === 'kill' ? await handleRemoteKillAsync(root) : await handleRemoteOffAsync(root, { session: sid });
      expect(requests).toEqual([verb === 'kill' ? { op: 'stop', reason: 'kill' } : { op: 'revoke-session', sid }]);
      expect(result).toMatchObject({ error: expect.stringMatching(/in force.*retry/i) });
    } finally { vi.unstubAllEnvs(); }
  });
});

it('answers stoppedAll from the MCP off handler under an older agent, without reaching a runner', async () => {
  const { where, root, share } = setup(true);
  share();
  const token = 'a'.repeat(32);
  const lockPath = resolveRunnerLockPath(where);
  mkdirSync(dirname(lockPath), { recursive: true });
  writeFileSync(lockPath, `${JSON.stringify({ pid: process.pid, hostname: hostname(),
    startedAt: '2026-12-26T08:12:00.000Z', token, provenance: makeLockRec(token) })}\n`, { mode: 0o600 });
  for (const key of ['XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR', 'HOME', 'H2A_REMOTE_CONTROL']) vi.stubEnv(key, where.env[key]);
  vi.stubEnv('H2A_REMOTE_OFF', undefined);
  try {
    const pending = handleRemoteOffAsync(root, { session: nativeCatalogueSid('demo') });
    const signalPath = resolveShareRevocationSignalPath(where);
    let seq: number | undefined;
    for (let attempt = 0; attempt < 200 && seq === undefined; attempt += 1) {
      if (existsSync(signalPath)) {
        try { seq = (JSON.parse(readFileSync(signalPath, 'utf8')) as { seq?: number }).seq; } catch { /* still being written */ }
      }
      if (seq === undefined) await new Promise(resolve => setTimeout(resolve, 10));
    }
    expect(seq).toBeTypeOf('number');
    const ackPath = resolveShareRevocationAckPath({ root });
    mkdirSync(dirname(ackPath), { recursive: true, mode: 0o700 });
    writeFileSync(ackPath, `${JSON.stringify({ t: 'revoked', sys: 'ack', seq, at: Date.now(),
      scope: 'default', all: true, channels: [], sids: [] })}\n`, { mode: 0o600 });
    const result = await pending;
    expect(result).toMatchObject({ ok: true, stoppedAll: true, stoppedCount: 1 });
    expect(result).not.toHaveProperty('runnerRevoke');
  } finally { vi.unstubAllEnvs(); }
});

it('reads the kill back and reports only the missing confirmation, without a bye', async () => {
  const { where, root, share, checkFence } = setup();
  share();
  await stalled(where, () => {
    const result = remoteControlDurableKill(root, where);
    expect(result).toMatchObject({ ok: false, flagWritten: true, denyConfirmed: false, reason: 'deny-unconfirmed',
      message: expect.stringMatching(/withdrawal is in force.*retry.*confirm/i) });
    expect(result).not.toHaveProperty('bye');
    expect(readRemoteControlKillFlag(root).kill).toBe(true);
    checkFence();
  });
  expect(remoteControlDurableKill(root, where)).toMatchObject({ ok: true, revoked: 0 });
});

it('explains how to confirm a local kill and cannot resurrect the prior share', async () => {
  const { where, share, checkFence } = setup();
  share();
  await stalled(where, () => {
    expect(runRemoteControlVerb('kill', where)).toMatchObject({ ok: false,
      message: expect.stringMatching(/withdrawal is in force.*retry.*confirm/i) });
  });
  expect(runRemoteControlVerb('reactivate', { ...where, isInteractive: true, confirm: 'reactivate' }).ok).toBe(true);
  checkFence();
});

it.each(['drain', 'kill'])('finishes a real runner %s without waiting for a stalled conversation', async cause => {
  const { where, root, share, checkFence } = setup();
  const broker = new Broker();
  const runner = createRemoteUpRunner({ ...where, contract: createStaticTrunkContractProvider(),
    connector: { open: (_endpoint, handlers) => broker.open(handlers) } });
  cleanups.push(() => runner.stop('cleanup'));
  expect(runner.start()).toMatchObject({ ok: true });
  await until(() => runner.client?.getState() === 'ready');
  share();
  await stalled(where, async () => {
    const wait = vi.spyOn(Atomics, 'wait');
    try {
      if (cause === 'drain') {
        const drained = await runner.drain();
        expect(readRemoteControlServingState(root).serving).toBe(false);
        expect(drained.drained).toBe(false);
        expect(runner.lock).toBeNull();
      } else {
        broker.say({ t: 'kill', ch: 0 });
        expect(readRemoteControlKillFlag(root).kill).toBe(true);
        expect(broker.of('bye')).toHaveLength(0);
        expect(runner.client?.getState()).toBe('killed');
      }
      expect(broker.closed).toBe(true);
      checkFence();
      expect(wait).not.toHaveBeenCalled();
    } finally { wait.mockRestore(); }
  });
});

it('shares one elapsed-time budget across releases and pending unlinks, without delaying bye', async () => {
  const { where } = setup();
  const broker = new Broker();
  let elapsed = 0;
  const release = vi.fn(async () => {
    elapsed = 100;
    return { released: 0, timedOut: false };
  });
  const runner = createRemoteUpRunner({ ...where, contract: createStaticTrunkContractProvider(),
    connector: { open: (_endpoint, handlers) => broker.open(handlers) },
    clock: { now: Date.now, monotonicNow: () => elapsed, setTimeout, clearTimeout: handle => clearTimeout(handle as never) },
    terminalConsumer: { onOpen() {}, stopConversations() {
      elapsed = 40;
      return new Promise<void>(() => {});
    } },
    terminalBridge: { releaseAllLeases: release, openChannels: () => [], servedSids: () => [], revokeLocal: () => [] },
  });
  cleanups.push(() => runner.stop());
  expect(runner.start().ok).toBe(true);
  await until(() => runner.client?.getState() === 'ready');
  const result = await runner.drain('down', { deadlineMs: 100 });
  expect(release).toHaveBeenCalledExactlyOnceWith(60);
  expect(result).toMatchObject({ elapsedMs: 100, byeFlushed: true, drained: false, timedOut: ['conversation'] });
  expect(runner.lock).toBeNull();
});

it('fences an environment kill before dialing even with an unconfirmed sender', async () => {
  const { where, root, nodeId, share, checkFence } = setup();
  share();
  await stalled(where, () => {
    const client = new TrunkClient({ ...where, env: { ...where.env, H2A_REMOTE_OFF: '1' },
      enrolment: { ...FAKE_ENROLMENT, nodeId }, catalogue: createEmptyCatalogueSource(),
      connector: { open: () => { throw new Error('must not dial'); } },
      clock: { now: Date.now, setTimeout: () => 0, clearTimeout: () => undefined } });
    expect(client.start()).toMatchObject({ ok: false, reason: 'killed-by-env' });
    expect(client.getState()).toBe('killed');
    expect(readRemoteControlKillFlag(root).kill).toBe(true);
    checkFence();
  });
});
