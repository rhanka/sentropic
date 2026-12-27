// SPDX-License-Identifier: Apache-2.0

import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  captureCentralAttachment,
  parseCentralAttachment,
} from '../../src/workstation/local/h2a/runtime/mcp-central-context.js';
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
let executableRoot: string;
let workspace: string;
let home: string;
let daemonBin: string;
let requesterBin: string;
let daemonEnv: NodeJS.ProcessEnv;

function executable(dir: string, name: string) {
  mkdirSync(dir, { recursive: true });
  // /dev/shm is often mounted noexec, even when a fixture has the executable bit.
  const target = join(mkdtempSync(join(executableRoot, 'bin-')), name);
  writeFileSync(target, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  symlinkSync(target, join(dir, name));
}

function attachmentPath(path?: string) {
  const attachment = captureCentralAttachment(fixture, workspace, { host: 'claude' }, {
    CLAUDE_CODE_SESSION_ID: 'fixture-session', ...(path === undefined ? {} : { PATH: path }),
  });
  return parseCentralAttachment(Buffer.from(JSON.stringify(attachment)).toString('base64url'), fixture).launchPath;
}

async function run(profile: H2aRunRequest['profile'], requesterPath?: string, headless = false) {
  const execute = createMcpRunExecutor(fixture, daemonEnv, workspace, { requesterPath: attachmentPath(requesterPath) });
  return execute({ profile, workspace, name: 'fixture', prompt: 'fixture prompt', background: true,
    gateway: 'off', headless, h2aSidecar: false });
}

async function launch(profile: H2aRunRequest['profile'], requesterPath?: string) {
  const outcome = await run(profile, requesterPath);
  expect(launchLaneInScope, JSON.stringify(outcome)).toHaveBeenCalledOnce();
  return launchLaneInScope.mock.calls[0][0];
}

beforeEach(() => {
  fixture = mkdtempSync('/dev/shm/cluster-mesh-launch-env-');
  executableRoot = mkdtempSync(join(process.cwd(), 'launch-execs-'));
  workspace = join(fixture, 'workspace');
  home = join(fixture, 'home');
  daemonBin = join(fixture, 'daemon', 'bin');
  requesterBin = join(fixture, 'requester', 'bin');
  mkdirSync(join(workspace, '.git'), { recursive: true });
  mkdirSync(home);
  daemonEnv = { HOME: home, PATH: daemonBin };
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
  launchLaneInScope.mockReset();
  launchVibeHeadless.mockReset();
  rmSync(fixture, { recursive: true, force: true });
  rmSync(executableRoot, { recursive: true, force: true });
});

describe('central CLI launch environment', () => {
  it('uses the transmitted requester PATH for the lane', async () => {
    executable(requesterBin, 'codex');
    const path = [requesterBin, daemonBin].join(delimiter);
    const lane = await launch('codex', path);
    expect(lane).toMatchObject({
      command: '/usr/bin/env', env: { PATH: daemonBin },
    });
    expect(lane.args.slice(0, 2)).toEqual([`PATH=${path}`, process.execPath]);
  });

  it.each(['.local', '.npm-global'])('completes the central PATH with %s/bin when no path was transmitted', async prefix => {
    executable(join(home, prefix, 'bin'), 'codex');
    const lane = await launch('codex');
    expect(lane.args[0]).toBe(
      `PATH=${[daemonBin, join(home, '.local/bin'), join(home, '.npm-global/bin')].join(delimiter)}`,
    );
  });

  it('refuses a missing executable with the searched directories before starting a lane', async () => {
    executable(join(home, '.npm-global/bin'), 'codex');
    mkdirSync(join(requesterBin, 'codex'), { recursive: true });
    const path = [requesterBin, daemonBin].join(delimiter);
    expect(await run('codex', path)).toMatchObject({
      state: 'not-started', code: 'cli-command-not-found',
      error: `codex: command not found (searched: ${path})`,
    });
    expect(await run('codex', '')).toMatchObject({
      state: 'not-started', error: 'codex: command not found (searched: (no directories))',
    });
    expect(launchLaneInScope).not.toHaveBeenCalled();
  });

  it('reports the complete daemon search when the requester did not transmit a PATH', async () => {
    const dirs = [daemonBin, join(home, '.local/bin'), join(home, '.npm-global/bin')];
    expect(await run('codex')).toMatchObject({
      state: 'not-started', error: `codex: command not found (searched: ${dirs.join(delimiter)})`,
    });
    expect(launchLaneInScope).not.toHaveBeenCalled();
  });

  it('starts the Vibe supervisor with the requester PATH and restores it before yielding', async () => {
    executable(requesterBin, 'vibe');
    const centralPath = process.env.PATH;
    launchVibeHeadless.mockImplementationOnce(async (_request, authorize) => {
      const centralPathBeforeAuthorization = process.env.PATH;
      authorize(workspace, workspace);
      const supervisorPath = process.env.PATH;
      await Promise.resolve();
      return { centralPathBeforeAuthorization, supervisorPath, centralPathAfterSpawn: process.env.PATH };
    });
    expect(await run('vibe', requesterBin, true)).toEqual({
      centralPathBeforeAuthorization: centralPath, supervisorPath: requesterBin, centralPathAfterSpawn: centralPath,
    });
    expect(launchLaneInScope).not.toHaveBeenCalled();
  });

  it('keeps Muse temp outside the worktree when its inherited scratchpad is inside it', async () => {
    executable(daemonBin, 'muse');
    daemonEnv.H2A_SESSION_SCRATCHPAD = join(workspace, 'scratch');
    const { env } = await launch('muse');
    expect(pathWithin(workspace, env.TMPDIR)).toBe(false);
    expect(isSystemTempPath(env.TMPDIR)).toBe(false);
    expect(env.TMP).toBe(env.TMPDIR);
    expect(env.TEMP).toBe(env.TMPDIR);
    expect(env.H2A_LAUNCH_TMPDIR).toBe(env.TMPDIR);
    expect(statSync(env.TMPDIR).mode & 0o777).toBe(0o700);
    expect(existsSync(daemonEnv.H2A_SESSION_SCRATCHPAD)).toBe(false);
    const nested = scopedLaunchEnv(env, workspace, 'native-muse');
    expect(pathWithin(env.H2A_SESSION_SCRATCHPAD, nested.TMPDIR)).toBe(true);
    expect(pathWithin(workspace, nested.TMPDIR)).toBe(false);
  });

  it('reuses a configured external scratchpad for Muse', async () => {
    executable(daemonBin, 'muse');
    daemonEnv.H2A_SESSION_SCRATCHPAD = join(fixture, 'external-scratch');
    const { env } = await launch('muse');
    expect(env.H2A_SESSION_SCRATCHPAD).toBe(daemonEnv.H2A_SESSION_SCRATCHPAD);
    expect(env.TMPDIR).toBe(join(daemonEnv.H2A_SESSION_SCRATCHPAD, '.h2a-tmp/fixture'));
  });

  it('replaces a configured scratchpad under the system temp directory for Muse', async () => {
    executable(daemonBin, 'muse');
    daemonEnv.H2A_SESSION_SCRATCHPAD = '/tmp/fixture-muse-scratch';
    const { env } = await launch('muse');
    expect(isSystemTempPath(env.H2A_SESSION_SCRATCHPAD)).toBe(false);
    expect(isSystemTempPath(env.TMPDIR)).toBe(false);
    expect(pathWithin(workspace, env.TMPDIR)).toBe(false);
  });

  it('keeps the usual workspace scope for other profiles', async () => {
    executable(daemonBin, 'codex');
    const { env } = await launch('codex');
    expect(env.TMPDIR).toBe(join(workspace, 'tmp/.h2a-tmp/fixture'));
  });
});
