import { existsSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { buildTrunkAuthorityImage } from '../../src/trunk/state-sync.js';
import { withLockSync } from '../../src/workstation/local/h2a/runtime/local-files/locks.js';
import { readRunnerAuthority } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-authority-store.js';
import { wireInstanceId } from '../../src/workstation/local/h2a/runtime/remote-agent/wire-ids.js';
import {
  persistRevokedInstancesRegistry, remoteControlLockPath, revokedInstancesFilePath,
} from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-instance.js';
import { createRemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';
import { epoch, rollingLink } from './fixtures/rolling-link.js';

const probe = vi.hoisted(() => vi.fn<(path: string) => void>());
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, fsyncSync(fd: number) {
    probe(readlinkSync(`/proc/self/fd/${fd}`));
    fs.fsyncSync(fd);
  }, renameSync(from: string, to: string) {
    probe(to);
    fs.renameSync(from, to);
  } };
});
afterEach(() => { probe.mockReset(); vi.unstubAllEnvs(); });

const revocation = { instanceId: 'i-' + '2'.repeat(32), revokedBy: 'user', revokedAt: new Date(epoch).toISOString() };
type Link = Awaited<ReturnType<typeof rollingLink>>;

function sendImage(link: Link, syncGeneration: number, stateRevision: number, revocations: typeof revocation[] = []) {
  const result = buildTrunkAuthorityImage({ syncGeneration, stateRevision, firstS: link.nextSeq(), grants: [], revocations });
  if (!result.ok) throw new Error(result.code);
  for (const r of result.records) link.send(String(r.t), r);
  return { syncGeneration, stateRevision, imageSha256: result.imageSha256 };
}

function registry(link: Link) {
  return JSON.parse(readFileSync(revokedInstancesFilePath(link.box.root), 'utf8'));
}

it('does not create a registry for an empty revision zero', async () => {
  const link = await rollingLink({}, 120_000, createRemoteAgentSandbox(), 0);
  expect(existsSync(revokedInstancesFilePath(link.box.root))).toBe(false);
});

it.each([3000, 8000, 16000])('keeps a %i ms write stall out of unchanged admission', async delay => {
  const box = createRemoteAgentSandbox();
  if (delay !== 8000) box.env.XDG_RUNTIME_DIR = '';
  vi.stubEnv('XDG_RUNTIME_DIR', box.env.XDG_RUNTIME_DIR);
  const link = await rollingLink({}, 120_000, box);
  link.peer.onClose('ws-close-1000');
  link.advance(1000);
  const writes: string[] = [];
  probe.mockImplementation(path => {
    if (!writes.length) link.advance(delay, false);
    writes.push(path);
  });
  link.welcome(2);
  await Promise.resolve(); // Give an early clock completion a chance to write.
  const active = sendImage(link, 1, 1);
  expect(writes).toEqual([]);
  expect(link.sent).toEqual(['auth', 'state.applied']);
  expect(readRunnerAuthority(link.store).state).toBe('invalid');
  probe.mockReset();
  link.send('state.active', active);
  await Promise.resolve();
  expect(link.client.getState()).toBe('ready');
  expect(readRunnerAuthority(link.store)).toMatchObject({ record: { authorityExpiresAtMs: epoch + 6800 } });
});

it.each([3000, 8000, 16000])('admits before a %i ms clock sampler startup without extending authority', async delay => {
  const reading = (elapsed: number) => ({
    ok: true as const, sample: { bootTimeMs: 100000 + elapsed, utcMs: epoch + elapsed, utcErrorBoundMs: 10 },
  });
  const sample = vi.fn(async () => reading(0));
  const link = await rollingLink({ clockSampler: { sample } });
  link.peer.onClose('ws-close-1000');
  link.advance(1000);
  sample.mockImplementationOnce(async () => {
    link.advance(delay, false);
    return reading(1000 + delay);
  });
  link.welcome(2);
  const active = sendImage(link, 1, 1);
  expect(sample).toHaveBeenCalledTimes(1);
  expect(link.sent).toEqual(['auth', 'state.applied']);
  link.send('state.active', active);
  await Promise.resolve();
  expect(sample).toHaveBeenLastCalledWith({ fresh: true });
  expect(sample).toHaveBeenCalledTimes(2);
  if (delay === 3000) {
    expect(readRunnerAuthority(link.store)).toMatchObject({ record: { authorityExpiresAtMs: epoch + 6800 } });
  } else {
    expect(link.client.getState()).toBe('disconnected');
    expect(readRunnerAuthority(link.store).state).toBe('invalid');
  }
});

it('applies an already durable nonempty image without even publishing a lock', async () => {
  const link = await rollingLink();
  link.send('instance.revoked', { ...revocation, stateRevision: 2 });
  probe.mockClear();
  sendImage(link, 2, 2, [revocation]);
  expect(link.sent).toEqual(['state.applied']);
  expect(probe).not.toHaveBeenCalled();
});

it.each([3000, 8000, 16000])('retains a denial across a %i ms file sync and a redial', async delay => {
  const link = await rollingLink();
  const dir = join(link.box.root, 'remote-control');
  let durable = false;
  let renamed = false;
  probe.mockImplementation(path => {
    if (path.startsWith(join(dir, '.revoked-instances.'))) link.advance(delay, false);
    if (path === revokedInstancesFilePath(link.box.root)) renamed = true;
    if (renamed && path === dir && !link.sent.includes('state.applied')) durable = true;
  });
  sendImage(link, 2, 2, [revocation]);
  expect(durable).toBe(true);
  expect(link.sent).toEqual(delay === 3000 ? ['state.applied'] : []);
  expect(Object.values(registry(link).entries)).toEqual([{ stateRevision: 2, revoked: [revocation.instanceId] }]);
  link.peer.onClose('ws-close-1000');
  link.advance(1000);
  probe.mockReset();
  link.welcome(2);
  sendImage(link, 1, 2);
  expect(link.sent.slice(-2)).toEqual(['auth', 'state.applied']);
  expect(probe).not.toHaveBeenCalled();
});

