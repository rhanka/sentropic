import { readlinkSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { persistRevokedInstancesRegistry, readRevokedInstancesRegistry } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-instance.js';
import { readRemoteControlKillFlag } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { resolveShareAllowlistFilePath, revokeAllShareOptIns } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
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

it('does not acknowledge a kill if the share denial cannot be synced after the flag', async () => {
  const { box, store, send, sent } = await rollingLink();
  const shares = resolveShareAllowlistFilePath(store);
  expect(revokeAllShareOptIns(store).ok).toBe(true);
  const seen: boolean[] = [];
  io.sync.mockImplementation(path => {
    if (path.startsWith(join(shares, '..', '.tmp-'))) {
      seen.push(readRemoteControlKillFlag(box.root).kill);
      throw new Error('simulated crash before publishing share denial');
    }
  });
  send('kill', { killId: 'stop' });
  rmSync(box.env.XDG_RUNTIME_DIR!, { recursive: true });
  expect(sent).toEqual([]);
  expect(seen).toEqual([true]);
  expect(readRemoteControlKillFlag(box.root).kill).toBe(true);
  expect(JSON.parse(readFileSync(shares, 'utf8')).entries).toEqual([]);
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
