import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { closeSync, constants, fstatSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseMemAvailableKiB, parsePsiSomeAvg10 } from './admission.js';
import { LANE_EXIT_REFUSED, type HeadlessEngineProfile, type WorkstationPolicy } from './types.js';

export interface GateSlot { readonly index: number; readonly fd: number; }
export interface GateReservation { readonly id: string; readonly pid: number; readonly lane: string; readonly queuedAtMs: number; }
export interface GateLease { readonly id: string; readonly profile: HeadlessEngineProfile; readonly lane: string; readonly slot: GateSlot; readonly waitedMs: number; }
export interface GateStore {
  takeSlot(index: number): GateSlot | undefined;
  dropSlot(slot: GateSlot): void;
  listReservations(): readonly GateReservation[];
  putReservation(row: GateReservation): void;
  dropReservation(id: string): void;
  readQuotaBlock(): string | undefined;
}
export type GateAdmission =
  | { readonly ok: true; readonly lease: GateLease }
  | { readonly ok: false; readonly code: 'lane-quota-blocked' | 'lane-gate-timeout'; readonly exitCode: typeof LANE_EXIT_REFUSED; readonly reason: string };
export interface GateDeps {
  readonly store?: GateStore; readonly now?: () => number; readonly sleep?: (ms: number) => Promise<void>;
  readonly isAlive?: (pid: number) => boolean; readonly memAvailableKiB?: () => number | undefined;
  readonly psiSomeAvg10?: () => number | undefined; readonly acquireStartSpacing?: (spacingMs: number) => Promise<void>;
  readonly pollMs?: number; readonly waitMs?: number; readonly ownerPid?: number;
}

const defaultAlive = (pid: number): boolean => {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
};
const readOpt = (p: string): string | undefined => {
  try { return readFileSync(p, 'utf8'); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw e; }
};
const optDir = (d: string): string[] => {
  try { return readdirSync(d); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []; throw e; }
};

export function resolveProfileGateDir(profile: HeadlessEngineProfile, uid: number | undefined = process.getuid?.()): string | undefined {
  return uid !== undefined ? `/run/user/${uid}/${profile}-gate` : undefined;
}

