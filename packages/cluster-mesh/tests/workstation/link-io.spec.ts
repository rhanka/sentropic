import { mkdirSync, readFileSync, readlinkSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { readRunnerAuthority, resolveRunnerAuthorityPath } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-authority-store.js';
import { createNativeEffectGate } from '../../src/workstation/local/h2a/runtime/remote-agent/native-effect-gate.js';
import { acquireRunnerLock } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { readPublishedQualifiedClock, resolveQualifiedClockPath } from '../../src/workstation/local/h2a/runtime/remote-agent/qualified-clock-anchor.js';
import { readTrunkPongAnchorBootMs, resolveTrunkPongAnchorPath } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-pong-anchor.js';
import { resolveExclusionsDir } from '../../src/workstation/local/h2a/runtime/remote-agent/exclusions.js';
import { readRemoteControlKillFlag, remoteControlDurableKill } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { linkStatusFilePath, readLinkStatusFile, writeLinkStatusFile } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { createRemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';
import { epoch, identity, rollingLink } from './fixtures/rolling-link.js';

const probe = vi.hoisted(() => vi.fn<(path: string) => void>());
const clearing = vi.hoisted(() => vi.fn<(operation: string, path: string) => void>());
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, readFileSync(path: string, options: BufferEncoding) {
    clearing('read', path);
    return fs.readFileSync(path, options);
  }, rmSync(path: string, options: Parameters<typeof fs.rmSync>[1]) {
    clearing('remove', path);
    fs.rmSync(path, options);
  }, fsyncSync(fd: number) {
    probe(readlinkSync(`/proc/self/fd/${fd}`));
    fs.fsyncSync(fd);
  }, renameSync(from: string, to: string) {
    probe(to);
    fs.renameSync(from, to);
  } };
});

function locations() {
  const sandbox = createRemoteAgentSandbox();
  onTestFinished(() => sandbox.dispose());
  const base = sandbox.env.XDG_RUNTIME_DIR!;
  vi.stubEnv('XDG_RUNTIME_DIR', base);
  return { base };
}

afterEach(() => { probe.mockReset(); clearing.mockReset(); vi.unstubAllEnvs(); });

it('does not open another connection if the crash guard cannot replace the previous anchor', async () => {
  const { peer, open, box, advance, client } = await rollingLink();
  const anchor = resolveTrunkPongAnchorPath(box.root);
  peer.onClose('ws-close-1000');
  probe.mockImplementation(path => { if (path === anchor) throw new Error('disk unavailable'); });
  advance(1000);
  expect(open).toHaveBeenCalledOnce();
  expect(client.getAuthority()).toBeNull();
  probe.mockReset();
  advance(2000);
  expect(open).toHaveBeenCalledTimes(2);
  client.stop();
});

it.each(['read', 'replace', 'remove'])('finishes the fence and durable kill despite failed marker or slot %s', async fault => {
  const box = createRemoteAgentSandbox();
  vi.stubEnv('XDG_RUNTIME_DIR', box.env.XDG_RUNTIME_DIR);
  const onAudit = vi.fn();
  const { advance, send, sent, client, store } = await rollingLink({ onAudit }, 120_000, box);
  const disk = join(resolveExclusionsDir(box), 'runner-authority.json');
  const marker = readFileSync(disk, 'utf8');
  const slot = resolveRunnerAuthorityPath(store);
  let failures = 0;
  function fail() {
    failures++;
    throw Object.assign(new Error(fault), { code: fault === 'replace' ? 'ENOSPC' : 'EACCES' });
  }
  if (fault === 'replace') {
    rmSync(dirname(slot), { recursive: true });
    probe.mockImplementation(path => { if (path === disk) fail(); });
  } else {
    clearing.mockImplementation((op, path) => {
      if (op === fault && path === (op === 'read' ? disk : slot)) fail();
    });
  }
  advance(8000);
  expect(failures).toBeGreaterThan(0);
  expect(client.getAuthority()).toBeNull();
  send('kill', { killId: 'queued' });
  expect(readRemoteControlKillFlag(box.root).kill).toBe(true);
  expect(client.getState()).toBe('killed');
  // Only a failed unlink can be recovered here by rotating the marker.
  if (fault === 'remove') expect(sent).toEqual(['bye']);
  else {
    expect(sent).toEqual([]);
    expect(onAudit).toHaveBeenCalledWith(expect.objectContaining({ kind: 'kill-unconfirmed', reason: 'deny-unconfirmed' }));
  }
  clearing.mockReset();
  expect(readFileSync(disk, 'utf8')).toBe(marker);
  if (fault !== 'remove') {
    probe.mockReset();
    expect(remoteControlDurableKill(box.root, store, { killId: 'retry' })).toMatchObject({
      ok: true, bye: { t: 'bye', reason: 'killed', killId: 'retry' },
    });
  }
  expect(readRunnerAuthority(store).state).toBe('invalid');
});