it.each(['file', 'directory'])('withholds applied on %s sync failure and retries the full denial', async fail => {
  const link = await rollingLink();
  const dir = join(link.box.root, 'remote-control');
  const registryPath = revokedInstancesFilePath(link.box.root);
  let renamed = false;
  function stage(path: string) {
    if (path.startsWith(join(dir, '.revoked-instances.'))) return 'file';
    if (path === registryPath) renamed = true;
    if (renamed && path === dir) {
      renamed = false;
      return 'directory';
    }
  }
  const synced: string[] = [];
  probe.mockImplementation(path => {
    const kind = stage(path);
    if (!kind) return;
    synced.push(kind);
    if (kind === fail) throw new Error('simulated sync failure');
  });
  sendImage(link, 2, 2, [revocation]);
  expect(synced.at(-1)).toBe(fail);
  expect(link.sent).toEqual(['err']);
  expect(link.client.readLinkStatus()?.reason).toBe('instance-registry-unavailable');
  link.advance(1000);
  link.welcome(2);
  const beforeAck: string[] = [];
  probe.mockImplementation(path => {
    const kind = stage(path);
    if (kind && !link.sent.includes('state.applied')) beforeAck.push(kind);
  });
  sendImage(link, 1, 2); // The retry image omits the ID, even after a visible but unsynced rename.
  expect(beforeAck).toEqual(['file', 'directory']);
  expect(link.sent).toEqual(['err', 'auth', 'state.applied']);
  expect(Object.values(registry(link).entries)).toEqual([{ stateRevision: 2, revoked: [revocation.instanceId] }]);
});

it('refuses a busy write and keeps the revocation queued until the lock is free', async () => {
  const link = await rollingLink();
  withLockSync(remoteControlLockPath(link.box.root), () => sendImage(link, 2, 2, [revocation]));
  expect(link.sent).toEqual(['err']);
  link.advance(25);
  expect(Object.values(registry(link).entries)).toEqual([{ stateRevision: 2, revoked: [revocation.instanceId] }]);
});

it('rejects corrupt input without replacing it or confirming the image', async () => {
  const link = await rollingLink();
  const path = revokedInstancesFilePath(link.box.root);
  writeFileSync(path, '{');
  sendImage(link, 2, 2, [revocation]);
  expect(link.sent).toEqual(['err']);
  expect(readFileSync(path, 'utf8')).toBe('{');
});

it('preserves known denials and other scopes when migrating a replaced registry', async () => {
  const link = await rollingLink();
  const [scope] = Object.keys(registry(link).entries);
  link.send('instance.revoked', { ...revocation, stateRevision: 2 });
  writeFileSync(revokedInstancesFilePath(link.box.root), JSON.stringify({
    version: 1, entries: { [scope]: ['old'], other: ['sibling'] },
  }));
  sendImage(link, 2, 2);
  expect(link.sent).toEqual(['state.applied']);
  expect(registry(link)).toEqual({ version: 2, entries: {
    [scope]: { stateRevision: 2, revoked: [wireInstanceId('old'), revocation.instanceId].sort() },
    other: { stateRevision: 0, revoked: [wireInstanceId('sibling')] },
  } });
});

it.each(['between frames', 'before locking'])('rejects a revision overtaken on disk %s', async when => {
  const link = await rollingLink();
  const [scope] = Object.keys(registry(link).entries);
  const result = buildTrunkAuthorityImage({ syncGeneration: 2, stateRevision: 2, firstS: link.nextSeq(), grants: [], revocations: [] });
  if (!result.ok) throw new Error(result.code);
  link.send('state.begin', result.records[0]);
  const overtake = () => persistRevokedInstancesRegistry(link.box.root, scope, [revocation.instanceId], { stateRevision: 3 });
  if (when === 'between frames') expect(overtake().ok).toBe(true);
  else probe.mockImplementation(path => {
    if (path.startsWith(remoteControlLockPath(link.box.root) + '.tmp-')) {
      probe.mockReset();
      overtake();
    }
  });
  link.send('state.end', result.records[1]);
  expect(registry(link).entries[scope]).toEqual({ stateRevision: 3, revoked: [revocation.instanceId] });
  expect(link.sent).toEqual(['err']);
  expect(link.client.readLinkStatus()?.reason).toBe('sync-revision-stale');
});

it.each(['staging', 'applied'])('closes a refresh in %s as soon as a push overtakes it', async phase => {
  const link = await rollingLink();
  if (phase === 'staging') {
    link.send('state.begin', { syncGeneration: 2, stateRevision: 2, partCount: 0, grantCount: 0, revocationCount: 0 });
    link.send('instance.revoked', { ...revocation, stateRevision: 3 });
    expect(Object.values(registry(link).entries)).toEqual([{ stateRevision: 3, revoked: [revocation.instanceId] }]);
  } else {
    sendImage(link, 2, 2);
    link.send('prop.grant', { stateRevision: 3 });
  }
  expect(link.sent.at(-1)).toBe('err');
  expect(link.client.getState()).toBe('disconnected');
  expect(link.client.readLinkStatus()?.reason).toBe('sync-revision-stale');
  expect(link.client.getAuthority()).toBeNull();
});
