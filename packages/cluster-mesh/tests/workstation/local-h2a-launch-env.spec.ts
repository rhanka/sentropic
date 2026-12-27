// SPDX-License-Identifier: Apache-2.0

import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { captureCentralAttachment, parseCentralAttachment } from '../../src/workstation/local/h2a/runtime/mcp-central-context.js';
import { centralDaemonEnvironment } from '../../src/workstation/local/h2a/runtime/mcp-central-start.js';
import { startCentralMcpServer } from '../../src/workstation/local/h2a/runtime/mcp-central.js';
import { createMcpRunExecutor } from '../../src/workstation/local/h2a/runtime/mcp/server.js';
import type { H2aRunRequest } from '../../src/workstation/local/h2a/runtime/mcp/agent-launch.js';
import { completeDaemonPath } from '../../src/workstation/local/h2a/runtime/path-safety.js';
import { isSystemTempPath, pathWithin, scopedLaunchEnv } from '../../src/workstation/local/h2a/runtime/scoped-temp.mjs';
import { askCentral, messagingModule } from '../../src/workstation/local/messaging.js';

const { loadLaneScopeAdapter, launchLaneInScope, launchVibeHeadless, centralExecutor, probeH2aOnPath } = vi.hoisted(() => ({
  loadLaneScopeAdapter: vi.fn(), launchLaneInScope: vi.fn(), launchVibeHeadless: vi.fn(), centralExecutor: vi.fn(),
  probeH2aOnPath: vi.fn(),
}));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    // The Docker fixture mount is shared. Model a private mount for this suite.
    statSync: new Proxy(fs.statSync, { apply(target, receiver, args) {
      if (args[0] === '/fixture/bin/h2a') probeH2aOnPath();
      const info = Reflect.apply(target, receiver, args);
      if (args[0] === '/dev/shm' && privateFixtureMount) info.mode &= ~0o022;
      return info;
    } }),
    readFileSync: new Proxy(fs.readFileSync, { apply(target, receiver, args) {
      return args[0] === '/etc/machine-id' ? 'f'.repeat(32) : Reflect.apply(target, receiver, args);
    } }),
  };
});
vi.mock('node:child_process', async importOriginal => {
  const childProcess = await importOriginal<typeof import('node:child_process')>();
  const isFlock = (command: string) => command === '/usr/bin/flock' || command === '/bin/flock';
  // The central has an isolated fixture root. Keep the PATH assertions
  // independent of the test image's support for util-linux flock flags.
  return {
    ...childProcess,
    spawn: (...args: Parameters<typeof childProcess.spawn>) =>
      isFlock(args[0]) ? childProcess.spawn('/bin/true') : childProcess.spawn(...args),
    spawnSync: (...args: Parameters<typeof childProcess.spawnSync>) =>
      isFlock(args[0]) ? childProcess.spawnSync('/bin/true') : childProcess.spawnSync(...args),
  };
});
vi.mock('../../src/workstation/local/h2a/runtime/handover/admission.js', async importOriginal => ({
  ...await importOriginal<object>(),
  // Supply a fixture authority on CI images outside the central's Node support window.
  prepareAuthority: async ({ directory, root, frame }: {
    directory: string; root: string; frame: { machineId: string; bootId: string; pidNamespace: string; nsNet: string };
  }) => {
    mkdirSync(directory, { mode: 0o700, recursive: true });
    const { machineId, bootId, pidNamespace, nsNet } = frame;
    return {
      directory, stateDirectory: directory, frame, rootKey: Buffer.alloc(32, 1), lockKey: Buffer.alloc(32, 2),
      authKeyReference: 'authentication-key.json',
      domain: {
        schemaVersion: 1, revision: 1, uid: process.getuid!(), prefixId: `sha256:${'a'.repeat(64)}`,
        namespaceId: '12345678-1234-1234-1234-123456789abc', canonicalRoot: root,
        canonicalMarkerLocation: join(directory, 'marker.json'), lockSecretReference: 'lock-key.json',
        processFrame: { machineId, bootId, pidNamespace, nsNet },
      },
    };
  },
}));
vi.mock('../../src/workstation/local/h2a/runtime/handover/authenticated-http.js', async importOriginal => {
  const original = await importOriginal<typeof import('../../src/workstation/local/h2a/runtime/handover/authenticated-http.js')>();
  return {
    ...original,
    createAuthenticatedServer: (auth: unknown, fetch: typeof centralFetch, getHealth: () => unknown) => {
      centralFetch = fetch;
      return original.createAuthenticatedServer(auth, fetch, getHealth);
    },
  };
});
vi.mock('../../src/workstation/local/h2a/runtime/mcp/server.js', async importOriginal => {
  const original = await importOriginal<typeof import('../../src/workstation/local/h2a/runtime/mcp/server.js')>();
  return {
    ...original,
    createMcpRunExecutor: (...args: Parameters<typeof original.createMcpRunExecutor>) => {
      const execute = original.createMcpRunExecutor(...args);
      centralExecutor(execute);
      return execute;
    },
  };
});
vi.mock('../../src/workstation/local/h2a/inject-ports.js', async importOriginal => ({
  ...await importOriginal<object>(),
  getH2aEntrypointPath: () => join(home, '.npm-packages/bin/h2a'),
  loadH2aRuntime: async () => ({ checkProfileTrustPreflightSync: () => undefined, launchVibeHeadless }),
  loadLaneScopeAdapter,
}));
vi.mock('../../src/workstation/local/h2a/runtime/governance/vibe-delegation.js', async importOriginal => ({
  ...await importOriginal<object>(),
  authorizeMcpVibeDelegation: () => undefined,
}));

