/**
 * `.runner.lock` left by a killed worker: the next `up` takes the slot back
 * when the owner is PROVEN dead on this host, and only then. Owners here are
 * real child processes of this spec.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as locks from '../../src/workstation/local/h2a/runtime/local-files/locks.js';
import { makeLockRec, me, procStartInfo } from '../../src/workstation/local/h2a/runtime/local-files/succession-lock.js';
import { killRunnerWorkerProcessGroup, readRemoteRunnerRecord, runnerMayBeRunning, writeRemoteRunnerRecord } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-control.js';
import { resolveDetachedRunnerIdentity, stopDetachedRunner } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-detached.js';
import {
  acquireRunnerLock,
  readRunnerLockOwner,
  resolveRunnerLockPath,
} from '../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { emitRemoteAgent } from './fixtures/emit-remote-agent.js';
import { runnerHost, runnerHosts } from './fixtures/runner-host.js';
import { createRemoteAgentSandbox, type RemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';

let sandbox: RemoteAgentSandbox;
const children: ChildProcess[] = [];
beforeEach(() => {
  sandbox = createRemoteAgentSandbox();
});
afterEach(() => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  sandbox.dispose();
});

const address = () => ({ configDir: sandbox.configDir, env: sandbox.env });
const claim = () => acquireRunnerLock({ ...address(), waitMs: 0 });

async function liveChild(): Promise<number> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); console.log("up")'], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  children.push(child);
  await once(child.stdout!, 'data');
  return child.pid!;
}

it('targets only the child PID when the worker shares our group', async () => {
  const pid = await liveChild();
  const signal = vi.spyOn(process, 'kill').mockReturnValue(true);
  try {
    expect(killRunnerWorkerProcessGroup(process.pid)).toBe(false);
    expect(killRunnerWorkerProcessGroup(pid, 'SIGTERM')).toBe(true);
    expect(signal.mock.calls).toEqual([[pid, 'SIGTERM']]);
  } finally { signal.mockRestore(); }
});

async function deadChild(): Promise<number> {
  const child = spawn(process.execPath, ['-e', '']);
  await once(child, 'exit');
  return child.pid!;
}

const TOKEN = 'a'.repeat(32);
/** What a version before 0.48.2 wrote. */
const legacy = (pid: number, host = hostname()) => ({
  pid, hostname: host, startedAt: new Date().toISOString(), token: TOKEN,
});
/** What this version writes, for a process that is or was `pid`. */
const recorded = (pid: number, patch: Record<string, unknown> = {}) => ({
  ...legacy(pid),
  provenance: { ...makeLockRec(TOKEN), host: me().host, hostKind: me().hostKind, pid, start: procStartInfo(pid)?.start ?? 'proc:1', ...patch },
});
function leave(record: unknown): string {
  const path = resolveRunnerLockPath(address());
  mkdirSync(sandbox.configDir, { recursive: true });
  writeFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  return path;
}
const residues = () => readdirSync(sandbox.configDir).filter((name) => name.startsWith('.runner.lock'));

function expectReclaimed(): void {
  const result = claim();
  expect(result.ok, JSON.stringify(result)).toBe(true);
  expect(readRunnerLockOwner(address())?.pid).toBe(process.pid);
  if (result.ok) result.handle.release();
  expect(residues()).toEqual([]);
}
function expectRefused(path: string): void {
  const before = readFileSync(path, 'utf8');
  expect(claim()).toMatchObject({ ok: false, reason: 'runner-lock-held' });
  expect(readFileSync(path, 'utf8')).toBe(before);
}

