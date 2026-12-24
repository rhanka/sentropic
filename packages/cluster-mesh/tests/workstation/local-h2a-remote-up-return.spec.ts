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
    expect(readLinkStatusFile(sandbox.root)).toMatchObject({ state: 'stopped', reason: report.started.reason });
  }, 40_000);
});

describe('what `up` announces and records', () => {
  const up = (startRunner: () => { ok: boolean; reason?: string; pid?: number }) =>
    runRemoteControlVerb('up', {
      root: sandbox.root, configDir: sandbox.configDir, env: sandbox.env,
      isInteractive: true, confirm: 'up', startRunner,
    });

  it('records `connecting`, not `stopped`, while the worker dials', () => {
    expect(up(() => ({ ok: true }))).toMatchObject({ ok: true, linkEstablished: false });
    expect(readLinkStatusFile(sandbox.root)).toMatchObject({ state: 'connecting', reason: 'up' });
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
    expect(runRemoteControlVerb('up', options)).toMatchObject({ ok: true, linkEstablished: true });
  });

  it('a start that fails does not stay `connecting`', async () => {
    expect(up(() => ({ ok: false, reason: 'fixture-refused' }))).toMatchObject({ ok: false });
    expect(readLinkStatusFile(sandbox.root)).toMatchObject({ state: 'stopped', reason: 'fixture-refused' });
    // The worker's refusal arrives after the verb has answered.
    up(() => ({ ok: true }));
    const started = await startRemoteUpInProcess({
      root: sandbox.root, configDir: sandbox.configDir, env: sandbox.env,
      runnerWorkerEntry: join(sandbox.base, 'absent.mjs'),
    });
    expect(started).toMatchObject({ ok: false, reason: 'worker-exited' });
    expect(readLinkStatusFile(sandbox.root)).toMatchObject({ state: 'stopped', reason: 'worker-exited' });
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
