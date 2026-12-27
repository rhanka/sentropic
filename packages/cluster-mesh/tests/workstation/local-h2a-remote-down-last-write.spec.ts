/**
 * `down` against a real detached worker too slow to answer in time. Whatever
 * ends the worker, it must not die inside a state write: nothing may be left
 * for the next command to refuse (`.runner.lock`) or to quarantine (`.lock`).
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeLockOfEndedProcess } from '../../src/workstation/local/h2a/runtime/local-files/locks.js';
import { makeLockRec, procStartInfo } from '../../src/workstation/local/h2a/runtime/local-files/succession-lock.js';
import { readRemoteRunnerRecord, runnerMayBeRunning } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-control.js';
import { stopDetachedRunner } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-detached.js';
import { acquireRunnerLock } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { linkStatusFilePath, readLinkStatusFile } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { emitRemoteAgent } from './fixtures/emit-remote-agent.js';
import { runnerHost, runnerHosts } from './fixtures/runner-host.js';
import { pidAlive, remoteAgentProcesses } from './fixtures/remote-agent-processes.js';
import { createRemoteAgentSandbox, type RemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';

let distRoot: string;
let dist: string;
let sandbox: RemoteAgentSandbox;
let worker: number | undefined;
beforeAll(() => {
  const packageTmp = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tmp');
  mkdirSync(packageTmp, { recursive: true });
  distRoot = mkdtempSync(join(packageTmp, 'ra-dist-'));
  dist = emitRemoteAgent(distRoot);
}, 120_000);
afterAll(() => rmSync(distRoot, { recursive: true, force: true }));
beforeEach(() => {
  sandbox = createRemoteAgentSandbox();
  vi.stubEnv('XDG_RUNTIME_DIR', sandbox.env.XDG_RUNTIME_DIR);
});
afterEach(() => {
  vi.unstubAllEnvs();
  if (worker !== undefined && pidAlive(worker)) process.kill(worker, 'SIGKILL');
  worker = undefined;
  sandbox.dispose();
});

const address = () => ({ root: sandbox.root, configDir: sandbox.configDir, env: sandbox.env });

/** A worker whose every fsync takes `fsyncMs`, serving its refused link. */
async function slowWorker(fsyncMs: number, machineId: string): Promise<number> {
  const run = await remoteAgentProcesses(sandbox, dist).up({
    deadlineMs: 20_000,
    workerEnv: { FIXTURE_MACHINE_ID: machineId, FIXTURE_FSYNC_MS: String(fsyncMs) },
  });
  worker = JSON.parse(run.stdout || '{}').started?.pid;
  expect(run.code, run.stdout + run.stderr).toBe(0);
  await expect
    .poll(() => readLinkStatusFile(sandbox.root)?.reason, { timeout: 20_000 })
    .toBe('recovery-required');
  return worker!;
}

async function expectNothingLeft(pid: number): Promise<void> {
  await expect.poll(() => pidAlive(pid), { timeout: 5_000 }).toBe(false);
  // Reading the status takes the state lock: it would quarantine a dead one.
  const link = readLinkStatusFile(sandbox.root);
  const names = [
    ...readdirSync(dirname(linkStatusFilePath(sandbox.root))),
    ...readdirSync(join(sandbox.root, 'remote-control')),
    ...readdirSync(sandbox.configDir),
    ...readdirSync(join(sandbox.configDir, 'remote-control')),
  ];
  expect(names.filter((name) => /lock|quarantine/.test(name))).toEqual([]);
  expect(link?.state).toBe('stopped');
  expect(runnerMayBeRunning(address())).toBe(false);
  const next = acquireRunnerLock({ ...address(), waitMs: 0 });
  expect(next.ok, JSON.stringify(next)).toBe(true);
  if (next.ok) next.handle.release();
}

describe('removing the lock of a process this command ended', () => {
  it('removes that lock only: never a live owner, another pid, or an unproven record', () => {
    const lock = join(sandbox.base, '.lock');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      const pid = child.pid!;
      const record = (start: string | null) => {
        const provenance = { ...makeLockRec('b'.repeat(32)), pid, start };
        const owner = { pid, hostname: hostname(), startedAt: new Date().toISOString() };
        return { owner, full: { ...owner, provenance } };
      };
      const alive = record(procStartInfo(pid)?.start ?? null).full;
      const gone = record('proc:1');
      const kept = (content: unknown, ended: number) => {
        writeFileSync(lock, JSON.stringify(content), { mode: 0o600 });
        return !removeLockOfEndedProcess(lock, ended) && existsSync(lock);
      };
      expect(kept(alive, pid)).toBe(true);
      expect(kept(gone.full, pid + 1)).toBe(true);
      expect(kept(gone.owner, pid)).toBe(true);
      expect(kept(gone.full, pid)).toBe(false);
      expect(readdirSync(sandbox.base).filter((name) => name.startsWith('.lock'))).toEqual([]);
    } finally {
      child.kill('SIGKILL');
    }
  });
});

describe.each(runnerHosts)('ending a slow worker with machine-id "%s"', machineId => {
  beforeEach(() => { runnerHost(machineId); });
  it('down: a slow worker finishes its last write and leaves by itself', async () => {
    const pid = await slowWorker(600, machineId);
    const outcome = await stopDetachedRunner({ ...address(), reason: 'down' });
    await expectNothingLeft(pid);
    expect(outcome).toMatchObject({ stopped: true, via: 'socket' });
  }, 60_000);

  it('kill: no extra patience, but never inside a write', async () => {
    const pid = await slowWorker(600, machineId);
    const outcome = await stopDetachedRunner({ ...address(), reason: 'kill' });
    expect(outcome.stopped).toBe(true);
    await expectNothingLeft(pid);
  }, 60_000);

  it('down: a worker frozen while it holds the state lock is still ended, and its lock removed', async () => {
    const pid = await slowWorker(600, machineId);
    const lock = join(dirname(linkStatusFilePath(sandbox.root)), '.lock');
    expect(lock.startsWith(sandbox.env.XDG_RUNTIME_DIR + '/')).toBe(true);
    // Its next refused handshake writes the status again.
    const deadline = Date.now() + 20_000;
    while (!existsSync(lock) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
    process.kill(pid, 'SIGSTOP');
    expect(existsSync(lock), 'the worker is frozen inside a write').toBe(true);
    const record = readRemoteRunnerRecord(address());
    expect(record).toMatchObject({ pid });
    const signal = vi.spyOn(process, 'kill');
    try {
      const outcome = await stopDetachedRunner({ ...address(), reason: 'down' });
      expect(outcome).toMatchObject({ stopped: true, via: 'signal' });
      expect(signal).toHaveBeenCalledWith(-pid, 'SIGKILL');
    } finally { signal.mockRestore(); }
    await expectNothingLeft(pid);
    expect(readRemoteRunnerRecord(address())).toEqual(record);
  }, 60_000);
});