let fixture: string;
let workspace: string;
let home: string;
let daemonEnv: NodeJS.ProcessEnv;
let privateFixtureMount = true;
let centralFetch: ((request: Request) => Response | Promise<Response>) | undefined;

function request(profile: H2aRunRequest['profile'], headless = false): H2aRunRequest {
  return {
    profile, workspace, name: 'fixture', prompt: 'fixture prompt', background: true,
    gateway: 'off', headless, h2aSidecar: false,
  };
}

function run(profile: H2aRunRequest['profile']) {
  return createMcpRunExecutor(fixture, daemonEnv, workspace, true)(request(profile));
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
  mkdirSync(home, { mode: 0o700 });
  daemonEnv = { HOME: home, PATH: '/fixture/bin' };
  loadLaneScopeAdapter.mockResolvedValue({ launchLaneInScope });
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
  privateFixtureMount = true;
  centralFetch = undefined;
  centralExecutor.mockClear();
  probeH2aOnPath.mockClear();
  loadLaneScopeAdapter.mockReset();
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

it('appends the resolved bin and refuses writable ancestors, including a sticky mount', () => {
  const safe = join(home, 'tools');
  const unsafe = join(home, 'shared');
  mkdirSync(safe, { mode: 0o700 });
  mkdirSync(join(unsafe, 'bin'), { recursive: true, mode: 0o700 });
  chmodSync(unsafe, 0o775);
  mkdirSync(join(home, '.local'), { mode: 0o700 });
  symlinkSync(safe, join(home, '.local/bin'));
  symlinkSync(unsafe, join(home, '.npm-global'));
  expect(centralDaemonEnvironment(daemonEnv).PATH).toBe(`${daemonEnv.PATH}${delimiter}${safe}`);
  expect(completeDaemonPath(daemonEnv, join(unsafe, 'bin'))).toBe(`${daemonEnv.PATH}${delimiter}${safe}`);
  privateFixtureMount = false;
  expect(centralDaemonEnvironment(daemonEnv).PATH).toBe(daemonEnv.PATH);
});

it('keeps the default search path only when PATH is absent', () => {
  expect(centralDaemonEnvironment({ HOME: home }).PATH).toBe('/usr/bin:/bin');
  expect(centralDaemonEnvironment({ HOME: home, PATH: '' }).PATH).toBe('');
  const bin = join(home, '.local/bin');
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  expect(centralDaemonEnvironment({ HOME: home }).PATH).toBe(`/usr/bin:/bin:${bin}`);
  expect(centralDaemonEnvironment({ HOME: home, PATH: '' }).PATH).toBe(`:${bin}`);
});

it('finds the same launcher for supervised start and status with an incomplete PATH', async () => {
  const executables = mkdtempSync(join(tmpdir(), 'mesh-msg-exec-'));
  onTestFinished(() => rmSync(executables, { recursive: true, force: true }));
  const bin = join(home, '.npm-global/bin');
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  writeFileSync(join(executables, 'h2a'), `if (process.argv.slice(2).join(' ') === 'central status --json' &&
    process.env.PATH.split(':').includes(${JSON.stringify(bin)})) console.log('{"running":true}');`, { mode: 0o755 });
  symlinkSync(join(executables, 'h2a'), join(bin, 'h2a'));
  const initial = join(fixture, 'system-bin');
  mkdirSync(initial);
  writeFileSync(join(executables, 'setpriv'), '#!/bin/sh\nshift 3\nexec "$@"\n', { mode: 0o755 });
  symlinkSync(join(executables, 'setpriv'), join(initial, 'setpriv'));
  symlinkSync(process.execPath, join(initial, 'node'));
  const env = { HOME: home, PATH: initial };
  expect(messagingModule(env).launch()).toMatchObject({
    command: join(initial, 'node'), args: ['--max-old-space-size=1024', join(bin, 'h2a'), 'mcp-central-serve', '--supervised'],
  });
  expect(await askCentral(env, new AbortController().signal)).toBe('standby');
});

it('completes PATH at central start and shares it with Codex and in-process Vibe', async () => {
  const prefix = join(home, '.npm-packages');
  const installedBin = join(prefix, 'bin');
  const bins = [join(home, '.local/bin'), join(home, '.npm-global/bin'), installedBin];
  for (const bin of bins) mkdirSync(bin, { recursive: true, mode: 0o700 });
  const dist = join(prefix, 'lib/node_modules/@sentropic/h2a/dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'bin.js'), '#!/usr/bin/env node\n', { mode: 0o755 });
  const entry = join(installedBin, 'h2a');
  symlinkSync(join(dist, 'bin.js'), entry);
  vi.stubEnv('HOME', home);
  vi.stubEnv('REMOTE_CLI_CONFIG_HOME', home);
  vi.stubEnv('PATH', '/fixture/bin');
  const path = ['/fixture/bin', ...bins].join(delimiter);
  launchVibeHeadless.mockImplementationOnce(async ({ delegationEnv }, authorize) => {
    const before = process.env.PATH;
    authorize(workspace, workspace);
    await Promise.resolve();
    return { before, inherited: process.env.PATH, delegation: delegationEnv.PATH };
  });
  const central = await startCentralMcpServer({
    root: fixture, runtimeBase: fixture, reapOrphanIdentityWorkers: () => ({ reaped: [], failed: [], changed: [] }),
    autoHandover: { enabled: false },
  });
  if (central.kind !== 'started') throw new Error('Expected a fresh central');
  try {
    const initialized = await centralFetch!(new Request(central.endpoint, {
      method: 'POST',
      headers: { host: new URL(central.endpoint).host, 'content-type': 'application/json',
        accept: 'application/json, text/event-stream', 'x-h2a-workspace': workspace },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } } }),
    }));
    expect(initialized.status, await initialized.text()).toBe(200);
    expect(centralExecutor).toHaveBeenCalledOnce();
    const execute = centralExecutor.mock.calls[0][0];
    probeH2aOnPath.mockClear();
    await execute(request('codex'));
    expect(probeH2aOnPath).not.toHaveBeenCalled();
    expect(launchLaneInScope).toHaveBeenCalledOnce();
    expect(launchLaneInScope.mock.calls[0][0]).toMatchObject({ command: process.execPath, env: { PATH: path } });
    expect(launchLaneInScope.mock.calls[0][0].args[0]).toBe(entry);
    expect(await execute(request('vibe', true))).toEqual({ before: path, inherited: path, delegation: path });
  } finally { await central.stop(); }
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