describe('a runner lock whose owner is proven dead is reclaimed', () => {
  it('dead pid on this host, record of an earlier version', async () => {
    leave(legacy(await deadChild()));
    expectReclaimed();
  });

  it('dead pid on this host, record of this version', async () => {
    leave(recorded(await deadChild()));
    expectReclaimed();
  });

  it('the pid was reused: a live process, but not the one that took the lock', async () => {
    leave(recorded(await liveChild(), { start: 'proc:1' }));
    expectReclaimed();
  });

  it('the owner ran before the last reboot of this machine', async () => {
    runnerHost(runnerHosts[0]);
    leave(recorded(await liveChild(), { boot: '00000000-0000-4000-8000-000000000000' }));
    expectReclaimed();
  });

  it('several `up` racing on one dead record: exactly one wins', async () => {
    const dist = emitRemoteAgent(join(sandbox.base, 'dist'));
    leave(legacy(await deadChild()));
    const script = join(sandbox.base, 'claim.mjs');
    writeFileSync(
      script,
      `import { acquireRunnerLock } from ${JSON.stringify(pathToFileURL(join(dist, 'runner-lock.js')).href)};
import { existsSync } from 'node:fs';
process.stdout.write('ready\\n');
while (!existsSync(${JSON.stringify(join(sandbox.base, 'go'))}));
const r = acquireRunnerLock({ configDir: ${JSON.stringify(sandbox.configDir)}, env: process.env, waitMs: 300 });
process.stdout.write(r.ok ? 'won\\n' : r.reason + '\\n');
process.stdin.on('end', () => process.exit(0)).resume();`,
    );
    const racers = Array.from({ length: 4 }, () => {
      const child = spawn(process.execPath, [script], { env: sandbox.env, stdio: ['pipe', 'pipe', 'inherit'] });
      children.push(child);
      let out = '';
      child.stdout!.on('data', (chunk) => (out += String(chunk)));
      return { child, lines: () => out.trim().split('\n') };
    });
    await expect.poll(() => racers.every((r) => r.lines()[0] === 'ready'), { timeout: 10_000 }).toBe(true);
    writeFileSync(join(sandbox.base, 'go'), '');
    await expect.poll(() => racers.every((r) => r.lines().length === 2), { timeout: 10_000 }).toBe(true);
    const verdicts = racers.map((r) => r.lines()[1]).sort();
    expect(verdicts).toEqual(['runner-lock-held', 'runner-lock-held', 'runner-lock-held', 'won']);
    const winner = racers.find((r) => r.lines()[1] === 'won')!;
    expect(readRunnerLockOwner(address())?.pid).toBe(winner.child.pid);
  }, 60_000);
});

describe('any doubt about the owner keeps the refusal', () => {
  it('a live pid is never displaced, whatever version wrote the record', async () => {
    const pid = await liveChild();
    expectRefused(leave(recorded(pid)));
    expectRefused(leave(legacy(pid)));
  });

  it('a record of another host is never displaced, even when its pid is absent here', async () => {
    const pid = await deadChild();
    expectRefused(leave(legacy(pid, 'another-host.example')));
    expectRefused(leave({ ...recorded(pid), hostname: 'another-host.example' }));
  });

  it('another machine or container under the same hostname is never displaced', async () => {
    const pid = await deadChild();
    const foreignBoot = '00000000-0000-4000-8000-000000000000';
    expectRefused(leave(recorded(pid, { host: 'f'.repeat(32), boot: foreignBoot })));
    expectRefused(leave(recorded(pid, { ns: 'pid:[1]' })));
  });

  it('a malformed provenance is never a death proof', async () => {
    expectRefused(leave({ ...legacy(await deadChild()), provenance: { pid: 'x' } }));
  });

  it('the provenance never reaches the owner that `status` prints', () => {
    const result = claim();
    expect(result.ok).toBe(true);
    expect(Object.keys(readRunnerLockOwner(address())!).sort()).toEqual(['hostname', 'pid', 'startedAt', 'token']);
    expect(existsSync(resolveRunnerLockPath(address()))).toBe(true);
    if (result.ok) result.handle.release();
  });
});

