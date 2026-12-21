import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CONDUCTOR_SLICE,
  DEFAULT_WORKSTATION_POLICY,
  LANE_EXIT_REFUSED,
  LANE_SLICE,
  acquireExternalWorktreeLock,
  countActiveLaneScopes,
  createFileCapacityAdmission,
  createLaneCapacityAdmission,
  createLanePilot,
  evaluateLaneAdmission,
  rehydrateExternalWorktreeLock,
  resolveExternalLockPath,
  verifyCallerCgroup,
  verifyDedicatedWorktree,
} from '../../src/workstation/lane-pilot/index.js';

const temps: string[] = [];
afterEach(() => { while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'lp-adm-')); temps.push(d); return d; };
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
const HAS_GIT = (() => { const p = spawnSync('/usr/bin/git', ['--version'], { stdio: 'ignore' }); return !p.error && p.status === 0; })();
const HAS_FLOCK = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'lp-flock-probe-'));
  let fd: number | undefined;
  try {
    fd = openSync(join(dir, 'probe.lock'), constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    const p = spawnSync('flock', ['-x', '-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd], env: {} });
    return !p.error && !p.signal && p.status === 0;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
})();

function makeFakeFlock(dir: string, failCount: number): { bin: string; countFile: string } {
  const bin = join(dir, 'fake-flock');
  const countFile = join(dir, 'count');
  writeFileSync(
    bin,
    `#!/bin/sh
[ "$1" = "-x" ] && [ "$2" = "-n" ] && [ "$3" = "3" ] || exit 2
n=0
[ -f "${countFile}" ] && read -r n < "${countFile}"
n=$((n + 1))
printf '%s\\n' "$n" > "${countFile}"
[ "$n" -le ${failCount} ] && exit 1
exit 0
`,
    { mode: 0o700 },
  );
  return { bin, countFile };
}

describe('lane-pilot B5 caller identity, N3 lock, and M4 admission', () => {
  it('AT-B5: allows conductors in h2a-agents.slice and refuses callers in h2a-agents-lanes.slice via SO_PEERCRED', () => {
    const conductor = verifyCallerCgroup({
      ipcSocket: { fake: true },
      peerCredReader: () => ({ pid: 1001, uid: 1000, gid: 1000 }),
      expectedUid: 1000,
      readCgroup: () => `0::/user.slice/user-1000.slice/user@1000.service/${CONDUCTOR_SLICE}/h2a-sentropic--cond-1.scope\n`,
    });
    expect(conductor.ok).toBe(true);
    if (conductor.ok) expect(conductor.source).toBe('so-peercred');

    const nested = verifyCallerCgroup({
      ipcSocket: { fake: true },
      peerCredReader: () => ({ pid: 1002, uid: 1000, gid: 1000 }),
      expectedUid: 1000,
      readCgroup: () => `0::/user.slice/user-1000.slice/user@1000.service/${CONDUCTOR_SLICE}/${LANE_SLICE}/h2a-sentropic--lane-1.scope\n`,
    });
    expect(nested.ok).toBe(false);
    if (!nested.ok) {
      expect(nested.code).toBe('lane-nested-caller-forbidden');
      expect(nested.exitCode).toBe(LANE_EXIT_REFUSED);
    }
  });

  it('AT-B5: fails closed when no SO_PEERCRED reader is wired and ignores spoofed callerPid', async () => {
    const unattested = verifyCallerCgroup({
      callerPid: 1001,
      readCgroup: () => `0::/user.slice/${CONDUCTOR_SLICE}/h2a-cond.scope\n`,
    });
    expect(unattested.ok).toBe(false);
    if (!unattested.ok) {
      expect(unattested.code).toBe('lane-nested-caller-forbidden');
      expect(unattested.exitCode).toBe(LANE_EXIT_REFUSED);
    }

    const pilot = createLanePilot({ policy: { ...DEFAULT_WORKSTATION_POLICY, stateDir: tmp() }, doctorDeps: { nodeVersion: '24.18.0' } });
    const refused = await pilot.launchHeadlessLane({
      laneName: 'l1', conductor: 'c', callerPid: process.ppid, profile: 'agy', role: 'build',
      worktree: '/tmp/x', authorizedRepoRoot: '/tmp/x', harness: { prompt: 'hi' },
    });
    expect(refused.state).toBe('failed');
    expect(refused.code).toBe('lane-nested-caller-forbidden');

    const spoofed = verifyCallerCgroup({
      callerPid: 1, // attacker spoofs PID 1
      ipcSocket: { fake: true },
      peerCredReader: () => ({ pid: 2222, uid: 1000, gid: 1000 }),
      expectedUid: 1000,
      readCgroup: (pid) => pid === 2222
        ? `0::/user.slice/${CONDUCTOR_SLICE}/${LANE_SLICE}/h2a-evil.scope\n`
        : '0::/init.scope\n',
    });
    expect(spoofed.ok).toBe(false);
    if (!spoofed.ok) expect(spoofed.code).toBe('lane-nested-caller-forbidden');
    const missing = verifyCallerCgroup({ callerPid: 1, ipcSocket: {}, peerCredReader: () => undefined });
    expect(missing.ok).toBe(false);
  });

  it('AT-B5/M4: counts only h2a-agents-lanes.slice scopes and reserves atomically at scope entry', () => {
    const units = [
      { unit: 'h2a-sentropic--cond-1.scope', slice: CONDUCTOR_SLICE, active: 'active' },
      { unit: 'h2a-sentropic--cond-2.scope', slice: CONDUCTOR_SLICE, active: 'active' },
      { unit: 'h2a-sentropic--lane-1.scope', slice: LANE_SLICE, active: 'active' },
      { unit: 'h2a-other--lane-2.scope', slice: LANE_SLICE, active: 'running' },
    ];
    expect(countActiveLaneScopes(units, 'sentropic')).toEqual({ total: 2, conductor: 1 });

    const policy = { ...DEFAULT_WORKSTATION_POLICY, maxTotalLanes: 1 };
    const capacity = createLaneCapacityAdmission(policy, 'gen-1');
    const first = evaluateLaneAdmission(
      { policy, role: 'build', conductor: 'sentropic', reserve: { runId: 'r1', subjectRef: 's1' } },
      { freeDiskBytes: () => 100 * 1024 ** 3, composeProjects: () => [], scopeUnits: () => [], capacity },
    );
    expect(first.admitted).toBe(true);
    const second = evaluateLaneAdmission(
      { policy, role: 'build', conductor: 'sentropic', reserve: { runId: 'r2', subjectRef: 's2' } },
      { freeDiskBytes: () => 100 * 1024 ** 3, composeProjects: () => [], scopeUnits: () => [], capacity },
    );
    expect(second.admitted).toBe(false);
    if (!second.admitted) expect(second.code).toBe('lane-admission-lanes');
    capacity.release('r1');
    expect(capacity.reserved).toBe(0);
  });

  it('AT-M4: waits on contended capacity lock and succeeds when released before the 30s deadline', () => {
    const dir = tmp();
    const { bin, countFile } = makeFakeFlock(dir, 3);
    let t = 0;
    const sleeps: number[] = [];
    const cap = createFileCapacityAdmission({
      stateDir: join(dir, 'state'),
      policy: { ...DEFAULT_WORKSTATION_POLICY, maxTotalLanes: 1 },
      generationId: 'lane-pilot',
      flockBin: bin,
      now: () => new Date(t),
      sleepMs: (ms) => { sleeps.push(ms); t += ms; },
    });
    expect(cap.reserveBeforeSpawn({ reservationId: 'run-wait', subjectRef: 'c:wait' }).ok).toBe(true);
    expect(Number(readFileSync(countFile, 'utf8').trim())).toBe(4);
    expect(sleeps).toEqual([25, 25, 25]);
  });

  it('AT-M4: fails capacity lock acquisition after the 30s deadline using injectable clock', () => {
    const dir = tmp();
    const { bin, countFile } = makeFakeFlock(dir, 100);
    let t = 0;
    const sleeps: number[] = [];
    const cap = createFileCapacityAdmission({
      stateDir: join(dir, 'state'),
      policy: { ...DEFAULT_WORKSTATION_POLICY, maxTotalLanes: 1 },
      generationId: 'lane-pilot',
      flockBin: bin,
      now: () => new Date(t),
      sleepMs: (ms) => { sleeps.push(ms); t += 10_000; },
    });
    expect(() => cap.reserveBeforeSpawn({ reservationId: 'run-timeout', subjectRef: 'c:timeout' })).toThrow('capacity flock timed out');
    expect(Number(readFileSync(countFile, 'utf8').trim())).toBe(4);
    expect(sleeps).toEqual([25, 25, 25]);
    expect(t).toBe(30_000);
  });

  it.skipIf(!HAS_FLOCK)('AT-M4: shares flock-guarded file reservations across independent instances and prunes dead PIDs', { timeout: 15_000 }, () => {
    const stateDir = tmp();
    const policy = { ...DEFAULT_WORKSTATION_POLICY, maxTotalLanes: 1 };
    const capA = createFileCapacityAdmission({ stateDir, policy, generationId: 'lane-pilot' });
    const capB = createFileCapacityAdmission({ stateDir, policy, generationId: 'lane-pilot' });
    expect(capA.reserveBeforeSpawn({ reservationId: 'run-a', subjectRef: 'c:a' }).ok).toBe(true);
    expect(capB.reserved).toBe(1);
    expect(capB.reserveBeforeSpawn({ reservationId: 'run-b', subjectRef: 'c:b' })).toEqual({ ok: false, reason: 'capacity_exhausted' });
    capA.release('run-a');
    expect(capB.reserveBeforeSpawn({ reservationId: 'run-b', subjectRef: 'c:b' }).ok).toBe(true);
    const capPruned = createFileCapacityAdmission({ stateDir, policy, generationId: 'lane-pilot', isAlive: () => false });
    expect(capPruned.reserved).toBe(0);
    expect(capPruned.reserveBeforeSpawn({ reservationId: 'run-c', subjectRef: 'c:c' }).ok).toBe(true);
  });

  it.skipIf(!HAS_GIT)('AT-M1: refuses a linked worktree nested inside the main checkout directory tree', () => {
    const root = nonTmpRoot('.tmp-lp-adm-');
    const repo = join(root, 'repo'), nestedWt = join(repo, 'tmp', 'wt');
    const env = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', HOME: process.env['HOME'] ?? root, GIT_AUTHOR_NAME: 'O', GIT_AUTHOR_EMAIL: 'o@e.com', GIT_COMMITTER_NAME: 'O', GIT_COMMITTER_EMAIL: 'o@e.com', PATH: '/usr/bin:/bin' };
    mkdirSync(repo, { recursive: true });
    execFileSync('/usr/bin/git', ['init', '-b', 'main', repo], { env });
    writeFileSync(join(repo, 'README.md'), 'init\n');
    execFileSync('/usr/bin/git', ['-C', repo, 'add', 'README.md'], { env });
    execFileSync('/usr/bin/git', ['-C', repo, 'commit', '-m', 'init'], { env });
    execFileSync('/usr/bin/git', ['-C', repo, 'worktree', 'add', '-b', 'nested', nestedWt, 'main'], { env });
    const check = verifyDedicatedWorktree(nestedWt, repo, env);
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.code).toBe('lane-worktree-invalid');
      expect(check.reason).toMatch(/outside the main checkout/);
    }
  });

  it('AT-N3: places worktree lock outside lane-writable worktree and supports rehydration', () => {
    const root = tmp(), stateDir = join(root, 'state'), wt = join(root, 'wt');
    mkdirSync(join(wt, '.tmp'), { recursive: true });
    const lockPath = resolveExternalLockPath(stateDir, wt);
    expect(lockPath.startsWith(wt)).toBe(false);
    const first = acquireExternalWorktreeLock(stateDir, wt, 4242, () => true);
    expect(first.ok).toBe(true);
    rmSync(join(wt, '.tmp'), { recursive: true, force: true });
    const second = acquireExternalWorktreeLock(stateDir, wt, 4243, () => true);
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.code).toBe('lane-worktree-occupied');
    if (first.ok) {
      const rehydrated = rehydrateExternalWorktreeLock({ lockDir: first.handle.lockDir, lockFile: first.handle.lockFile, token: first.handle.token });
      rehydrated.stampSupervisor(5252);
      rehydrated.release();
    }
    const third = acquireExternalWorktreeLock(stateDir, wt, 4244, () => true);
    expect(third.ok).toBe(true);
    if (third.ok) third.handle.release();
  });
});