export function writeQuotaBlock(gateDir: string, reason: string): void {
  mkdirSync(gateDir, { recursive: true, mode: 0o700 });
  const target = join(gateDir, 'quota-block'), tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ reason, blockedAt: new Date().toISOString() })}\n`, { mode: 0o600, flag: 'wx' });
  renameSync(tmp, target);
}

export function createFileGateStore(gateDir: string, flockBin = 'flock'): GateStore {
  const queueDir = join(gateDir, 'queue'), held = new WeakSet<GateSlot>();
  return {
    takeSlot(index) {
      mkdirSync(gateDir, { recursive: true, mode: 0o700 });
      const fd = openSync(join(gateDir, `slot-${index}.lock`), constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
      const slot = { index, fd };
      try {
        const st = fstatSync(fd), uid = process.getuid?.();
        if (!st.isFile() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o022) !== 0) throw new Error('unsafe gate slot file');
        const res = spawnSync(flockBin, ['--exclusive', '--nonblock', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd], env: {} });
        if (res.error) throw res.error;
        if (!res.signal && res.status === 1) return undefined;
        if (res.signal || res.status !== 0) throw new Error(`flock failed: ${res.signal ?? res.status}`);
        held.add(slot); return slot;
      } finally { if (!held.has(slot)) closeSync(fd); }
    },
    dropSlot(slot) { if (held.delete(slot)) closeSync(slot.fd); },
    listReservations: () => optDir(queueDir).flatMap((name) => {
      if (!name.endsWith('.json')) return [];
      const raw = readOpt(join(queueDir, name));
      if (!raw) return [];
      const row = JSON.parse(raw) as GateReservation;
      return typeof row.id === 'string' && Number.isInteger(row.pid) && Number.isSafeInteger(row.queuedAtMs) ? [row] : [];
    }),
    putReservation(row) {
      mkdirSync(queueDir, { recursive: true, mode: 0o700 });
      const target = join(queueDir, `${row.id}.json`), tmp = `${target}.${randomBytes(4).toString('hex')}.tmp`;
      writeFileSync(tmp, JSON.stringify(row), { flag: 'wx', mode: 0o600 });
      try { linkSync(tmp, target); } finally { try { unlinkSync(tmp); } catch { /* gone */ } }
    },
    dropReservation(id) { try { unlinkSync(join(queueDir, `${id}.json`)); } catch { /* gone */ } },
    readQuotaBlock: () => readOpt(join(gateDir, 'quota-block')),
  };
}

export async function acquireAgyStartSpacing(
  lockPath: string, spacingMs: number, sleep = (ms: number) => delay(ms), now = Date.now, flockBin = 'flock',
): Promise<void> {
  if (spacingMs <= 0) return;
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
  const fd = openSync(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  try {
    const lk = spawnSync(flockBin, ['--exclusive', '--timeout', '60', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd], env: {} });
    if (lk.error || lk.signal || lk.status !== 0) return;
    const stampFile = `${lockPath}.last`, last = Number(readOpt(stampFile)?.trim() || '0');
    const wait = Number.isFinite(last) ? Math.max(0, last + spacingMs - now()) : 0;
    if (wait > 0) await sleep(wait);
    const tmp = `${stampFile}.${process.pid}.tmp`;
    writeFileSync(tmp, `${now()}\n`, { mode: 0o600 });
    renameSync(tmp, stampFile);
  } finally { closeSync(fd); }
}

/** Acquire a shared machine-wide flock slot with FIFO fairness, quota-block exit 75, memory/PSI guard, and start spacing. */
export async function acquireProfileGate(
  input: { readonly profile: HeadlessEngineProfile; readonly lane: string; readonly policy: WorkstationPolicy; readonly signal?: AbortSignal },
  deps: GateDeps = {},
): Promise<GateAdmission> {
  const { profile, lane, policy } = input, maxSlots = policy.gateSlots[profile];
  const gateDir = resolveProfileGateDir(profile);
  const store = deps.store ?? (gateDir ? createFileGateStore(gateDir) : undefined);
  if (!store) return { ok: false, code: 'lane-gate-timeout', exitCode: LANE_EXIT_REFUSED, reason: 'profile gate unavailable' };
  const now = deps.now ?? Date.now, sleep = deps.sleep ?? ((ms) => delay(ms)), alive = deps.isAlive ?? defaultAlive;
  const pollMs = deps.pollMs ?? 2_000, waitMs = deps.waitMs ?? 7_200_000;
  const startedAt = now(), id = `${startedAt}-${process.pid}-${randomBytes(4).toString('hex')}`;
  store.putReservation({ id, pid: deps.ownerPid ?? process.pid, lane, queuedAtMs: startedAt });
  try {
    for (;;) {
      input.signal?.throwIfAborted();
      const blocked = store.readQuotaBlock();
      if (blocked !== undefined) return { ok: false, code: 'lane-quota-blocked', exitCode: LANE_EXIT_REFUSED, reason: blocked.trim() || 'quota-block active' };
      const all = [...store.listReservations()].sort((a, b) => a.queuedAtMs - b.queuedAtMs || a.id.localeCompare(b.id));
      for (const row of all) { if (row.id !== id && !alive(row.pid)) store.dropReservation(row.id); }
      const head = all.filter((r) => r.id === id || alive(r.pid))[0];
      const memKiB = (deps.memAvailableKiB ?? (() => { try { return parseMemAvailableKiB(readFileSync('/proc/meminfo', 'utf8')); } catch { return undefined; } }))();
      const psi = (deps.psiSomeAvg10 ?? (() => { try { return parsePsiSomeAvg10(readFileSync('/proc/pressure/memory', 'utf8')); } catch { return undefined; } }))();
      const memOk = (memKiB === undefined || memKiB >= policy.memAvailableFloorGiB * 1024 * 1024) && (psi === undefined || psi <= policy.psiSomeAvg10Max);
      if (head?.id === id && memOk) {
        for (let i = 1; i <= maxSlots; i += 1) {
          const slot = store.takeSlot(i);
          if (slot) {
            const spacingMs = policy.postGateSpacingMs[profile];
            if (spacingMs > 0) {
              if (deps.acquireStartSpacing) await deps.acquireStartSpacing(spacingMs);
              else if (gateDir) await acquireAgyStartSpacing(join(gateDir, '..', `${profile}-start.lock`), spacingMs, sleep, now);
            }
            return { ok: true, lease: { id, profile, lane, slot, waitedMs: now() - startedAt } };
          }
        }
      }
      if (now() - startedAt >= waitMs) return { ok: false, code: 'lane-gate-timeout', exitCode: LANE_EXIT_REFUSED, reason: `gate wait exceeded ${waitMs} ms` };
      await sleep(pollMs);
    }
  } finally { store.dropReservation(id); }
}
