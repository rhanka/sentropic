import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { teardownComposeProjects, writeDoneAtomic, writeJsonAtomic, type CommandRunner } from './teardown.js';
import {
  LANE_RECEIPT_SCHEMA, LANE_SLICE,
  type HeadlessLaneReceipt, type LaneOwnershipManifest,
} from './types.js';
import { resolveExternalLockPath } from './worktree.js';

const UNIT_SAFE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TERMINAL_STATES = new Set(['done', 'failed', 'stalled']);

export function buildSupervisorUnitName(runId: string): string {
  const safe = runId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 48) || 'run';
  return `h2a-lane-sup-${safe}.service`;
}

export function buildLaneScopeUnitName(conductor: string, laneName: string, runId: string): string {
  const c = UNIT_SAFE_RE.test(conductor) ? conductor : 'cond';
  const l = UNIT_SAFE_RE.test(laneName) ? laneName : 'lane';
  const r = runId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 16) || 'run';
  return `h2a-${c}--${l}-${r}.scope`;
}

/** N3: launch supervisor as its own transient user service, decoupled from caller cgroup. */
export function buildSupervisorServiceArgs(input: {
  readonly runId: string;
  readonly nodeBin: string;
  readonly cliPath: string;
  readonly supervisorStatePath: string;
  readonly env?: Readonly<Record<string, string>>;
}): { readonly unit: string; readonly argv: readonly string[] } {
  const unit = buildSupervisorUnitName(input.runId);
  const envArgs = Object.entries(input.env ?? {}).flatMap(([k, v]) => [`--setenv=${k}=${v}`]);
  return {
    unit,
    argv: [
      '--user', '--service-type=exec', `--unit=${unit}`,
      '--property=CollectMode=inactive-or-failed',
      '--property=KillMode=control-group',
      '--property=Restart=no',
      ...envArgs,
      '--', input.nodeBin, input.cliPath, '_supervise', input.supervisorStatePath,
    ],
  };
}

/**
 * B5 + M4: transient scope in child slice `h2a-agents-lanes.slice` wrapping ONLY the `bwrap` execution phase
 * (never entered while waiting in the profile gate).
 */
export function buildLaneScopeArgs(input: {
  readonly conductor: string;
  readonly laneName: string;
  readonly runId: string;
  readonly maxDurationMs: number;
  readonly bwrapBin?: string;
  readonly bwrapArgs: readonly string[];
}): { readonly unit: string; readonly argv: readonly string[] } {
  const unit = buildLaneScopeUnitName(input.conductor, input.laneName, input.runId);
  const runtimeSec = Math.max(60, Math.ceil((input.maxDurationMs + 60_000) / 1_000));
  return {
    unit,
    argv: [
      '--user', '--scope', `--slice=${LANE_SLICE}`, `--unit=${unit}`,
      '-p', 'MemoryHigh=6G', '-p', 'MemoryMax=8G', '-p', 'MemorySwapMax=0',
      '-p', 'CPUQuota=300%', '-p', 'IOWeight=50', '-p', 'TasksMax=512',
      '-p', `RuntimeMaxSec=${runtimeSec}`,
      '--', 'nice', '-n', '19', input.bwrapBin ?? '/usr/bin/bwrap', ...input.bwrapArgs,
    ],
  };
}

export interface ReaperDeps {
  readonly isPidAlive?: (pid: number) => boolean;
  readonly isUnitActive?: (unit: string) => boolean;
  readonly stopUnit?: (unit: string) => void;
  readonly runCompose?: CommandRunner;
}

const defaultPidAlive = (pid: number): boolean => {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
};

/** N3: reap orphaned non-terminal runs whose supervisor died, discarding runTmp & writing receipt + .done. */
export function reapOrphanedLanes(stateDir: string, deps: ReaperDeps = {}): readonly string[] {
  const runsDir = join(stateDir, 'runs');
  if (!existsSync(runsDir)) return [];
  const alive = deps.isPidAlive ?? defaultPidAlive;
  const reaped: string[] = [];
  for (const name of readdirSync(runsDir)) {
    if (!name.endsWith('.lane.json')) continue;
    const manifestPath = join(runsDir, name);
    let m: LaneOwnershipManifest;
    try { m = JSON.parse(readFileSync(manifestPath, 'utf8')) as LaneOwnershipManifest; }
    catch { continue; }
    if (TERMINAL_STATES.has(m.state)) continue;
    const supAlive = (m.supervisorUnit && deps.isUnitActive ? deps.isUnitActive(m.supervisorUnit) : false) || alive(m.supervisorPid);
    if (supAlive) continue;
    if (m.scopeUnit && deps.stopUnit) {
      try { deps.stopUnit(m.scopeUnit); } catch { /* best-effort */ }
    }
    if (m.composeProjects.length > 0) teardownComposeProjects(m.composeProjects, deps.runCompose);
    try { rmSync(m.runTmp, { recursive: true, force: true }); } catch { /* best-effort */ }
    try { rmSync(resolveExternalLockPath(stateDir, m.worktree), { recursive: true, force: true }); } catch { /* best-effort */ }
    const finishedAt = new Date().toISOString();
    const updated: LaneOwnershipManifest = { ...m, state: 'failed', finishedAt };
    writeJsonAtomic(manifestPath, updated);
    const receipt: HeadlessLaneReceipt = {
      schema: LANE_RECEIPT_SCHEMA, runId: m.runId, laneName: m.laneName, conductor: m.conductor,
      profile: m.profile, state: 'failed', code: 'lane-supervisor-died',
      reason: m.profile === 'stp' && existsSync(join(runsDir, m.runId + '.stdout.log'))
        ? 'Answer exists without a terminal receipt.' : `supervisor pid ${m.supervisorPid} exited before writing terminal receipt`,
      retrySafe: false, requestedModel: m.requestedModel ?? 'unknown', effectiveModel: m.profile === 'stp' ? '' : 'unknown',
      ...(m.profile === 'stp' && { jobId: m.laneName }),
      ...(m.scopeUnit ? { scopeUnit: m.scopeUnit } : {}),
      ...(m.supervisorUnit ? { supervisorUnit: m.supervisorUnit } : {}),
      gateWaitMs: 0, runDurationMs: 0, denials: 0, auditedCommits: [],
      allowDocker: m.allowDocker, ...(m.dockerApproval ? { dockerApproval: m.dockerApproval } : {}),
      networkMode: m.profile === 'stp' ? 'none' : 'shared-loopback-deferred-m1', nodeVersion: process.versions.node,
      logs: { stdout: join(runsDir, `${m.runId}.stdout.log`), stderr: join(runsDir, `${m.runId}.stderr.log`) },
      resultPath: m.resultPath,
    };
    writeJsonAtomic(m.resultPath, receipt);
    writeDoneAtomic(m.doneFile, 'failed');
    reaped.push(m.runId);
  }
  return reaped;
}
