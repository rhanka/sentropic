/**
 * `h2a remote up` returns once its worker reported, and never lets a started
 * agent pass for an open link. The first block runs the real command sequence
 * and the real detached worker as separate processes, with a fake broker.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runRemoteControlVerb } from '../../src/workstation/local/h2a/runtime/remote-agent/service.js';
import { startRemoteUpInProcess } from '../../src/workstation/local/h2a/runtime/remote-agent/cli-up-runner.js';
import { acquireRunnerLock } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-lock.js';
import { nativeCatalogueSid } from '../../src/workstation/local/h2a/runtime/remote-agent/catalogue.js';
import { readRemoteRunnerRecord, sendRemoteRunnerControl } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-control.js';
import { stopDetachedRunner } from '../../src/workstation/local/h2a/runtime/remote-agent/runner-detached.js';
import { readShareAllowlist, setShareOptIn, shareStoreStamp } from '../../src/workstation/local/h2a/runtime/remote-agent/share-allowlist.js';
import { readLinkStatusFile, writeLinkStatusFile } from '../../src/workstation/local/h2a/runtime/remote-agent/trunk-client.js';
import { emitRemoteAgent } from './fixtures/emit-remote-agent.js';
import { pidAlive, remoteAgentProcesses } from './fixtures/remote-agent-processes.js';
import { createRemoteAgentSandbox, type RemoteAgentSandbox } from './fixtures/remote-agent-sandbox.js';

let sandbox: RemoteAgentSandbox;
let worker: number | undefined;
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

describe('the real `up` and its detached worker', () => {
  let distRoot: string;
  let dist: string;
  beforeAll(() => {
    const packageTmp = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tmp');
    mkdirSync(packageTmp, { recursive: true });
    distRoot = mkdtempSync(join(packageTmp, 'ra-dist-'));
    dist = emitRemoteAgent(distRoot);
  }, 120_000);
  afterAll(() => rmSync(distRoot, { recursive: true, force: true }));

  it('cancels a spawned worker when down repeats before socket bind', async () => {
    expect(runRemoteControlVerb('down', sandbox).ok).toBe(true);
    const run = await remoteAgentProcesses(sandbox, dist).up({ workerEnv: { FIXTURE_DOWN_BEFORE_BIND: '1' } });
    const started = JSON.parse(run.stdout).started;
    worker = started.pid;
    expect(started).toMatchObject({ ok: false, reason: 'local-stop-changed' });
    expect(readRemoteRunnerRecord(sandbox)).toBeNull();
  });

  it('keeps the shares and socket of a running worker through a refusal, then stops it', async () => {
    const cli = remoteAgentProcesses(sandbox, dist);
    const share = () => setShareOptIn({ ...sandbox, sid: nativeCatalogueSid('demo'), hostGeneration: 'g', incarnation: 'i' });
    expect(share().ok).toBe(true);
    const first = await cli.up();
    worker = JSON.parse(first.stdout).started.pid;
    expect(first.code).toBe(0);
    expect(readShareAllowlist(sandbox)).toMatchObject({ file: { entries: [] } });
    expect(share().ok).toBe(true);
    const stamp = shareStoreStamp(sandbox);
    const record = readRemoteRunnerRecord(sandbox);
    const again = await cli.up();
    expect(again.code).toBe(1);
    expect.soft(JSON.parse(again.stdout).started).toMatchObject({
      ok: false, reason: 'runner-lock-held', message: 'Remote is already running.',
    });
    expect.soft(shareStoreStamp(sandbox)).toBe(stamp);
    expect.soft(readRemoteRunnerRecord(sandbox)).toEqual(record);
    expect.soft(await sendRemoteRunnerControl({ ...sandbox, timeoutMs: 1000 }, { op: 'status' }))
      .toMatchObject({ ok: true, running: true, pid: worker });
    const result = runRemoteControlVerb('down', { ...sandbox, stopAgent: () => false });
    expect(await stopDetachedRunner({ ...sandbox, reason: 'down' })).toMatchObject({ stopped: true, via: 'socket' });
    expect(result.ok).toBe(true);
    await expect.poll(() => pidAlive(worker!)).toBe(false);
  }, 40_000);

  it('leaves exactly one addressable worker after two simultaneous starts', async () => {
    const cli = remoteAgentProcesses(sandbox, dist);
    const runs = await Promise.all([cli.up(), cli.up()]);
    const winners = runs.filter(run => run.code === 0).map(run => JSON.parse(run.stdout).started.pid);
    try {
      expect(runs.map(run => run.code).sort()).toEqual([0, 1]);
      expect(readRemoteRunnerRecord(sandbox)?.pid).toBe(winners[0]);
      expect(await stopDetachedRunner({ ...sandbox, reason: 'down' })).toMatchObject({ stopped: true, via: 'socket' });
      await expect.poll(() => pidAlive(winners[0])).toBe(false);
    } finally {
      for (const pid of winners) if (pidAlive(pid)) process.kill(pid, 'SIGKILL');
    }
  }, 40_000);

  it('returns, says the link is not established, and leaves the worker running', async () => {
    const run = await remoteAgentProcesses(sandbox, dist).up();
    const report = JSON.parse(run.stdout || '{}');
    worker = report.started?.pid;
    expect(run.code, `up did not return by itself: ${run.stdout}${run.stderr}`).toBe(0);
    expect(report).toMatchObject({ ok: true, agentRunning: true, linkEstablished: false });
    expect(report.notice).toMatch(/link to the site is NOT established yet/);
    expect(report.notice).toMatch(/h2a remote status/);
    // The worker outlives `up` and reports the refusal on its own.
    await expect
      .poll(() => readLinkStatusFile(sandbox.root), { timeout: 10_000 })
      .toMatchObject({ state: 'disconnected', reason: 'recovery-required' });
    expect(pidAlive(worker!)).toBe(true);
  }, 40_000);

  it('the worker survives writing diagnostics after `up` has gone', async () => {
    const run = await remoteAgentProcesses(sandbox, dist).up({ workerEnv: { FIXTURE_LATE_STDERR: '1' } });
    worker = JSON.parse(run.stdout || '{}').started?.pid;
    expect(run.code, run.stdout + run.stderr).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(pidAlive(worker!)).toBe(true);
  }, 40_000);

  it('a worker that refuses to start is never presented as a running agent', async () => {
    // Refused on its name alone: nothing is created there.
    const run = await remoteAgentProcesses(sandbox, dist).up({ workerEnv: { XDG_RUNTIME_DIR: '/tmp/h2a-refused' } });
    const report = JSON.parse(run.stdout || '{}');
    worker = report.started?.pid;
    expect(run.code, run.stdout + run.stderr).toBe(1);
    expect(report.started).toMatchObject({ ok: false, message: expect.stringMatching(/refusing work under \/tmp/) });
    expect(report).toMatchObject({ agentRunning: false, linkEstablished: false });
    expect(report.notice).not.toMatch(/agent is running/);
    expect(readLinkStatusFile(sandbox.root)).toBeUndefined();
  }, 40_000);
});

describe('what `up` announces and records', () => {
  const up = (startRunner: () => { ok: boolean; reason?: string; pid?: number }) =>
    runRemoteControlVerb('up', {
      root: sandbox.root, configDir: sandbox.configDir, env: sandbox.env,
      isInteractive: true, confirm: 'up', startRunner,
    });

  it('leaves publication of connecting to the worker that wins the slot', () => {
    expect(up(() => ({ ok: true }))).toMatchObject({ ok: true, linkEstablished: false });
    expect(readLinkStatusFile(sandbox.root)).toBeUndefined();
  });

  it('says the agent runs only when the start names its process', () => {
    const requested = up(() => ({ ok: true }));
    expect(requested).toMatchObject({ ok: true, agentRunning: false, linkEstablished: false });
    expect(requested).not.toHaveProperty('notice', expect.stringMatching(/agent is running/));
    expect(up(() => ({ ok: true, pid: process.pid }))).toMatchObject({ ok: true, agentRunning: true });
  });

  it('never overwrites what the link reported while it was starting', () => {
    const result = up(() => {
      writeLinkStatusFile(sandbox.root, { state: 'ready', reason: 'fixture', updatedAt: Date.now() });
      return { ok: true };
    });
    expect(result).toMatchObject({ ok: true, linkEstablished: true });
    expect(result).not.toHaveProperty('notice');
    expect(readLinkStatusFile(sandbox.root)).toMatchObject({ state: 'ready' });
  });

  it('an agent already running is not an open link either', () => {
    const options = {
      root: sandbox.root, configDir: sandbox.configDir, env: sandbox.env,
      isInteractive: true, confirm: 'up', isAgentRunning: () => true,
    };
    writeLinkStatusFile(sandbox.root, { state: 'disconnected', reason: 'recovery-required', updatedAt: 1 });
    expect(runRemoteControlVerb('up', options)).toMatchObject({
      ok: true, alreadyRunning: true, linkEstablished: false, notice: expect.stringMatching(/NOT established yet/),
    });
    writeLinkStatusFile(sandbox.root, { state: 'ready', updatedAt: 2 });
    expect(runRemoteControlVerb('up', options)).toMatchObject({
      ok: true, linkEstablished: true, notice: 'Remote is already running.',
    });
  });

  it('neither a synchronous nor a detached refusal settles another start', async () => {
    const prior = { state: 'connecting', reason: 'up', updatedAt: 1 } as const;
    writeLinkStatusFile(sandbox.root, prior);
    expect(up(() => ({ ok: false, reason: 'fixture-refused' }))).toMatchObject({ ok: false });
    expect(readLinkStatusFile(sandbox.root)).toEqual(prior);
    // The worker's refusal arrives after the verb has answered.
    up(() => ({ ok: true }));
    const started = await startRemoteUpInProcess({
      root: sandbox.root, configDir: sandbox.configDir, env: sandbox.env,
      runnerWorkerEntry: join(sandbox.base, 'absent.mjs'),
    });
    expect(started).toMatchObject({ ok: false, reason: 'worker-exited' });
    expect(readLinkStatusFile(sandbox.root)).toEqual(prior);
  });

  it('leaves the status of a runner that already holds the slot alone', () => {
    const lock = acquireRunnerLock({ configDir: sandbox.configDir, env: sandbox.env, waitMs: 0 });
    expect(lock.ok).toBe(true);
    writeLinkStatusFile(sandbox.root, { state: 'ready', updatedAt: 1 });
    up(() => ({ ok: false, reason: 'runner-lock-held' }));
    expect(readLinkStatusFile(sandbox.root)).toEqual({ state: 'ready', updatedAt: 1 });
    if (lock.ok) lock.handle.release();
  });
});
