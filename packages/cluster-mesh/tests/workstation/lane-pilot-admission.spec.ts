import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CONDUCTOR_SLICE,
  DEFAULT_WORKSTATION_POLICY,
  LANE_EXIT_REFUSED,
  LANE_SLICE,
  acquireExternalWorktreeLock,
  countActiveLaneScopes,
  createLaneCapacityAdmission,
  evaluateLaneAdmission,
  resolveExternalLockPath,
  verifyCallerCgroup,
} from '../../src/workstation/lane-pilot/index.js';

const temps: string[] = [];
afterEach(() => { while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'lp-adm-')); temps.push(d); return d; };

describe('lane-pilot B5 caller identity, N3 lock, and M4 admission', () => {
  it('AT-B5: allows conductors in h2a-agents.slice and refuses callers in h2a-agents-lanes.slice', () => {
    const conductor = verifyCallerCgroup({
      callerPid: 1001,
      readCgroup: () => `0::/user.slice/user-1000.slice/user@1000.service/${CONDUCTOR_SLICE}/h2a-sentropic--cond-1.scope\n`,
    });
    expect(conductor.ok).toBe(true);

    const nested = verifyCallerCgroup({
      callerPid: 1002,
      readCgroup: () => `0::/user.slice/user-1000.slice/user@1000.service/${CONDUCTOR_SLICE}/${LANE_SLICE}/h2a-sentropic--lane-1.scope\n`,
    });
    expect(nested.ok).toBe(false);
    if (!nested.ok) {
      expect(nested.code).toBe('lane-nested-caller-forbidden');
      expect(nested.exitCode).toBe(LANE_EXIT_REFUSED);
    }
  });

  it('AT-B5: prefers kernel SO_PEERCRED over spoofed callerPid for IPC callers', () => {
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

  it('AT-N3: places worktree lock outside lane-writable worktree so deleting .tmp cannot drop it', () => {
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
    if (first.ok) first.handle.release();
    const third = acquireExternalWorktreeLock(stateDir, wt, 4244, () => true);
    expect(third.ok).toBe(true);
    if (third.ok) third.handle.release();
  });
});
