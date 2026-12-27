// SPDX-License-Identifier: Apache-2.0

import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { captureCentralAttachment, parseCentralAttachment } from '../../src/workstation/local/h2a/runtime/mcp-central-context.js';
import { centralDaemonEnvironment } from '../../src/workstation/local/h2a/runtime/mcp-central-start.js';
import { createMcpRunExecutor } from '../../src/workstation/local/h2a/runtime/mcp/server.js';
import type { H2aRunRequest } from '../../src/workstation/local/h2a/runtime/mcp/agent-launch.js';
import { isSystemTempPath, pathWithin, scopedLaunchEnv } from '../../src/workstation/local/h2a/runtime/scoped-temp.mjs';

const { launchLaneInScope, launchVibeHeadless } = vi.hoisted(() => ({
  launchLaneInScope: vi.fn(), launchVibeHeadless: vi.fn(),
}));
vi.mock('../../src/workstation/local/h2a/runtime/handover/admission.js', async importOriginal => ({
  ...await importOriginal<object>(),
  currentIdentity: () => ({
    machineId: 'f'.repeat(32), bootId: '12345678-1234-1234-1234-123456789abc',
    pidNamespace: '10', nsNet: '11', pid: 42, startTime: 123,
  }),
}));
vi.mock('../../src/workstation/local/h2a/inject-ports.js', async importOriginal => ({
  ...await importOriginal<object>(),
  getH2aEntrypointPath: () => '/fixture/entry.js',
  loadH2aRuntime: async () => ({ checkProfileTrustPreflightSync: () => undefined, launchVibeHeadless }),
  loadLaneScopeAdapter: async () => ({ launchLaneInScope }),
}));
vi.mock('../../src/workstation/local/h2a/runtime/governance/vibe-delegation.js', async importOriginal => ({
  ...await importOriginal<object>(),
  authorizeMcpVibeDelegation: () => undefined,
}));

let fixture: string;
let workspace: string;
let home: string;
let daemonEnv: NodeJS.ProcessEnv;

function run(profile: H2aRunRequest['profile'], headless = false) {
  return createMcpRunExecutor(fixture, daemonEnv, workspace, true)({
    profile, workspace, name: 'fixture', prompt: 'fixture prompt', background: true,
    gateway: 'off', headless, h2aSidecar: false,
  });
}

async function launch(profile: H2aRunRequest['profile']) {
  const outcome = await run(profile);
  expect(launchLaneInScope, JSON.stringify(outcome)).toHaveBeenCalledOnce();
  return launchLaneInScope.mock.calls[0][0];
}

beforeEach(() => {
  fixture = mkdtempSync('/dev/shm/cluster-mesh-launch-env-');
  workspace = join(fixture, 'workspace');
  home = join(fixture, 'home');
  mkdirSync(join(workspace, '.git'), { recursive: true });
  mkdirSync(home);
  daemonEnv = { HOME: home, PATH: '/fixture/bin' };
  launchLaneInScope.mockImplementation(async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    });
    child.stdin.on('finish', () => {
      child.stdout.end();
      child.stderr.end('fixture stopped');
      child.emit('close', 1, null);
    });
    return { ok: true, child };
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  launchLaneInScope.mockReset();
  launchVibeHeadless.mockReset();
  rmSync(fixture, { recursive: true, force: true });
});

it('keeps even a long requester PATH out of the attachment', () => {
  const attachment = captureCentralAttachment(fixture, workspace, { host: 'claude' }, {
    CLAUDE_CODE_SESSION_ID: 'fixture-session', PATH: 'bin:'.repeat(10_000),
  });
  expect(Object.keys(attachment).sort()).toEqual(['env', 'flags', 'host', 'id', 'root', 'shimProcessIdentity', 'version', 'workspace']);
  expect(parseCentralAttachment(Buffer.from(JSON.stringify(attachment)).toString('base64url'), fixture).env)
    .toEqual({ CLAUDE_CODE_SESSION_ID: 'fixture-session' });
});

