import { describe, expect, it } from 'vitest';
import {
  runS5aProbeV1,
  type S5aExportStatsV1,
  type S5aProbePortsV1,
} from '../src/workspace-store/s5a-probe.js';

interface TwoNodeFixtureOptions {
  readonly stats?: S5aExportStatsV1;
  readonly initialNodeB?: Readonly<Record<string, string>>;
  readonly replicateToNodeB?: boolean;
  readonly nodeADelayMs?: number;
  readonly readDelayMs?: number;
  readonly staleWindowMs?: number;
  readonly failAt?: 'statExport' | 'publish' | 'readNodeA' | 'readNodeB' | 'nodeAMiss';
  readonly clockSequence?: readonly number[];
}

const flushMicrotasks = async (ticks: number) => {
  for (let i = 0; i < ticks; i += 1) await Promise.resolve();
};

function createTwoNodeFixture(options: TwoNodeFixtureOptions = {}): S5aProbePortsV1 {
  const nodeA = new Map<string, string>();
  const nodeB = new Map<string, string>(Object.entries(options.initialNodeB ?? {}));
  const stats = options.stats ?? { uid: 1000, freeBytes: 40_000_000_000, quotaBytes: 93_000_000_000 };
  let clockMs = 1_000;
  let clockIndex = 0;
  let pendingReplication: { readonly key: string; readonly generation: string; readonly readyAtMs: number } | null = null;
  const syncReplication = () => {
    if (pendingReplication && clockMs >= pendingReplication.readyAtMs) {
      nodeB.set(pendingReplication.key, pendingReplication.generation);
      pendingReplication = null;
    }
  };

  return {
    now: () => {
      if (options.clockSequence) {
        const value = options.clockSequence[Math.min(clockIndex, options.clockSequence.length - 1)];
        clockIndex += 1;
        return value;
      }
      return clockMs;
    },
    async statExport() {
      if (options.failAt === 'statExport') throw new Error('NFS statvfs timed out');
      return stats;
    },
    async publish(key, generation) {
      if (options.failAt === 'publish') throw new Error('Export read-only');
      if (options.failAt !== 'nodeAMiss') nodeA.set(key, generation);
      if (options.replicateToNodeB ?? true) {
        if (options.staleWindowMs !== undefined) {
          pendingReplication = { key, generation, readyAtMs: clockMs + options.staleWindowMs };
        } else {
          nodeB.set(key, generation);
        }
      }
    },
    async readNodeA(key) {
      const start = clockMs;
      await flushMicrotasks((options.nodeADelayMs ?? 0) > 0 ? 5 : 0);
      clockMs = Math.max(clockMs, start + (options.nodeADelayMs ?? 0));
      syncReplication();
      if (options.failAt === 'readNodeA') throw new Error('Node A mount unreachable');
      return nodeA.get(key) ?? null;
    },
    async readNodeB(key) {
      const start = clockMs;
      await flushMicrotasks(1);
      clockMs = Math.max(clockMs, start + (options.readDelayMs ?? 12));
      syncReplication();
      if (options.failAt === 'readNodeB') throw new Error('Node B stale handle');
      return nodeB.get(key) ?? null;
    },
  };
}

