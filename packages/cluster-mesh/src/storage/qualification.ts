// Row 23 (Q0) — Backend-neutral indicative storage qualification harness
// (SPEC_L3A §16.3–16.4, §17.3 Q0; SPEC_LIVE §13; plan/09 Row 23 Q0 & Row 42b Q0-P).
//
// Neutral: no @sentropic/engram-live, pg, drizzle or host-application imports.
// Records indicative stage/seal/publication/read/recovery latencies, queue
// occupancy, literal RSS memory accounting, and Linux /proc process inventory
// WITHOUT emitting a threshold pass/fail verdict (Q0 is indicative only).

import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

export type Q0Tier = 'routine' | 'qualification';
export type Q0BackendKind = 'sqlite' | 'postgres';
export type Q0FixtureSource = 'git-binary' | 'protocol-wire-fixture';
export type Q0ProcessRole = 'collector-runner' | 'sqlite-owner' | 'postgres-server' | 'git-child';

export interface Q0TierSpec {
  readonly tier: Q0Tier;
  readonly mainCommits: number;
  readonly prCommits: number;
  readonly mergeEvery: number;
}

/** L0 corpus tiers (engram tests/fixtures/live-git-corpus.json). */
export const Q0_CORPUS_TIERS: Readonly<Record<Q0Tier, Q0TierSpec>> = Object.freeze({
  routine: Object.freeze({
    tier: 'routine',
    mainCommits: 257,
    prCommits: 17,
    mergeEvery: 32,
  }),
  qualification: Object.freeze({
    tier: 'qualification',
    mainCommits: 100_001,
    prCommits: 1_501,
    mergeEvery: 2_000,
  }),
});

export interface Q0LatencySummary {
  readonly count: number;
  readonly minMs: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
  readonly totalMs: number;
}

export interface Q0ProcessInventoryEntry {
  readonly pid: number;
  readonly role: Q0ProcessRole;
  readonly rssBytes: number;
  readonly command: string;
}

export interface Q0MemoryAccounting {
  readonly rule: 'literal-rss-baseline';
  readonly includesGitChildren: true;
  readonly runnerRssBytes: number;
  readonly backendOwnerRssBytes: number;
  readonly aggregateRssBytes: number;
  readonly peakAggregateRssBytes: number;
}

export interface Q0QueueOccupancySnapshot {
  readonly maxConcurrentActive: number;
  readonly hotCompleted: number;
  readonly historicalCompleted: number;
}

export interface Q0CorpusCounts {
  readonly expectedMainCommits: number;
  readonly expectedPrCommits: number;
  readonly ingestedMainCommits: number;
  readonly ingestedPrCommits: number;
  readonly ingestedTotalCommits: number;
  readonly ingestedChangedFiles: number;
  readonly batchesDelivered: number;
  readonly gitLaunches: number;
  readonly truncated: boolean;
}

export interface Q0RecoveryMeasurement {
  readonly durationMs: number;
  readonly previousGenerationReadable: boolean;
  readonly pendingWorkRescheduled: boolean;
  readonly recoveredCommitCount: number;
}

export interface Q0MeasurementRecord {
  readonly schemaVersion: 'q0-indicative/1';
  readonly status: 'indicative-no-verdict';
  readonly verdict: 'none';
  readonly tier: Q0Tier;
  readonly backend: Q0BackendKind;
  readonly fixtureSource: Q0FixtureSource;
  readonly producerPackage: string;
  readonly nodeVersion: string;
  readonly engineVersion: string;
  readonly platform: string;
  readonly recordedAt: string;
  readonly corpus: Q0CorpusCounts;
  readonly stage: Q0LatencySummary;
  readonly sealAndPublish: Q0LatencySummary;
  readonly reads: Q0LatencySummary;
  readonly recovery: Q0RecoveryMeasurement;
  readonly queueOccupancy: Q0QueueOccupancySnapshot;
  readonly memory: Q0MemoryAccounting;
  readonly processInventory: readonly Q0ProcessInventoryEntry[];
}

export interface Q0ProcessRef {
  readonly pid: number;
  readonly role: Q0ProcessRole;
  readonly command: string;
}

export interface Q0StagePublishMetrics {
  readonly corpus: Q0CorpusCounts;
  readonly stageSamplesMs: readonly number[];
  readonly sealPublishSamplesMs: readonly number[];
  readonly peakAggregateRssBytes: number;
}

