import { EventEmitter } from 'node:events';
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_WORKSTATION_POLICY,
  LANE_SLICE,
  acquireExternalWorktreeLock,
  buildLaneScopeArgs,
  buildSupervisorServiceArgs,
  createFileCapacityAdmission,
  createLanePilot,
  executeSupervisedLane,
  reapOrphanedLanes,
  runLanePilotDoctor,
  teardownComposeProjects,
  type GateStore,
  type LaneOwnershipManifest,
} from '../../src/workstation/lane-pilot/index.js';

const temps: string[] = [];
afterEach(() => { while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'lp-sup-')); temps.push(d); return d; };
const nonTmpRoot = (prefix: string): string => {
  const home = homedir();
  for (const base of [process.cwd(), '/dev/shm', home]) {
    if (/^\/(?:private\/)?(?:tmp|var\/tmp)(?:\/|$)/.test(base)) continue;
    try {
      const parent = base === home ? join(home, '.cache') : base;
      mkdirSync(parent, { recursive: true });
      const d = mkdtempSync(join(parent, prefix));
      temps.push(d);
      return d;
    } catch { /* try next candidate */ }
  }
  throw new Error('no writable non-/tmp directory found');
};

const fakeGateStore = (): GateStore => {
  const rows: Array<{ id: string; pid: number; lane: string; queuedAtMs: number }> = [];
  return {
    takeSlot: (i) => ({ index: i, fd: i }),
    dropSlot: () => {},
    listReservations: () => [...rows],
    putReservation: (r) => { rows.push(r); },
    dropReservation: (id) => { const idx = rows.findIndex((r) => r.id === id); if (idx >= 0) rows.splice(idx, 1); },
    readQuotaBlock: () => undefined,
  };
};

function fakeSpawn(behavior: (child: EventEmitter & { stdout: PassThrough; stderr: PassThrough; stdin: PassThrough; pid: number; kill: () => boolean }) => void) {
  return () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
      pid: 12345, kill: () => { child.emit('exit', null); return true; },
    });
    setTimeout(() => behavior(child), 10);
    return child as unknown as ChildProcess;
  };
}

function initGit(root: string): { commonGitDir: string; wt: string; baseSha: string } {
  const repo = join(root, 'repo'), wt = join(root, 'wt');
  const env = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: '/nonexistent', GIT_AUTHOR_NAME: 'O', GIT_AUTHOR_EMAIL: 'o@e.com', GIT_COMMITTER_NAME: 'O', GIT_COMMITTER_EMAIL: 'o@e.com', PATH: '/usr/bin:/bin' };
  mkdirSync(repo, { recursive: true });
  execFileSync('/usr/bin/git', ['init', '-b', 'main', repo], { env });
  writeFileSync(join(repo, 'README.md'), 'init\n');
  execFileSync('/usr/bin/git', ['-C', repo, 'add', 'README.md'], { env });
  execFileSync('/usr/bin/git', ['-C', repo, 'commit', '-m', 'init'], { env });
  execFileSync('/usr/bin/git', ['-C', repo, 'worktree', 'add', '-b', 'lane-1', wt, 'main'], { env });
  const baseSha = execFileSync('/usr/bin/git', ['-C', wt, 'rev-parse', 'HEAD'], { env, encoding: 'utf8' }).trim();
  return { commonGitDir: join(repo, '.git'), wt, baseSha };
}