describe('workspace-store S5a probe v1', () => {
  it('should report fresh two-node visibility as consistent with latency, UID, free and quota bytes', async () => {
    const ports = createTwoNodeFixture({
      stats: { uid: 2042, freeBytes: 32_212_254_720, quotaBytes: 99_857_989_632 },
      readDelayMs: 14,
    });
    const outcome = await runS5aProbeV1(ports, { key: 'store-key-1', generation: 'gen-2' });
    expect(outcome).toEqual({
      ok: true,
      value: {
        key: 'store-key-1',
        publishedGeneration: 'gen-2',
        nodeAGeneration: 'gen-2',
        nodeBGeneration: 'gen-2',
        visibility: 'consistent',
        staleLookup: false,
        latencyMs: 14,
        exportUid: 2042,
        freeBytes: 32_212_254_720,
        quotaBytes: 99_857_989_632,
      },
    });
  });

  it('should report stale visibility when reader B still sees an older generation than reader A published', async () => {
    const ports = createTwoNodeFixture({
      initialNodeB: { 'store-key-1': 'gen-1' },
      replicateToNodeB: false,
      readDelayMs: 27,
    });
    const outcome = await runS5aProbeV1(ports, { key: 'store-key-1', generation: 'gen-2' });
    expect(outcome).toEqual({
      ok: true,
      value: {
        key: 'store-key-1',
        publishedGeneration: 'gen-2',
        nodeAGeneration: 'gen-2',
        nodeBGeneration: 'gen-1',
        visibility: 'stale',
        staleLookup: false,
        latencyMs: 27,
        exportUid: 1000,
        freeBytes: 40_000_000_000,
        quotaBytes: 93_000_000_000,
      },
    });
  });

  it('should report stale lookup when reader B does not yet see the published key', async () => {
    const ports = createTwoNodeFixture({
      replicateToNodeB: false,
      readDelayMs: 19,
    });
    const outcome = await runS5aProbeV1(ports, { key: 'store-key-2', generation: 'gen-1' });
    expect(outcome).toEqual({
      ok: true,
      value: {
        key: 'store-key-2',
        publishedGeneration: 'gen-1',
        nodeAGeneration: 'gen-1',
        nodeBGeneration: null,
        visibility: 'stale',
        staleLookup: true,
        latencyMs: 19,
        exportUid: 1000,
        freeBytes: 40_000_000_000,
        quotaBytes: 93_000_000_000,
      },
    });
  });

  it.each([
    ['statExport', 'port_failed', 'stat_export'],
    ['publish', 'port_failed', 'publish'],
    ['readNodeA', 'port_failed', 'read_node_a'],
    ['readNodeB', 'port_failed', 'read_node_b'],
    ['nodeAMiss', 'publish_not_visible', 'read_node_a'],
  ] as const)('should return a typed error when %s fails and never a partial pass', async (failAt, code, stage) => {
    const outcome = await runS5aProbeV1(createTwoNodeFixture({ failAt }), {
      key: 'store-key-1',
      generation: 'gen-1',
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) throw new Error('Expected probe failure');
    expect(outcome.error.code).toBe(code);
    expect(outcome.error.stage).toBe(stage);
    expect(outcome.error.message.length).toBeGreaterThan(0);
  });

  it('should reject invalid export measurements with a typed error', async () => {
    const ports = createTwoNodeFixture({
      stats: { uid: -1, freeBytes: 100, quotaBytes: 200 },
    });
    const outcome = await runS5aProbeV1(ports, { key: 'store-key-1', generation: 'gen-1' });
    expect(outcome).toMatchObject({
      ok: false,
      error: { code: 'invalid_measurement', stage: 'stat_export' },
    });
  });

  it('should dispatch reads concurrently and report stale when node A is slow and node B has a short stale window', async () => {
    const ports = createTwoNodeFixture({
      initialNodeB: { 'store-key-1': 'gen-1' },
      nodeADelayMs: 80,
      readDelayMs: 12,
      staleWindowMs: 30,
    });
    const outcome = await runS5aProbeV1(ports, { key: 'store-key-1', generation: 'gen-2' });
    expect(outcome).toMatchObject({
      ok: true,
      value: {
        visibility: 'stale',
        nodeAGeneration: 'gen-2',
        nodeBGeneration: 'gen-1',
        latencyMs: 12,
      },
    });
  });

  it('should measure only node B latency when node A has non-zero latency on a consistent read', async () => {
    const ports = createTwoNodeFixture({
      nodeADelayMs: 50,
      readDelayMs: 14,
    });
    const outcome = await runS5aProbeV1(ports, { key: 'store-key-1', generation: 'gen-2' });
    expect(outcome).toMatchObject({
      ok: true,
      value: { visibility: 'consistent', latencyMs: 14 },
    });
  });

  it('should keep read_node_a and publish_not_visible error precedence over read_node_b', async () => {
    const bothThrow = createTwoNodeFixture({ failAt: 'readNodeA' });
    const failingB = { ...bothThrow, readNodeB: async () => { throw new Error('Node B stale handle'); } };
    await expect(runS5aProbeV1(failingB, { key: 'k', generation: 'g1' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'port_failed', stage: 'read_node_a' },
    });

    const aMiss = createTwoNodeFixture({ failAt: 'nodeAMiss' });
    const aMissAndBThrow = { ...aMiss, readNodeB: async () => { throw new Error('Node B stale handle'); } };
    await expect(runS5aProbeV1(aMissAndBThrow, { key: 'k', generation: 'g1' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'publish_not_visible', stage: 'read_node_a' },
    });
  });

  it('should reject a backward clock jump as invalid_measurement at stage clock', async () => {
    const ports = createTwoNodeFixture({ clockSequence: [1_000, 995] });
    const outcome = await runS5aProbeV1(ports, { key: 'store-key-1', generation: 'gen-1' });
    expect(outcome).toMatchObject({
      ok: false,
      error: { code: 'invalid_measurement', stage: 'clock' },
    });
  });
});