export interface Q0WorkloadHooks {
  readonly tier: Q0Tier;
  readonly backend: Q0BackendKind;
  readonly fixtureSource: Q0FixtureSource;
  readonly producerPackage: string;
  readonly engineVersion: string;
  readonly now?: () => string;
  readonly getProcessRefs: () => readonly Q0ProcessRef[];
  readonly getQueueOccupancy: () => Q0QueueOccupancySnapshot;
  readonly runIngestion: (sampleMemory: () => number) => Promise<Q0StagePublishMetrics>;
  readonly runBoundedReads: (sampleMemory: () => number) => Promise<readonly number[]>;
  readonly runRecovery: (sampleMemory: () => number) => Promise<Q0RecoveryMeasurement>;
}

const roundMs = (value: number): number => Math.round(value * 1000) / 1000;

export const summarizeLatencies = (samplesMs: readonly number[]): Q0LatencySummary => {
  if (samplesMs.length === 0) {
    return Object.freeze({ count: 0, minMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, totalMs: 0 });
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const total = sorted.reduce((acc, v) => acc + v, 0);
  const percentile = (p: number): number => {
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return sorted[idx]!;
  };
  return Object.freeze({
    count: sorted.length,
    minMs: roundMs(sorted[0]!),
    p50Ms: roundMs(percentile(50)),
    p95Ms: roundMs(percentile(95)),
    maxMs: roundMs(sorted[sorted.length - 1]!),
    totalMs: roundMs(total),
  });
};

export const readProcessRssBytes = (pid: number): number => {
  if (pid === process.pid) {
    return process.memoryUsage().rss;
  }
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const match = /^VmRSS:\s+(\d+)\s+kB/m.exec(status);
    if (match) {
      return Number(match[1]) * 1024;
    }
  } catch {
    /* process may have exited or /proc may be unavailable */
  }
  return 0;
};

export const collectProcessInventory = (
  refs: readonly Q0ProcessRef[],
): readonly Q0ProcessInventoryEntry[] =>
  Object.freeze(
    refs.map((ref) =>
      Object.freeze({
        pid: ref.pid,
        role: ref.role,
        rssBytes: readProcessRssBytes(ref.pid),
        command: ref.command,
      }),
    ),
  );

export const resolveQ0TierFromEnv = (env: Readonly<Record<string, string | undefined>> = process.env): Q0Tier =>
  env['CM_Q0_TIER'] === 'qualification' ? 'qualification' : 'routine';

/** GL4-FIX1 F4: per-case vitest budgets (ms), scaled by tier. The routine tier
 * (274 commits) keeps the shipped 60 s budget unchanged. The qualification
 * tier is explicit opt-in only (`CM_Q0_TIER=qualification`, class D floor):
 * its 101,502-commit corpus is ~370x the routine corpus (~2.5 s of ingest per
 * routine case extrapolates to tens of minutes per qualification case), so
 * the shipped 60 s could never finish — it failed on timeout, not on a
 * threshold. The 1 h budget covers corpus preparation, ingest, and both
 * cases' full-corpus runs; it is an execution budget, not a verdict. */
export const Q0_CASE_TIMEOUT_MS: Readonly<Record<Q0Tier, number>> = Object.freeze({
  routine: 60_000,
  qualification: 3_600_000,
});

export const q0CaseTimeoutMs = (tier: Q0Tier): number => Q0_CASE_TIMEOUT_MS[tier];

export const measureDurationMs = async <T>(fn: () => Promise<T>): Promise<{ readonly value: T; readonly durationMs: number }> => {
  const start = performance.now();
  const value = await fn();
  const durationMs = roundMs(performance.now() - start);
  return { value, durationMs };
};