const HAS_GIT = (() => {
  const probe = spawnSync('/usr/bin/git', ['--version'], { stdio: 'ignore' });
  return !probe.error && probe.status === 0;
})();
const HAS_FLOCK = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'lp-flock-probe-'));
  let fd: number | undefined;
  try {
    fd = openSync(join(dir, 'probe.lock'), constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    const probe = spawnSync('flock', ['-x', '-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd], env: {} });
    return !probe.error && !probe.signal && probe.status === 0;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
})();

describe('lane-pilot scope runner, N3 reaper, supervisor, and doctor', () => {
  it('AT-N3/B5: builds transient supervisor service and h2a-agents-lanes.slice scope args', () => {
    const svc = buildSupervisorServiceArgs({ runId: 'r1', nodeBin: '/opt/node24', cliPath: '/opt/cli.js', supervisorStatePath: '/s/r1.json' });
    expect(svc.argv).toContain('--service-type=exec');
    expect(svc.argv).toContain('--property=KillMode=control-group');
    expect(svc.argv).toContain('_supervise');
    const scope = buildLaneScopeArgs({ conductor: 'h-cond', laneName: 'l1', runId: 'r1', maxDurationMs: 60_000, bwrapArgs: ['--ro-bind', '/', '/'] });
    expect(scope.argv).toContain(`--slice=${LANE_SLICE}`);
    expect(scope.argv).toContain('MemoryMax=8G');
    expect(scope.argv.join(' ')).not.toContain('MemoryHigh');
  });

  it('AT-N3: reaps orphaned non-terminal run, cleans lock & runTmp, writes receipt + .done', () => {
    const stateDir = tmp(), runsDir = join(stateDir, 'runs'), runTmp = join(stateDir, 'tmp', 'dead-1');
    mkdirSync(runsDir, { recursive: true }); mkdirSync(runTmp, { recursive: true });
    const manifest: LaneOwnershipManifest = {
      schema: 'h2a.lane-ownership.v1', runId: 'dead-1', laneName: 'l-dead', conductor: 'c', profile: 'vibe',
      worktree: '/wt/dead', authorizedRepoRoot: '/repo', slice: LANE_SLICE, supervisorPid: 999999,
      state: 'running', allowDocker: false, composeProjects: [], runTmp,
      resultPath: join(runsDir, 'dead-1.result.json'), doneFile: join(runsDir, 'dead-1.done'), startedAt: new Date().toISOString(),
    };
    writeFileSync(join(runsDir, 'dead-1.lane.json'), JSON.stringify(manifest));
    const reaped = reapOrphanedLanes(stateDir, { isPidAlive: () => false });
    expect(reaped).toEqual(['dead-1']);
    expect(existsSync(runTmp)).toBe(false);
    expect(readFileSync(manifest.doneFile, 'utf8')).toBe('failed\n');
    expect(JSON.parse(readFileSync(manifest.resultPath, 'utf8')).code).toBe('lane-supervisor-died');
  });

  it.skipIf(!HAS_GIT)('excludes gate wait from idle watchdog, ignores fake logs (M3), writes receipts + mirror, and cleans runTmp (N1)', async () => {
    const root = tmp(), stateDir = join(root, 'state'), mirrorDir = join(root, 'mirror'), runTmp = join(root, 'runTmp');
    const git = initGit(root);
    const receipt = await executeSupervisedLane(
      {
        runId: 'sup-1', policy: { ...DEFAULT_WORKSTATION_POLICY, stateDir }, stateDir,
        worktree: { worktree: git.wt, repoRoot: join(root, 'repo'), commonGitDir: git.commonGitDir, linkedGitDir: join(git.commonGitDir, 'worktrees', 'wt'), branch: 'lane-1', baseSha: git.baseSha },
        model: 'gemini-helium-high', runTmp,
        resultPath: join(stateDir, 'runs', 'sup-1.result.json'), manifestPath: join(stateDir, 'runs', 'sup-1.lane.json'), doneFile: join(stateDir, 'runs', 'sup-1.done'),
        req: { laneName: 'l1', conductor: 'c', callerPid: process.pid, profile: 'agy', role: 'build', worktree: git.wt, authorizedRepoRoot: join(root, 'repo'), idleTimeoutMs: 500, mirrorDir, harness: { prompt: 'do work' } },
      },
      {
        gateStore: fakeGateStore(), gateDir: join(root, 'gate'),
        gateDeps: { now: (() => { let t = 0; return () => (t += 100); })(), memAvailableKiB: () => 32 * 1024 * 1024, psiSomeAvg10: () => 0, acquireStartSpacing: async () => {} },
        admissionProbes: { freeDiskBytes: () => 100 * 1024 ** 3, composeProjects: () => [], scopeUnits: () => [] },
        useScopeWrapper: false,
        spawnImpl: fakeSpawn((child) => { child.stdout.write('{"model":"gemini-helium-high"}\n'); child.emit('exit', 0); }),
      },
    );
    expect(receipt.state).toBe('done');
    expect(existsSync(runTmp)).toBe(false);
    expect(readFileSync(join(mirrorDir, 'l1.done'), 'utf8')).toBe('done\n');
    expect(JSON.parse(readFileSync(join(mirrorDir, 'l1.result.json'), 'utf8')).state).toBe('done');
  });

  it.skipIf(!HAS_GIT || !HAS_FLOCK)('AT-M4: two concurrent executeSupervisedLane runs cannot both pass admission at maxTotalLanes - 1', async () => {
    const root = tmp(), stateDir = join(root, 'state');
    const gitA = initGit(join(root, 'a')), gitB = initGit(join(root, 'b'));
    const policy = { ...DEFAULT_WORKSTATION_POLICY, stateDir, maxTotalLanes: 2 };
    const pre = createFileCapacityAdmission({ stateDir, policy, generationId: 'lane-pilot' });
    expect(pre.reserveBeforeSpawn({ reservationId: 'pre-existing', subjectRef: 'c:pre' }).ok).toBe(true);
    const makePlan = (runId: string, git: ReturnType<typeof initGit>, wtRoot: string) => ({
      runId, policy, stateDir,
      worktree: { worktree: git.wt, repoRoot: join(wtRoot, 'repo'), commonGitDir: git.commonGitDir, linkedGitDir: join(git.commonGitDir, 'worktrees', 'wt'), branch: 'lane-1', baseSha: git.baseSha },
      model: 'gemini-helium-high', runTmp: join(stateDir, 'tmp', runId),
      resultPath: join(stateDir, 'runs', `${runId}.result.json`), manifestPath: join(stateDir, 'runs', `${runId}.lane.json`), doneFile: join(stateDir, 'runs', `${runId}.done`),
      req: { laneName: runId, conductor: 'c', profile: 'agy' as const, role: 'build' as const, worktree: git.wt, authorizedRepoRoot: join(wtRoot, 'repo'), idleTimeoutMs: 500, harness: { prompt: 'work' } },
    });
    const deps = {
      gateStore: fakeGateStore(), gateDir: join(root, 'gate'),
      gateDeps: { pollMs: 10, now: (() => { let t = 0; return () => (t += 100); })(), memAvailableKiB: () => 32 * 1024 * 1024, psiSomeAvg10: () => 0, acquireStartSpacing: async () => {} },
      admissionProbes: { freeDiskBytes: () => 100 * 1024 ** 3, composeProjects: () => [], scopeUnits: () => [] },
      useScopeWrapper: false,
      spawnImpl: fakeSpawn((child) => { setTimeout(() => { child.stdout.write('{"model":"gemini-helium-high"}\n'); child.emit('exit', 0); }, 80); }),
    };
    const [r1, r2] = await Promise.all([
      executeSupervisedLane(makePlan('r1', gitA, join(root, 'a')), deps),
      executeSupervisedLane(makePlan('r2', gitB, join(root, 'b')), deps),
    ]);
    const states = [r1, r2].map((r) => r.state).sort();
    expect(states).toEqual(['done', 'failed']);
    const failed = [r1, r2].find((r) => r.state === 'failed');
    expect(failed?.code).toBe('lane-admission-lanes');
    expect(pre.reserved).toBe(1);
    pre.release('pre-existing');
    expect(pre.reserved).toBe(0);
  });

  it.skipIf(!HAS_GIT)('AT-M2: detached systemd-run spawn failure returns failed and unlocks the worktree immediately', async () => {
    const root = nonTmpRoot('.tmp-lp-sup-');
    const stateDir = join(root, 'state');
    const git = initGit(root);
    const pilot = createLanePilot({
      policy: { ...DEFAULT_WORKSTATION_POLICY, stateDir },
      doctorDeps: { nodeVersion: '24.18.0' },
      ipcSocket: { fake: true },
      peerCredReader: () => ({ pid: 1001, uid: 1000, gid: 1000 }),
      readCgroup: () => '0::/user.slice/h2a-agents.slice/h2a-cond.scope\n',
      admissionProbes: { freeDiskBytes: () => 100 * 1024 ** 3, composeProjects: () => [], scopeUnits: () => [] },
      systemdRunBin: join(root, 'missing-systemd-run'),
    });
    const receipt = await pilot.launchHeadlessLane({
      laneName: 'l-det', conductor: 'c', profile: 'agy', role: 'build',
      worktree: git.wt, authorizedRepoRoot: join(root, 'repo'), foreground: false, harness: { prompt: 'hi' },
    });
    expect(receipt.state).toBe('failed');
    expect(receipt.code).toBe('lane-cage-unavailable');
    const relock = acquireExternalWorktreeLock(stateDir, git.wt, 4242, () => true);
    expect(relock.ok).toBe(true);
    if (relock.ok) relock.handle.release();
  });

  it('tears down compose projects and runs doctor/status port checks', async () => {
    const calls: string[][] = [];
    const res = teardownComposeProjects(['proj-a', 'bad name!'], (cmd, args) => { calls.push([cmd, ...args]); return { status: 0 }; });
    expect(res).toEqual([{ project: 'proj-a', ok: true }, { project: 'bad name!', ok: false, error: 'invalid compose project name' }]);
    expect(calls).toEqual([['docker', 'compose', '-p', 'proj-a', 'down', '-v']]);

    const doc = runLanePilotDoctor(DEFAULT_WORKSTATION_POLICY, { nodeVersion: '24.18.0', exists: () => false, commandOk: () => true });
    expect(doc.nodeVersion).toBe('24.18.0');
    expect(doc.checks.find((c) => c.name === 'node-runtime')?.ok).toBe(true);

    const pilot = createLanePilot({ policy: { ...DEFAULT_WORKSTATION_POLICY, stateDir: tmp() }, doctorDeps: { nodeVersion: '22.22.1' } });
    const refused = await pilot.launchHeadlessLane({ laneName: 'l1', conductor: 'c', callerPid: process.pid, profile: 'agy', role: 'build', worktree: '/tmp/x', authorizedRepoRoot: '/tmp/x', harness: { prompt: 'hi' } });
    expect(refused.code).toBe('lane-runtime-unsupported-node');
  });
});