it('keeps all four guards if the runtime base vanishes and only republishes in a private base', async () => {
  const box = createRemoteAgentSandbox();
  const base = box.env.XDG_RUNTIME_DIR!;
  vi.stubEnv('XDG_RUNTIME_DIR', base);
  const { store, renew, send, client } = await rollingLink({}, 120_000, box);
  const disk = join(box.root, 'remote-control');
  const guards = () => [
    join(resolveExclusionsDir(box), 'runner-authority.json'), join(disk, 'qualified-clock.json'),
    join(disk, 'link-status.json'), join(disk, 'trunk-pong-anchor.json'),
  ].map(path => readFileSync(path, 'utf8'));
  const original = guards();
  rmSync(base, { recursive: true });
  renew(7800);
  await Promise.resolve();
  expect(readRunnerAuthority(store).state).toBe('invalid');
  expect(readPublishedQualifiedClock(box).state).not.toBe('valid');
  expect(writeLinkStatusFile(box.root, { state: 'ready', updatedAt: epoch }).ok).toBe(false);
  send('ping', { at: epoch });
  expect(readTrunkPongAnchorBootMs(box.root, 123)).toBe(123);
  expect(guards()).toEqual(original);
  mkdirSync(base, { mode: 0o700 });
  expect(readRunnerAuthority(store).state).toBe('invalid');
  renew(9800);
  await Promise.resolve();
  expect(readRunnerAuthority(store)).toMatchObject({ record: { authorityExpiresAtMs: epoch + 9800 } });
  expect(readPublishedQualifiedClock(box)).toMatchObject({ anchor: { boundExpiresAtMs: epoch + 9800 } });
  expect(client.readLinkStatus()).toMatchObject({ state: 'ready', clockQualified: true });
  expect(guards()).toEqual(original);
});

it('rebuilds the clock, authority and ready status together after runtime cleanup', async () => {
  const box = createRemoteAgentSandbox();
  const base = box.env.XDG_RUNTIME_DIR!;
  vi.stubEnv('XDG_RUNTIME_DIR', base);
  const { store, renew } = await rollingLink({}, 120_000, box);
  const clock = resolveQualifiedClockPath(box.root);
  expect(clock.startsWith(base + '/')).toBe(true);
  for (const file of [clock, resolveRunnerAuthorityPath(store), linkStatusFilePath(box.root)]) {
    expect(file.startsWith(base + '/')).toBe(true);
    rmSync(dirname(file), { recursive: true });
  }
  expect(readPublishedQualifiedClock(box).state).not.toBe('valid');
  expect(readRunnerAuthority(store).state).toBe('invalid');
  renew(7800);
  await Promise.resolve();
  expect(readPublishedQualifiedClock(box)).toMatchObject({ anchor: { boundExpiresAtMs: epoch + 7800 } });
  expect(readRunnerAuthority(store)).toMatchObject({ record: { authorityExpiresAtMs: epoch + 7800 } });
  expect(readLinkStatusFile(box.root)).toMatchObject({ state: 'ready', linkGeneration: 1, clockQualified: true });
});

it('rejects a mismatched pair mid-renewal even with a live runner in the runtime directory', async () => {
  const box = createRemoteAgentSandbox();
  const base = box.env.XDG_RUNTIME_DIR!;
  vi.stubEnv('XDG_RUNTIME_DIR', base);
  const lock = acquireRunnerLock(box);
  if (!lock.ok) throw new Error(lock.message);
  const { store, renew } = await rollingLink({ runnerIncarnation: lock.handle.owner.token }, 120_000, box);
  const check = createNativeEffectGate({ ...store, root: box.root, identity });
  const path = resolveRunnerAuthorityPath(store);
  expect(path.startsWith(base + '/')).toBe(true);
  let decision;
  probe.mockImplementation(target => {
    if (target !== path) return;
    decision = check({ sid: 'n-test', generation: 'g', incarnation: 'i', operation: 'observe' });
    throw new Error('simulated crash before authority rename');
  });
  renew(7800);
  await Promise.resolve();
  expect(decision).toEqual({ allowed: false, reason: 'clock-anchor-deadline' });
  expect(readPublishedQualifiedClock(box).state).toBe('absent');
  expect(readRunnerAuthority(store).state).toBe('invalid');
  lock.handle.release();
});

it.each([[6500], [3100, 1500, 1800]])('keeps renewals off a slow disk (%i ms first wait)', async (...delays) => {
  const { base } = locations();
  const { client, store, box, renew, advance } = await rollingLink();
  const writes: string[] = [];
  probe.mockImplementation(path => {
    if (path.startsWith(box.root) || path.startsWith(box.configDir)) {
      writes.push(path);
      advance(delays.shift() ?? 0, false);
    }
  });
  for (const tick of [2000, 4000, 6000, 8000]) {
    advance(2000);
    renew(tick + 5800);
    await Promise.resolve();
  }
  expect(writes).toEqual([]);
  expect(client.getState()).toBe('ready');
  expect(readRunnerAuthority(store)).toMatchObject({ record: { authorityExpiresAtMs: epoch + 13800 } });
  expect(linkStatusFilePath(box.root).startsWith(base + '/')).toBe(true);
  expect(readLinkStatusFile(box.root)?.clockSampledAt).toBe(epoch + 8000);
});

it('prevents an older status retry from replacing a newer stop', async () => {
  locations();
  const { box } = await rollingLink();
  writeLinkStatusFile(box.root, { state: 'stopped', updatedAt: epoch + 200 });
  writeLinkStatusFile(box.root, { state: 'ready', updatedAt: epoch + 100 });
  expect(readLinkStatusFile(box.root)?.state).toBe('stopped');
});