it('keeps the Muse scratchpad outside the resolved OS temp root', async () => {
  const actual = join(fixture, 'os-temp');
  const alias = join(fixture, 'os-temp-link');
  mkdirSync(join(actual, 'scratch'), { recursive: true, mode: 0o700 });
  symlinkSync(actual, alias);
  vi.stubEnv('TMPDIR', alias);
  daemonEnv.H2A_SESSION_SCRATCHPAD = join(actual, 'scratch');
  const { env } = await launch('muse');
  expect(pathWithin(actual, env.TMPDIR)).toBe(false);
});

it.each(['workspace', 'OS temp'])('rejects a Muse scope inside the %s', async location => {
  const scratch = join(fixture, 'scratch');
  const scope = join(scratch, '.h2a-tmp/fixture');
  mkdirSync(scope, { recursive: true, mode: 0o700 });
  daemonEnv.H2A_SESSION_SCRATCHPAD = scratch;
  if (location === 'workspace') {
    workspace = scope;
    mkdirSync(join(workspace, '.git'));
  } else {
    const alias = join(fixture, 'temp-link');
    symlinkSync(join(scratch, '.h2a-tmp'), alias);
    vi.stubEnv('TMPDIR', alias);
  }
  await expect(run('muse')).rejects.toThrow('Muse scope must be outside the workspace and OS temp');
  expect(launchLaneInScope).not.toHaveBeenCalled();
});

it.each([false, true])('removes an empty Muse scope after confirmed pre-spawn failure (existing: %s)', async existing => {
  const scratch = join(home, 'scratch');
  const scope = join(scratch, '.h2a-tmp/fixture');
  daemonEnv.H2A_SESSION_SCRATCHPAD = scratch;
  if (existing) mkdirSync(scope, { recursive: true, mode: 0o700 });
  loadLaneScopeAdapter.mockRejectedValueOnce(new Error('fixture adapter unavailable'));
  await expect(run('muse')).rejects.toThrow('fixture adapter unavailable');
  expect(existsSync(scope)).toBe(false);
  expect(launchLaneInScope).not.toHaveBeenCalled();
});

it('preserves files added to a new Muse scope while placement is pending', async () => {
  const scratch = join(home, 'scratch');
  const marker = join(scratch, '.h2a-tmp/fixture/other-launch');
  daemonEnv.H2A_SESSION_SCRATCHPAD = scratch;
  launchLaneInScope.mockImplementationOnce(async ({ env }) => {
    await Promise.resolve();
    expect(join(env.TMPDIR, 'other-launch')).toBe(marker);
    writeFileSync(marker, 'keep');
    return { ok: false, reason: 'fixture placement refused' };
  });
  await expect(run('muse')).rejects.toThrow('fixture placement refused');
  expect(readFileSync(marker, 'utf8')).toBe('keep');
});
