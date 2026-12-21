import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, renameSync, statfsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
    if (!unit || !unit.endsWith('.scope') || !unit.startsWith('h2a-') || !active) return [];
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

interface FileReservationEntry extends CapacityReservation {
  readonly ownerPid: number;
}

const defaultPidAlive = (pid: number): boolean => {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return (err as NodeJS.ErrnoException).code === 'EPERM'; }
};

function readReservationsFile(filePath: string, isAlive: (pid: number) => boolean): Record<string, FileReservationEntry> {
  let raw: string;
  try { raw = readFileSync(filePath, 'utf8'); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  if (!raw.trim()) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const live: Record<string, FileReservationEntry> = {};
  for (const [id, entry] of Object.entries(parsed as Record<string, unknown>)) {
    const e = entry as Partial<FileReservationEntry> | null;
    if (e && typeof e.reservationId === 'string' && Number.isSafeInteger(e.ownerPid) && isAlive(e.ownerPid!)) {
      live[id] = e as FileReservationEntry;
    }
  }
  return live;
}

function writeReservationsFile(filePath: string, data: Record<string, FileReservationEntry>): void {
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data)}\n`, { mode: 0o600, flag: 'wx' });
  renameSync(tmp, filePath);
}

/** Create a host capacity admission tracker reusing `runtime/admission.ts` (in-process). */
export function createLaneCapacityAdmission(policy: WorkstationPolicy, generationId: string): CapacityAdmission {
  return createCapacityAdmission({
    generationId,
    config: { maxConcurrent: policy.maxTotalLanes, poolSize: policy.maxTotalLanes },
  });
}

/**
 * M4: cross-process flock-guarded file-backed `CapacityAdmission` under `<stateDir>/capacity/`.
 * Shared by foreground, detached `_supervise`, and direct `executeSupervisedLane` calls.
 */
export function createFileCapacityAdmission(input: {
  readonly stateDir: string;
  readonly policy: WorkstationPolicy;
  readonly generationId: string;
  readonly flockBin?: string;
  readonly isAlive?: (pid: number) => boolean;
  readonly now?: () => Date;
  readonly sleepMs?: (ms: number) => void;
}): CapacityAdmission {
  const dir = join(input.stateDir, 'capacity');
  const lockPath = join(dir, 'capacity.lock');
  const dataPath = join(dir, 'reservations.json');
  const flockBin = input.flockBin ?? 'flock';
  const isAlive = input.isAlive ?? defaultPidAlive;
  const now = input.now ?? (() => new Date());
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const sleepMs = input.sleepMs ?? ((ms: number) => { Atomics.wait(pause, 0, 0, ms); });
  const maxConcurrent = input.policy.maxTotalLanes;

  const withLock = <T>(fn: () => T): T => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fd = openSync(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
    try {
      const st = fstatSync(fd), uid = process.getuid?.();
      if (!st.isFile() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o022) !== 0) {
        throw new Error('unsafe capacity lock file');
      }
      // Short flags (-x -n) work on both util-linux and BusyBox flock (e.g. Wolfi/base/node-dev:26).
      // BusyBox lacks -w/--timeout, so retry with a 30s deadline to preserve blocking-wait semantics.
      const deadline = now().getTime() + 30_000;
      for (;;) {
        const res = spawnSync(flockBin, ['-x', '-n', '3'], {
          stdio: ['ignore', 'ignore', 'ignore', fd], env: {},
        });
        if (res.error) throw res.error;
        if (!res.signal && res.status === 0) break;
        if (res.signal || res.status !== 1) throw new Error(`capacity flock failed: ${res.signal ?? res.status}`);
        const remaining = deadline - now().getTime();
        if (remaining <= 0) throw new Error('capacity flock timed out');
        sleepMs(Math.min(25, remaining));
      }
      return fn();
    } finally {
      closeSync(fd);
    }
  };

  return {
    maxConcurrent,
    poolSize: maxConcurrent,
    get reserved() {
      try { return Object.keys(readReservationsFile(dataPath, isAlive)).length; }
      catch { return 0; }
    },
    reserveBeforeSpawn(candidate) {
      return withLock(() => {
        const entries = readReservationsFile(dataPath, isAlive);
        const existing = entries[candidate.reservationId];
        if (existing) {
          return { ok: true, outcome: 'idempotent_retry', reservation: existing };
        }
        if (Object.keys(entries).length >= maxConcurrent) {
          return { ok: false, reason: 'capacity_exhausted' };
        }
        const reservation: FileReservationEntry = {
          ...candidate,
          generationId: input.generationId,
          reservedAt: now().toISOString(),
          ownerPid: process.pid,
        };
        entries[candidate.reservationId] = reservation;
        writeReservationsFile(dataPath, entries);
        return { ok: true, outcome: 'reserved', reservation };
      });
    },
    release(reservationId) {
      return withLock(() => {
        const entries = readReservationsFile(dataPath, isAlive);
        if (!(reservationId in entries)) return false;
        delete entries[reservationId];
        writeReservationsFile(dataPath, entries);
        return true;
      });
    },
  };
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