describe('`down` never signals a reused pid', () => {
  it.each(runnerHosts)('names the runner only while the lock proves its identity (%s)', async machineId => {
    runnerHost(machineId);
    const pid = await liveChild();
    const options = { ...address(), root: sandbox.root };
    writeRemoteRunnerRecord(options, { pid, runnerId: 'r', socketPath: join(sandbox.base, 'absent.sock') });
    leave(recorded(pid));
    expect(resolveDetachedRunnerIdentity(options)?.pid).toBe(pid);
    leave(recorded(pid, { start: 'proc:1' }));
    expect(resolveDetachedRunnerIdentity(options)).toBeUndefined();
    for (const patch of [{ ns: null }, { timeNs: null }, { boot: null }, { host: 'foreign' }]) {
      leave(recorded(pid, patch));
      expect(resolveDetachedRunnerIdentity(options)).toBeUndefined();
    }
  });
});

it.each(['legacy', 'unknown start', 'unknown boot'])('withholds the signal with %s', async mode => {
  const pid = await liveChild();
  const options = { ...address(), root: sandbox.root, reason: 'kill' };
  writeRemoteRunnerRecord(options, { pid, runnerId: 'r', socketPath: join(sandbox.base, 'missing') });
  leave(mode === 'legacy' ? legacy(pid) : recorded(pid, mode === 'unknown start' ? { start: null } : { boot: null }));
  expect(await stopDetachedRunner({ ...options, fallbackSignal: 'SIGTERM' })).toMatchObject({ stopped: false, via: 'none' });
  expect(children[0]!.exitCode).toBeNull();
  expect(children[0]!.signalCode).toBeNull();
});

it.each(['down', 'kill'])('%s preserves a dead address even after lock loss', async reason => {
  const pid = await liveChild();
  const options = { ...address(), root: sandbox.root, reason };
  const stale = recorded(pid, { start: 'proc:1' });
  const record = { pid, runnerId: 'r', socketPath: join(sandbox.base, 'missing'), provenance: stale.provenance };
  writeRemoteRunnerRecord(options, record);
  await stopDetachedRunner(options);
  expect(readRemoteRunnerRecord(options)).toEqual(record);
  expect(runnerMayBeRunning(options)).toBe(false);
  leave(stale);
  const legacy = { pid, runnerId: 'old', socketPath: record.socketPath };
  writeRemoteRunnerRecord(options, legacy);
  await stopDetachedRunner(options);
  expect(readRemoteRunnerRecord(options)).toEqual(legacy);
  expect(runnerMayBeRunning(options)).toBe(false);
});

it.each(runnerHosts)('ignores an address from an earlier boot without signalling the reused PID (%s)', async machineId => {
  runnerHost(machineId);
  const pid = await liveChild();
  const options = { ...address(), root: sandbox.root, reason: 'down' };
  const { provenance } = recorded(pid, { boot: '00000000-0000-4000-8000-000000000000' });
  const record = { pid, runnerId: 'r', socketPath: join(sandbox.base, 'missing'), provenance };
  writeRemoteRunnerRecord(options, record);
  await stopDetachedRunner(options);
  expect(readRemoteRunnerRecord(options)).toEqual(record);
  expect(runnerMayBeRunning(options)).toBe(false);
  expect(children[0]!.signalCode).toBeNull();
});

it.each(runnerHosts)('checks the lock again after waiting for the state locks (%s)', async machineId => {
  runnerHost(machineId);
  const pid = await liveChild();
  const options = { ...address(), root: sandbox.root, reason: 'kill' };
  leave(recorded(pid));
  writeRemoteRunnerRecord(options, { pid, runnerId: 'r', socketPath: join(sandbox.base, 'missing') });
  const changed = vi.spyOn(locks, 'withLocksAsync').mockImplementationOnce(async (_paths, send) => {
    leave(recorded(pid, { start: null }));
    return send();
  });
  try {
    expect(await stopDetachedRunner({ ...options, fallbackSignal: 'SIGTERM' })).toMatchObject({ stopped: false, via: 'none' });
    expect(changed).toHaveBeenCalledOnce();
    expect(children[0]!.signalCode).toBeNull();
  } finally { changed.mockRestore(); }
});