export const runQ0Measurement = async (hooks: Q0WorkloadHooks): Promise<Q0MeasurementRecord> => {
  let peakAggregateRssBytes = 0;

  const sampleMemory = (): number => {
    const inv = collectProcessInventory(hooks.getProcessRefs());
    const agg = inv.reduce((sum, entry) => sum + entry.rssBytes, 0);
    if (agg > peakAggregateRssBytes) peakAggregateRssBytes = agg;
    return agg;
  };

  sampleMemory();
  const ingestion = await hooks.runIngestion(sampleMemory);
  if (ingestion.peakAggregateRssBytes > peakAggregateRssBytes) {
    peakAggregateRssBytes = ingestion.peakAggregateRssBytes;
  }
  const readSamples = await hooks.runBoundedReads(sampleMemory);
  const recovery = await hooks.runRecovery(sampleMemory);

  const finalInventory = collectProcessInventory(hooks.getProcessRefs());
  const runnerRssBytes = finalInventory
    .filter((entry) => entry.role === 'collector-runner')
    .reduce((sum, entry) => sum + entry.rssBytes, 0);
  const backendOwnerRssBytes = finalInventory
    .filter((entry) => entry.role === 'sqlite-owner' || entry.role === 'postgres-server')
    .reduce((sum, entry) => sum + entry.rssBytes, 0);
  const aggregateRssBytes = finalInventory.reduce((sum, entry) => sum + entry.rssBytes, 0);
  if (aggregateRssBytes > peakAggregateRssBytes) {
    peakAggregateRssBytes = aggregateRssBytes;
  }

  return Object.freeze({
    schemaVersion: 'q0-indicative/1',
    status: 'indicative-no-verdict',
    verdict: 'none',
    tier: hooks.tier,
    backend: hooks.backend,
    fixtureSource: hooks.fixtureSource,
    producerPackage: hooks.producerPackage,
    nodeVersion: process.version,
    engineVersion: hooks.engineVersion,
    platform: `${process.platform}/${process.arch}`,
    recordedAt: (hooks.now ?? (() => new Date().toISOString()))(),
    corpus: Object.freeze({ ...ingestion.corpus }),
    stage: summarizeLatencies(ingestion.stageSamplesMs),
    sealAndPublish: summarizeLatencies(ingestion.sealPublishSamplesMs),
    reads: summarizeLatencies(readSamples),
    recovery: Object.freeze({ ...recovery }),
    queueOccupancy: Object.freeze({ ...hooks.getQueueOccupancy() }),
    memory: Object.freeze({
      rule: 'literal-rss-baseline',
      includesGitChildren: true,
      runnerRssBytes,
      backendOwnerRssBytes,
      aggregateRssBytes,
      peakAggregateRssBytes,
    }),
    processInventory: finalInventory,
  });
};

export const formatQ0RecordMarkdown = (record: Q0MeasurementRecord): string => {
  const lines: string[] = [
    `### Q0 Indicative Record (${record.backend}, tier=${record.tier})`,
    '',
    `- **Status:** \`${record.status}\` (verdict: \`${record.verdict}\`)`,
    `- **Producer:** \`${record.producerPackage}\``,
    `- **Runtime:** Node \`${record.nodeVersion}\`, engine \`${record.engineVersion}\`, platform \`${record.platform}\``,
    `- **Fixture source:** \`${record.fixtureSource}\``,
    `- **Corpus:** main=${record.corpus.ingestedMainCommits}/${record.corpus.expectedMainCommits}, pr=${record.corpus.ingestedPrCommits}/${record.corpus.expectedPrCommits}, total=${record.corpus.ingestedTotalCommits}, changedFiles=${record.corpus.ingestedChangedFiles}, batches=${record.corpus.batchesDelivered}, gitLaunches=${record.corpus.gitLaunches}, truncated=${record.corpus.truncated}`,
    `- **Stage (ms):** count=${record.stage.count}, p50=${record.stage.p50Ms}, p95=${record.stage.p95Ms}, max=${record.stage.maxMs}, total=${record.stage.totalMs}`,
    `- **Seal & publish (ms):** count=${record.sealAndPublish.count}, p50=${record.sealAndPublish.p50Ms}, p95=${record.sealAndPublish.p95Ms}, max=${record.sealAndPublish.maxMs}, total=${record.sealAndPublish.totalMs}`,
    `- **Bounded reads (ms):** count=${record.reads.count}, p50=${record.reads.p50Ms}, p95=${record.reads.p95Ms}, max=${record.reads.maxMs}`,
    `- **Recovery:** durationMs=${record.recovery.durationMs}, previousGenerationReadable=${record.recovery.previousGenerationReadable}, pendingWorkRescheduled=${record.recovery.pendingWorkRescheduled}, recoveredCommitCount=${record.recovery.recoveredCommitCount}`,
    `- **Queue occupancy:** maxConcurrentActive=${record.queueOccupancy.maxConcurrentActive}, hotCompleted=${record.queueOccupancy.hotCompleted}, historicalCompleted=${record.queueOccupancy.historicalCompleted}`,
    `- **Memory (${record.memory.rule}, includesGitChildren=${record.memory.includesGitChildren}):** aggregateRssBytes=${record.memory.aggregateRssBytes}, peakAggregateRssBytes=${record.memory.peakAggregateRssBytes}`,
    `- **Process inventory:** ${record.processInventory.map((p) => `${p.role}(pid=${p.pid},rss=${p.rssBytes})`).join(', ')}`,
  ];
  return lines.join('\n');
};
