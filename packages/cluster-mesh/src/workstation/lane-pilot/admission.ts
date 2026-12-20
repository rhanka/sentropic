import { spawnSync } from 'node:child_process';
import { readFileSync, statfsSync } from 'node:fs';
import { createCapacityAdmission, type CapacityAdmission, type CapacityReservation } from '../../runtime/admission.js';
import { LANE_EXIT_REFUSED, LANE_SLICE, type HeadlessLaneRole, type LaneErrorCode, type WorkstationPolicy } from './types.js';

const GIB = 1024 ** 3;
const ACTIVE_STATES = new Set(['active', 'running']);

export interface ScopeUnitEntry {
  readonly unit: string;
  readonly slice?: string;
  readonly active: string;
}

export interface AdmissionProbes {
  readonly freeDiskBytes?: () => number;
  readonly memAvailableKiB?: () => number | undefined;
  readonly scopeUnits?: () => readonly ScopeUnitEntry[];
  readonly composeProjects?: () => readonly string[];
  readonly capacity?: CapacityAdmission;
}

export interface AdmissionMeasurement {
  readonly freeDiskGiB: number;
  readonly memAvailableKiB: number | undefined;
  readonly totalLaneScopes: number;
  readonly conductorLaneScopes: number;
  readonly dockerStacks: number;
}

export type AdmissionDecision =
  | { readonly admitted: true; readonly measurements: AdmissionMeasurement; readonly reservation?: CapacityReservation }
  | { readonly admitted: false; readonly code: Extract<LaneErrorCode, 'lane-admission-disk' | 'lane-admission-docker' | 'lane-admission-lanes'>; readonly exitCode: typeof LANE_EXIT_REFUSED; readonly reason: string };

const refuse = (
  code: Extract<LaneErrorCode, 'lane-admission-disk' | 'lane-admission-docker' | 'lane-admission-lanes'>,
  reason: string,
): AdmissionDecision => ({ admitted: false, code, exitCode: LANE_EXIT_REFUSED, reason });

export function parseMemAvailableKiB(text: string): number | undefined {
  const m = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(text);
  return m ? Number(m[1]) : undefined;
}

export function parsePsiSomeAvg10(text: string): number | undefined {
  const m = /^some\s+avg10=(\d+(?:\.\d+)?)/m.exec(text);
  return m ? Number(m[1]) : undefined;
}

function defaultScopeUnits(): readonly ScopeUnitEntry[] {
  const res = spawnSync(
    'systemctl',
    ['--user', 'list-units', '--type=scope', '--no-legend', '--plain', '--no-pager'],
    { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] },
  );
  if (res.error || res.status !== 0 || typeof res.stdout !== 'string') return [];
  return res.stdout.split('\n').map((l) => l.trim()).filter(Boolean).flatMap((line) => {
    const [unit, , active] = line.split(/\s+/);
    if (!unit || !unit.endsWith('.scope') || !active) return [];
    const prop = spawnSync('systemctl', ['--user', 'show', '-p', 'Slice', '--value', unit], { encoding: 'utf8', timeout: 3_000, stdio: ['ignore', 'pipe', 'ignore'] });
    const slice = prop.status === 0 ? prop.stdout.trim() : undefined;
    return [{ unit, ...(slice ? { slice } : {}), active }];
  });
}

function defaultComposeProjects(): readonly string[] {
  const res = spawnSync('docker', ['compose', 'ls', '--format', 'json'], {
    encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (res.error || res.status !== 0 || typeof res.stdout !== 'string') return [];
  try {
    const parsed = JSON.parse(res.stdout) as unknown;
    return Array.isArray(parsed)
      ? parsed.map((e) => (e as { Name?: unknown })?.Name).filter((n): n is string => typeof n === 'string')
      : [];
  } catch { return []; }
}

/** Count ONLY active scopes inside `h2a-agents-lanes.slice` (B5: excludes conductors in h2a-agents.slice). */
export function countActiveLaneScopes(units: readonly ScopeUnitEntry[], conductor: string): { total: number; conductor: number } {
  const laneUnits = units.filter((u) => u.slice === LANE_SLICE && ACTIVE_STATES.has(u.active));
  const prefix = `h2a-${conductor}--`;
  return {
    total: laneUnits.length,
    conductor: laneUnits.filter((u) => u.unit.startsWith(prefix)).length,
  };
}

/** Create a host capacity admission tracker reusing `runtime/admission.ts` (M4). */
export function createLaneCapacityAdmission(policy: WorkstationPolicy, generationId: string): CapacityAdmission {
  return createCapacityAdmission({
    generationId,
    config: { maxConcurrent: policy.maxTotalLanes, poolSize: policy.maxTotalLanes },
  });
}

/** Structural admission check; when `reserve` is passed (at scope entry, M4), acquires `reserveBeforeSpawn` atomically. */
export function evaluateLaneAdmission(
  input: {
    readonly policy: WorkstationPolicy;
    readonly role: HeadlessLaneRole;
    readonly conductor: string;
    readonly reserve?: { readonly runId: string; readonly subjectRef: string };
  },
  probes: AdmissionProbes = {},
): AdmissionDecision {
  const { policy, role, conductor } = input;
  const freeDiskBytes = (probes.freeDiskBytes ?? (() => {
    const st = statfsSync('/');
    return st.bavail * st.bsize;
  }))();
  const freeDiskGiB = freeDiskBytes / GIB;
  const minDisk = role === 'build' ? policy.minDiskBuildGiB : policy.minDiskReviewGiB;
  if (freeDiskGiB < minDisk) {
    return refuse('lane-admission-disk', `free disk ${freeDiskGiB.toFixed(1)} GiB < required ${minDisk} GiB for ${role}`);
  }
  const dockerStacks = (probes.composeProjects ?? defaultComposeProjects)().length;
  if (dockerStacks >= policy.maxDockerStacks) {
    return refuse('lane-admission-docker', `active docker stacks ${dockerStacks} >= max ${policy.maxDockerStacks}`);
  }
  const counts = countActiveLaneScopes((probes.scopeUnits ?? defaultScopeUnits)(), conductor);
  if (counts.total >= policy.maxTotalLanes) {
    return refuse('lane-admission-lanes', `active ${LANE_SLICE} scopes ${counts.total} >= max ${policy.maxTotalLanes}`);
  }
  if (counts.conductor >= policy.maxConductorLanes) {
    return refuse('lane-admission-lanes', `conductor '${conductor}' scopes ${counts.conductor} >= max ${policy.maxConductorLanes}`);
  }
  const memAvailableKiB = (probes.memAvailableKiB ?? (() => {
    try { return parseMemAvailableKiB(readFileSync('/proc/meminfo', 'utf8')); }
    catch { return undefined; }
  }))();
  const measurements: AdmissionMeasurement = {
    freeDiskGiB, memAvailableKiB,
    totalLaneScopes: counts.total, conductorLaneScopes: counts.conductor, dockerStacks,
  };
  if (input.reserve && probes.capacity) {
    const res = probes.capacity.reserveBeforeSpawn({
      reservationId: input.reserve.runId,
      subjectRef: input.reserve.subjectRef,
    });
    if (!res.ok) {
      return refuse('lane-admission-lanes', `capacity reservation exhausted (${probes.capacity.reserved}/${probes.capacity.maxConcurrent})`);
    }
    return { admitted: true, measurements, reservation: res.reservation };
  }
  return { admitted: true, measurements };
}