it('appends only eligible bin directories and preserves the original entries in order', () => {
  const before = ['relative', '', '/usr/bin', '/usr/bin'].join(delimiter);
  const bins = [join(home, '.local/bin'), join(home, '.npm-global/bin')];
  for (const bin of bins) mkdirSync(bin, { recursive: true, mode: 0o700 });
  const env = centralDaemonEnvironment({ HOME: home, PATH: before });
  expect(env.PATH).toBe([before, ...bins].join(delimiter));
  expect(centralDaemonEnvironment(env)).toEqual(env);
  chmodSync(bins[0], 0o775);
  rmSync(bins[1], { recursive: true });
  writeFileSync(bins[1], '');
  expect(centralDaemonEnvironment({ HOME: home, PATH: before }).PATH).toBe(before);
});

it('passes the daemon PATH to the launcher even when no CLI is on it', async () => {
  mkdirSync(join(home, '.local/bin'), { recursive: true });
  daemonEnv = centralDaemonEnvironment(daemonEnv);
  const lane = await launch('codex');
  expect(lane).toMatchObject({ command: process.execPath, env: { PATH: daemonEnv.PATH } });
  expect(lane.args[0]).toBe('/fixture/entry.js');
});

it('lets headless Vibe inherit the daemon PATH through authorization and spawn', async () => {
  mkdirSync(join(home, '.npm-global/bin'), { recursive: true });
  daemonEnv = centralDaemonEnvironment(daemonEnv);
  vi.stubEnv('PATH', daemonEnv.PATH);
  launchVibeHeadless.mockImplementationOnce(async ({ delegationEnv }, authorize) => {
    const before = process.env.PATH;
    authorize(workspace, workspace);
    await Promise.resolve();
    return { before, inherited: process.env.PATH, delegation: delegationEnv.PATH };
  });
  expect(await run('vibe', true)).toEqual({ before: daemonEnv.PATH, inherited: daemonEnv.PATH, delegation: daemonEnv.PATH });
  expect(launchLaneInScope).not.toHaveBeenCalled();
});

it.each(['workspace', '/tmp'])('puts Muse temp outside an ineligible scratchpad under %s', async base => {
  daemonEnv.H2A_SESSION_SCRATCHPAD = join(base === 'workspace' ? workspace : base, 'scratch');
  const { env } = await launch('muse');
  expect(pathWithin(workspace, env.TMPDIR)).toBe(false);
  expect(isSystemTempPath(env.TMPDIR)).toBe(false);
  expect([env.TMP, env.TEMP, env.H2A_LAUNCH_TMPDIR]).toEqual(Array(3).fill(env.TMPDIR));
  expect(statSync(env.TMPDIR).mode & 0o777).toBe(0o700);
  expect(pathWithin(env.H2A_SESSION_SCRATCHPAD, scopedLaunchEnv(env, workspace, 'native-muse').TMPDIR)).toBe(true);
});

it.each([0o755, 0o500])('refuses a reused Muse scope with mode %i', async mode => {
  const scratch = join(fixture, 'scratch');
  const scope = join(scratch, '.h2a-tmp/fixture');
  mkdirSync(scope, { recursive: true, mode: 0o700 });
  chmodSync(scope, mode);
  daemonEnv.H2A_SESSION_SCRATCHPAD = scratch;
  await expect(run('muse')).rejects.toThrow('Muse scratchpad must be a writable directory owned by the daemon user with mode 0700');
  expect(launchLaneInScope).not.toHaveBeenCalled();
  chmodSync(scope, 0o700);
  expect((await launch('muse')).env.TMPDIR).toBe(scope);
});

it('refuses a Muse HOME that resolves inside the worktree', async () => {
  symlinkSync(workspace, join(fixture, 'home-link'));
  daemonEnv.HOME = join(fixture, 'home-link');
  await expect(run('muse')).rejects.toThrow('Muse HOME must be outside the workspace');
  expect(launchLaneInScope).not.toHaveBeenCalled();
});
