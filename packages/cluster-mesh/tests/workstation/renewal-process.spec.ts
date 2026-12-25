import { fork } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { expect, it, vi } from 'vitest';
import { withLock } from '../../src/workstation/shared/locks.js';
import { makeLockRec } from '../../src/workstation/shared/succession-lock.js';
import { emitRemoteAgent } from './fixtures/emit-remote-agent.js';
import { day, pairingSite } from './fixtures/pairing-site.js';

it('serializes two real processes across both requests and reuses the committed lease', async () => {
  const link = await pairingSite();
  link.client.stop();
  link.advance(2 * day, false);
  const dist = join(link.box.base, 'dist');
  emitRemoteAgent(dist);
  const args = [dist, link.box.configDir, createRequire(import.meta.url)('../../package.json').version,
    JSON.stringify(link.binding)];
  const children = [0, 1].map(() => fork(new URL('./fixtures/renewal-worker.mjs', import.meta.url), args, {
    execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: link.box.env,
  }));
  const exits = children.map(child => once(child, 'exit'));
  const results: string[] = [];
  const events: string[] = [];
  try {
    const ready = children.map(async (child, i) => {
      const msg = await Promise.race([once(child, 'message'), exits[i]]);
      expect(msg[0]).toBe('ready');
      child.on('message', async (request: string | { url: string; body: string }) => {
        if (typeof request === 'string') return results.push(request);
        events.push(i + new URL(request.url).pathname);
        const response = await link.fetchImpl(request.url, {
          method: 'POST', body: request.body, headers: { 'content-type': 'application/json' },
        });
        // Keep the critical section occupied while the contender runs.
        await new Promise(resolve => setTimeout(resolve, 60));
        if (child.connected) child.send({ status: response.status, body: await response.text() });
      });
    });
    await Promise.all(ready);
    for (const child of children) child.send('go');
    expect(await Promise.all(exits)).toEqual([[0, null], [0, null]]);
    expect(results).toEqual(['renewed', 'renewed']);
    expect(link.posts()).toHaveLength(2); // initial admission plus one shared refresh
    expect(events[0]).toContain('/refresh/challenge');
    expect(events[1]).toBe(events[0].replace('/challenge', ''));
  } finally {
    for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill();
    await Promise.allSettled(exits);
  }
}, 30_000);

const storage = vi.hoisted(() => ({ type: 0x2fc12fc1, machineId: 'a1'.repeat(16) }));
vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    statfsSync: () => ({ type: storage.type }),
    readFileSync: (path: string, ...rest: []) =>
      path === '/etc/machine-id' ? storage.machineId : fs.readFileSync(path, ...rest),
  };
});

it.each([0x2fc12fc1, 0x6969, 0x794c7630, 0x01021994, 0xf15f])(
  'requires proof of death on filesystem %i, even for an old owner', async type => {
    storage.type = type;
    const link = await pairingSite();
    link.client.stop();
    const path = join(link.box.base, 'renewal.lock');
    const self = makeLockRec('a'.repeat(32));
    expect(self).toMatchObject({ host: storage.machineId, hostKind: 'machine-id' });
    const put = (pid: number, boot = self.boot) => writeFileSync(path, JSON.stringify({
      hostname: hostname(), pid, startedAt: '2000-01-01', provenance: { ...self, pid, boot },
    }));
    const take = () => withLock(path, () => 'entered', { timeoutMs: 200, pollMs: 5 });
    put(process.pid);
    const original = readFileSync(path);
    await expect(take()).rejects.toMatchObject({ name: 'LockTimeoutError' });
    expect(readFileSync(path)).toEqual(original);
    put(2_147_483_647, '00000000-0000-0000-0000-000000000000');
    await expect(take()).rejects.toMatchObject({ name: 'LockTimeoutError' });
    put(2_147_483_647);
    await expect(take()).resolves.toBe('entered');
  });

it('requires a strong owner identity even after reboot on a local filesystem', async () => {
  storage.type = 0xef53;
  const link = await pairingSite();
  link.client.stop();
  const path = join(link.box.base, 'renewal.lock');
  const self = makeLockRec('b'.repeat(32));
  const boot = '11111111-1111-4111-8111-111111111111';
  expect(self.boot).not.toBe(boot);
  const put = (hostKind: 'weak' | 'machine-id') => writeFileSync(path, JSON.stringify({
    hostname: hostname(), pid: process.pid, startedAt: '2000-01-01', provenance: { ...self, hostKind, boot },
  }));
  const take = () => withLock(path, () => 'entered', { timeoutMs: 200, pollMs: 5 });
  put('weak');
  const original = readFileSync(path);
  await expect(take()).rejects.toMatchObject({ name: 'LockTimeoutError' });
  expect(readFileSync(path)).toEqual(original);
  put('machine-id');
  await expect(take()).resolves.toBe('entered');
});
