import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_WORKSTATION_POLICY,
  LANE_EXIT_REFUSED,
  acquireProfileGate,
  createFileGateStore,
  writeQuotaBlock,
  type GateReservation,
  type GateSlot,
  type GateStore,
} from '../../src/workstation/lane-pilot/index.js';

const temps: string[] = [];
afterEach(() => { while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'lp-gate-')); temps.push(d); return d; };

function memStore(initial: { blocked?: string; occupied?: number } = {}): GateStore & { taken: Set<number>; rows: GateReservation[] } {
  const taken = new Set<number>(Array.from({ length: initial.occupied ?? 0 }, (_, i) => i + 1));
  const rows: GateReservation[] = [];
  return {
    taken, rows,
    takeSlot(i) { if (taken.has(i)) return undefined; taken.add(i); return { index: i, fd: i } as GateSlot; },
    dropSlot(s) { taken.delete(s.index); },
    listReservations: () => [...rows],
    putReservation(r) { rows.push(r); },
    dropReservation(id) { const idx = rows.findIndex((r) => r.id === id); if (idx >= 0) rows.splice(idx, 1); },
    readQuotaBlock: () => initial.blocked,
  };
}

describe('lane-pilot profile gate (A.4)', () => {
  it('refuses immediately with exit 75 when quota-block is active', async () => {
    const dir = tmp();
    writeQuotaBlock(dir, 'agy-account-banned');
    const store = createFileGateStore(dir);
    const res = await acquireProfileGate({ profile: 'agy', lane: 'l1', policy: DEFAULT_WORKSTATION_POLICY }, { store });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('lane-quota-blocked');
      expect(res.exitCode).toBe(LANE_EXIT_REFUSED);
    }
  });

  it('queues under low MemAvailable and admits once memory recovers', async () => {
    const store = memStore();
    let polls = 0, clock = 0;
    const res = await acquireProfileGate(
      { profile: 'vibe', lane: 'l2', policy: DEFAULT_WORKSTATION_POLICY },
      {
        store, now: () => clock, sleep: async (ms) => { clock += ms; polls += 1; },
        pollMs: 100, waitMs: 5_000,
        memAvailableKiB: () => polls < 2 ? 2 * 1024 * 1024 : 16 * 1024 * 1024,
        psiSomeAvg10: () => 1.0,
      },
    );
    expect(res.ok).toBe(true);
    expect(polls).toBe(2);
    if (res.ok) expect(res.lease.waitedMs).toBe(200);
  });

  it('enforces agy 6-slot cap and calls post-gate start spacing hook', async () => {
    const store = memStore({ occupied: 6 });
    let clock = 0, spacedMs = 0;
    const res = await acquireProfileGate(
      { profile: 'agy', lane: 'l3', policy: DEFAULT_WORKSTATION_POLICY },
      {
        store, now: () => clock, pollMs: 50, waitMs: 1_000,
        sleep: async (ms) => { clock += ms; store.taken.delete(6); },
        memAvailableKiB: () => 32 * 1024 * 1024, psiSomeAvg10: () => 0.2,
        acquireStartSpacing: async (ms) => { spacedMs = ms; },
      },
    );
    expect(res.ok).toBe(true);
    expect(spacedMs).toBe(13_000);
  });

  it('reaps dead FIFO waiters so live lanes are not blocked', async () => {
    const store = memStore();
    store.rows.push({ id: '0-dead', pid: 999999, lane: 'ghost', queuedAtMs: 1 });
    const res = await acquireProfileGate(
      { profile: 'vibe', lane: 'live', policy: DEFAULT_WORKSTATION_POLICY },
      { store, isAlive: (pid) => pid !== 999999, memAvailableKiB: () => 32 * 1024 * 1024, psiSomeAvg10: () => 0 },
    );
    expect(res.ok).toBe(true);
    expect(store.rows.some((r) => r.id === '0-dead')).toBe(false);
  });
});
