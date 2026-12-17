// Row 23 (Q0) — Indicative storage qualification harness on real SQLite
// (SPEC_L3A §16.3–16.4, §17.3 Q0; SPEC_LIVE §13; plan/09 Row 23).
//
// Plan/09 Q0 named cases (both run on the routine L0 tier in class C builds
// with ZERO skip; the conductor switches to CM_Q0_TIER=qualification for the
// 100,001 + 1,501-commit class D run):
//   1. "the 100001-commit history and the 1501-commit PR complete on real SQLite through the installed prerelease producer without truncation"
//   2. "stage seal publication read and recovery measures are recorded with a process inventory and no threshold verdict"

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import {
  streamGitHistory,
  toCommitAndChangedFileFacts,
  type GitStreamStats,
  type StreamedCommit,
} from '@sentropic/engram-live';
import {
  buildGenerationCompletionMessage,
  buildLiveFactBatch,
  committedViewName,
  createGenerationCorrelation,
  LIVE_CONTRACT_VERSION,
  LIVE_POLICY_VERSION,
  LIVE_PRODUCER_NAME,
  MAX_READER_PAGE_BYTES,
  MAX_READER_PAGE_FACTS,
  openLiveSqliteStore,
  storageKeyForLiveFact,
  type BatchDeliveryReceiptDto,
  type LiveFactDto,
  type LiveReaderCursor,
  type LiveScope,
} from '../../src/live/index.js';
import {
  deriveCloneIdentity,
  deriveDeclarationIdentity,
  deriveWorktreeIdentity,
  EXPLICIT_LIVE_CAPABILITY,
  INITIAL_DECLARATION_REVISION,
  type WorkspaceDeclarationDto,
} from '../../src/live-storage/registration.js';
import {
  formatQ0RecordMarkdown,
  measureDurationMs,
  q0CaseTimeoutMs,
  Q0_CORPUS_TIERS,
  resolveQ0TierFromEnv,
  runQ0Measurement,
  summarizeLatencies,
  type Q0MeasurementRecord,
  type Q0Tier,
} from '../../src/storage/qualification.js';
import { grantFor } from './authority-corpus.js';
import { prepareQ0Corpus } from './qualification-fixture.js';

const FACTS_PER_BATCH = 200;

const makeQ0Declaration = (tenant: string, suffix: string, repoPath: string) => {
  const clone = deriveCloneIdentity({
    hostScope: `host:${tenant}`,
    commonDirRealpath: `${repoPath}/.git`,
    commonDirProjectFingerprint: `fp-q0-${suffix}`,
    oidAlgorithm: 'sha1',
  });
  const worktree = deriveWorktreeIdentity({
    hostScope: `host:${tenant}`,
    clone,
    worktreePath: repoPath,
    gitDir: `${repoPath}/.git`,
    worktreeFingerprint: `ws-q0-${suffix}`,
  });
  const declId = deriveDeclarationIdentity({ hostScope: `host:${tenant}`, clone, worktree });
  const declaration: WorkspaceDeclarationDto = {
    tenant,
    principal: 'principal-q0',
    hostFingerprint: `ws-q0-${suffix}`,
    identityUncertainty: [],
    declarationId: declId.declarationId,
    cloneId: declId.cloneId,
    worktreeId: declId.worktreeId,
    authorizedRoots: [repoPath],
    liveCapability: EXPLICIT_LIVE_CAPABILITY,
    policyVersion: LIVE_POLICY_VERSION,
    declarationRevision: INITIAL_DECLARATION_REVISION,
  };
  return { clone, worktree, declaration };
};

const makeCommittedCompletion = (
  producerGenerationId: string,
  batchScope: LiveScope,
  declaration: WorkspaceDeclarationDto,
  receipts: readonly BatchDeliveryReceiptDto[],
  headCommit: string,
  rootOids: readonly string[],
  completedAt: number,
) =>
  buildGenerationCompletionMessage({
    correlation: createGenerationCorrelation({
      producerGenerationId,
      policyVersion: LIVE_POLICY_VERSION,
      view: 'committed',
      scope: batchScope,
      authorizingDeclaration: {
        declarationId: declaration.declarationId,
        cloneId: declaration.cloneId,
        worktreeId: declaration.worktreeId,
        declarationRevision: declaration.declarationRevision,
      },
      sourceBoundary: {
        view: 'committed',
        oidAlgorithm: 'sha1',
        observedAt: completedAt,
        refsFingerprint: createHash('sha256').update(rootOids.join(',')).digest('hex'),
        headCommit: { algorithm: 'sha1', oid: headCommit },
        rootOids: rootOids.map((oid) => ({ algorithm: 'sha1' as const, oid })),
        configAttributesFingerprint: 'b'.repeat(64),
        completeHistoryFrontier: true,
      },
    }),
    receipts,
    completionState: 'complete',
    coverage: [{ axis: 'dag', state: 'current', reason: 'complete', pendingCount: 0, complete: true }],
    exclusions: [],
    errors: [],
    remainingWork: 0,
    completedAt,
  });

const executeSqliteQ0Run = async (tier: Q0Tier): Promise<Q0MeasurementRecord> => {
  const corpus = await prepareQ0Corpus(tier);
  const storeDir = mkdtempSync(join(tmpdir(), `cm-q0-sqlite-${tier}-`));
  const dbPath = join(storeDir, 'q0-live.db');
  const scope = { tenantId: 'tenant-q0', workspaceId: `ws-q0-${tier}` };
  const grant = grantFor({
    token: `g-q0-${tier}`,
    moduleId: 'engram-live',
    scope,
    operations: ['read', 'write', 'publish', 'maintain'],
  });
  const nowMs = Date.parse('2026-12-16T11:00:00.000Z');
  const clock = () => new Date(nowMs).toISOString();
  const { clone, declaration } = makeQ0Declaration(scope.tenantId, tier, corpus.repoDir);
  const view = committedViewName(clone.cloneId);
  const batchScope: LiveScope = { tenant: scope.tenantId, clone: clone.cloneId };

  let store = openLiveSqliteStore({
    path: dbPath,
    incarnation: `q0-sqlite-${tier}-inc`,
    cursorSecret: 's-q0-sqlite',
    now: clock,
  });

  try {
    store.declarations.register(scope, declaration);
    const { token: commitTok } = await store.issueFencingToken({
      scope,
      declaration,
      view: 'committed',
      ownerId: grant.principalId,
      ttlMs: 3_600_000,
    });

    const knownComplete = new Set<string>();
    const ingestedMainOids: string[] = [];
    const ingestedPrOids: string[] = [];
    let ingestedChangedFiles = 0;
    let batchesDelivered = 0;
    let gitLaunches = 0;
    let batchSeq = 1;
    let lastMainCommitKey = '';
    let lastPrCommitKey = '';

    const deliverCommitPass = async (
      roots: readonly string[],
      generationId: string,
      headOid: string,
      targetOids: string[],
      stageSamplesMs: number[],
      sealPublishSamplesMs: number[],
      sampleMemory: () => number,
    ): Promise<void> => {
      const receipts: BatchDeliveryReceiptDto[] = [];
      let pendingFacts: LiveFactDto[] = [];

      const flushBatch = async (): Promise<void> => {
        if (pendingFacts.length === 0) return;
        const batchId = `batch:q0-${String(batchSeq++).padStart(8, '0')}`;
        const batch = buildLiveFactBatch({
          scope: batchScope,
          producerName: LIVE_PRODUCER_NAME,
          contractVersion: LIVE_CONTRACT_VERSION,
          policyVersion: LIVE_POLICY_VERSION,
          generationId,
          batchId,
          facts: pendingFacts,
        });
        pendingFacts = [];
        const { value: receipt, durationMs } = await measureDurationMs(() =>
          store.adapter.deliverBatch(scope, grant, batch, commitTok, {
            observationFrontier: { domains: { refs: String(batchSeq) } },
          }),
        );
        stageSamplesMs.push(durationMs);
        receipts.push(receipt);
        batchesDelivered += 1;
        sampleMemory();
      };

      const stream = streamGitHistory({
        port: corpus.port,
        cwd: corpus.repoDir,
        roots,
        knownComplete,
      });
      let next = await stream.next();
      while (!next.done) {
        const streamed: StreamedCommit = next.value;
        targetOids.push(streamed.oid);
        knownComplete.add(streamed.oid);
        const converted = toCommitAndChangedFileFacts({
          cloneId: clone.cloneId,
          algorithm: 'sha1',
          oid: streamed.oid,
          tree: streamed.tree,
          parents: streamed.parents,
          author: streamed.author,
          committer: streamed.committer,
          subject: streamed.subject,
          message: streamed.message,
          parentDiffs: streamed.parentDiffs,
          extractorVersion: 'engram-live/git-stream/1',
          policyVersion: LIVE_POLICY_VERSION,
        });
        const commitKey = storageKeyForLiveFact(converted.commit);
        if (targetOids === ingestedMainOids) lastMainCommitKey = commitKey;
        else lastPrCommitKey = commitKey;
        pendingFacts.push(converted.commit, ...converted.changedFiles);
        ingestedChangedFiles += converted.changedFiles.length;
        if (pendingFacts.length >= FACTS_PER_BATCH) {
          await flushBatch();
        }
        next = await stream.next();
      }
      const stats: GitStreamStats = next.value;
      gitLaunches += stats.gitLaunches;
      await flushBatch();

      const completion = makeCommittedCompletion(
        generationId,
        batchScope,
        declaration,
        receipts,
        headOid,
        roots === undefined ? [] : [headOid],
        nowMs,
      );
      const { value: outcome, durationMs: pubMs } = await measureDurationMs(() =>
        store.adapter.completeGeneration(scope, grant, completion, commitTok),
      );
      assert.equal(outcome.status, 'published', `Q0 generation ${generationId} must publish`);
      sealPublishSamplesMs.push(pubMs);
      sampleMemory();
    };

    const record = await runQ0Measurement({
      tier,
      backend: 'sqlite',
      fixtureSource: corpus.fixtureSource,
      producerPackage: '@sentropic/engram-live@0.2.0-pre.1',
      engineVersion: store.kernel.engine.receipt.engineVersion,
      now: clock,
      getProcessRefs: () => [
        { pid: process.pid, role: 'collector-runner', command: 'node vitest qualification-q0' },
        { pid: store.kernel.engine.receipt.ownerPid, role: 'sqlite-owner', command: 'node sqlite-owner' },
      ],
      getQueueOccupancy: () => {
        const m = store.kernel.scheduler!.metrics();
        return {
          maxConcurrentActive: m.maxConcurrentActive,
          hotCompleted: m.hotCompleted,
          historicalCompleted: m.historicalCompleted,
        };
      },
      runIngestion: async (sampleMemory) => {
        const stageSamplesMs: number[] = [];
        const sealPublishSamplesMs: number[] = [];
        let peakRss = sampleMemory();

        // Pass 1: Full main history without count/age/first-parent truncation
        await deliverCommitPass(
          [corpus.mainRef],
          'gen:0000000001',
          corpus.mainHeadOid,
          ingestedMainOids,
          stageSamplesMs,
          sealPublishSamplesMs,
          () => {
            const cur = sampleMemory();
            if (cur > peakRss) peakRss = cur;
            return cur;
          },
        );

        // Pass 2: Full PR #1501 history (incremental against knownComplete main commits)
        await deliverCommitPass(
          [corpus.prRef],
          'gen:0000000002',
          corpus.prHeadOid,
          ingestedPrOids,
          stageSamplesMs,
          sealPublishSamplesMs,
          () => {
            const cur = sampleMemory();
            if (cur > peakRss) peakRss = cur;
            return cur;
          },
        );

        const truncated =
          ingestedMainOids.length !== corpus.spec.mainCommits ||
          ingestedPrOids.length !== corpus.spec.prCommits;

        return {
          corpus: {
            expectedMainCommits: corpus.spec.mainCommits,
            expectedPrCommits: corpus.spec.prCommits,
            ingestedMainCommits: ingestedMainOids.length,
            ingestedPrCommits: ingestedPrOids.length,
            ingestedTotalCommits: ingestedMainOids.length + ingestedPrOids.length,
            ingestedChangedFiles,
            batchesDelivered,
            gitLaunches,
            truncated,
          },
          stageSamplesMs,
          sealPublishSamplesMs,
          peakAggregateRssBytes: peakRss,
        };
      },
      runBoundedReads: async (sampleMemory) => {
        const readSamplesMs: number[] = [];
        let cursor: LiveReaderCursor | undefined;
        let seenCommits = 0;
        let pinnedGen: string | null = null;

        for (;;) {
          const { value: page, durationMs } = await measureDurationMs(() =>
            store.readers.readPage(scope, grant, {
              views: [view],
              cursor,
              limitFacts: MAX_READER_PAGE_FACTS,
              limitBytes: MAX_READER_PAGE_BYTES,
            }),
          );
          assert.equal(page.outcome, 'page');
          assert.ok(page.facts.length <= MAX_READER_PAGE_FACTS, 'page obeys 200-fact bound');
          assert.ok(page.encodedBytes <= MAX_READER_PAGE_BYTES, 'page obeys 1 MiB bound');
          const gen = page.generations[view] ?? null;
          assert.ok(gen !== null, 'pinned view generation must be non-null');
          if (pinnedGen === null) pinnedGen = gen;
          else assert.equal(gen, pinnedGen, 'cursor pins one published generation');
          for (const entry of page.facts) {
            if (entry.key.startsWith('commit:')) seenCommits += 1;
          }
          readSamplesMs.push(durationMs);
          sampleMemory();
          if (!page.cursor) break;
          cursor = page.cursor;
        }
        assert.equal(
          seenCommits,
          corpus.expectedTotalUniqueCommits,
          'bounded pinned pagination must expose every ingested commit without truncation',
        );
        return readSamplesMs;
      },
      runRecovery: async (sampleMemory) => {
        // Persist durable pending progress work before simulated restart
        await store.adapter.recordProgress(
          scope,
          grant,
          {
            operationKey: 'q0:pending-backfill',
            status: 'in_progress',
            cursor: 'q0-resume-1',
          },
          commitTok,
        );
        const beforeCloseGen = (await store.adapter.viewPointer(scope, grant, view)).generation;
        assert.ok(beforeCloseGen !== null);

        store.close();
        const { value: rec, durationMs } = await measureDurationMs(async () => {
          store = openLiveSqliteStore({
            path: dbPath,
            incarnation: `q0-sqlite-${tier}-inc`,
            cursorSecret: 's-q0-sqlite',
            now: clock,
          });
          const afterPtr = await store.adapter.viewPointer(scope, grant, view);
          const sampleMain = await store.adapter.readCurrentRecord(scope, grant, view, lastMainCommitKey);
          const samplePr = await store.adapter.readCurrentRecord(scope, grant, view, lastPrCommitKey);
          const pendingRows = store.kernel.purge!.listPendingProgress(scope);
          const pendingWorkRescheduled = pendingRows.some(
            (r) => r.operationKey === 'q0:pending-backfill' && r.status === 'in_progress',
          );
          return {
            previousGenerationReadable:
              afterPtr.generation === beforeCloseGen && sampleMain !== null && samplePr !== null,
            pendingWorkRescheduled,
            recoveredCommitCount: ingestedMainOids.length + ingestedPrOids.length,
          };
        });
        sampleMemory();
        return {
          durationMs,
          ...rec,
        };
      },
    });

    return record;
  } finally {
    store.close();
    rmSync(storeDir, { recursive: true, force: true });
    corpus.cleanup();
  }
};

describe('Row 23 (Q0) — Indicative SQLite storage qualification harness', () => {
  // Plan/09 Row 23 Q0 named case 1
  it('the 100001-commit history and the 1501-commit PR complete on real SQLite through the installed prerelease producer without truncation', async () => {
    const tier = resolveQ0TierFromEnv();
    const record = await executeSqliteQ0Run(tier);

    // Qualification tier contract stays pinned at 100,001 main + 1,501 PR (no cap / no relaxation)
    assert.deepEqual(Q0_CORPUS_TIERS.qualification, {
      tier: 'qualification',
      mainCommits: 100_001,
      prCommits: 1_501,
      mergeEvery: 2_000,
    });
    assert.deepEqual(Q0_CORPUS_TIERS.routine, {
      tier: 'routine',
      mainCommits: 257,
      prCommits: 17,
      mergeEvery: 32,
    });

    // Zero truncation across the entire active tier through the installed @sentropic/engram-live prerelease producer
    assert.equal(record.backend, 'sqlite');
    assert.equal(record.producerPackage, '@sentropic/engram-live@0.2.0-pre.1');
    assert.equal(record.corpus.truncated, false);
    assert.equal(record.corpus.ingestedMainCommits, Q0_CORPUS_TIERS[tier].mainCommits);
    assert.equal(record.corpus.ingestedPrCommits, Q0_CORPUS_TIERS[tier].prCommits);
    assert.equal(
      record.corpus.ingestedTotalCommits,
      Q0_CORPUS_TIERS[tier].mainCommits + Q0_CORPUS_TIERS[tier].prCommits,
    );
    assert.ok(record.corpus.ingestedChangedFiles >= record.corpus.ingestedTotalCommits);
    assert.ok(record.corpus.batchesDelivered >= 2);
    assert.ok(record.corpus.gitLaunches >= 4);
    // GL4-FIX1 F4: routine budget unchanged; the opt-in qualification tier carries an explicit long budget.
    assert.equal(resolveQ0TierFromEnv({}), 'routine', 'qualification tier is explicit opt-in only');
    assert.equal(q0CaseTimeoutMs('routine'), 60_000);
    assert.ok(q0CaseTimeoutMs('qualification') >= 3_600_000, 'qualification tier must be able to finish its 101,502-commit corpus');
  }, q0CaseTimeoutMs(resolveQ0TierFromEnv()));

  // Plan/09 Row 23 Q0 named case 2
  it('stage seal publication read and recovery measures are recorded with a process inventory and no threshold verdict', async () => {
    const tier = resolveQ0TierFromEnv();
    const record = await executeSqliteQ0Run(tier);

    // Indicative status with explicit NO threshold verdict (SPEC_L3A §16.3)
    assert.equal(record.schemaVersion, 'q0-indicative/1');
    assert.equal(record.status, 'indicative-no-verdict');
    assert.equal(record.verdict, 'none');

    // Stage, seal/publication, read and recovery measures are all populated
    assert.ok(record.stage.count >= 2);
    assert.ok(record.stage.totalMs >= 0);
    assert.equal(record.sealAndPublish.count, 2);
    assert.ok(record.sealAndPublish.p95Ms >= 0);
    assert.ok(record.reads.count >= 1);
    assert.ok(record.reads.p95Ms >= 0);
    assert.equal(record.recovery.previousGenerationReadable, true);
    assert.equal(record.recovery.pendingWorkRescheduled, true);
    assert.ok(record.recovery.durationMs >= 0);

    // Queue occupancy & literal RSS memory accounting (SPEC_L3A §16.4 baseline)
    assert.equal(record.queueOccupancy.maxConcurrentActive, 1, 'single coordinated SQLite writer');
    assert.equal(record.memory.rule, 'literal-rss-baseline');
    assert.equal(record.memory.includesGitChildren, true);
    assert.ok(record.memory.runnerRssBytes > 0);
    assert.ok(record.memory.aggregateRssBytes >= record.memory.runnerRssBytes);
    assert.ok(record.memory.peakAggregateRssBytes >= record.memory.aggregateRssBytes);

    // Process inventory lists collector runner and isolated SQLite owner process
    assert.ok(record.processInventory.some((p) => p.role === 'collector-runner' && p.pid === process.pid));
    assert.ok(record.processInventory.some((p) => p.role === 'sqlite-owner' && p.pid > 0));

    // Markdown formatter emits complete indicative record without verdict
    const markdown = formatQ0RecordMarkdown(record);
    assert.ok(markdown.includes('indicative-no-verdict'));
    assert.ok(markdown.includes('verdict: `none`'));
    assert.ok(markdown.includes('literal-rss-baseline'));
    assert.ok(markdown.includes('sqlite-owner'));

    // Pure percentile summary helper check
    const summary = summarizeLatencies([10, 20, 30, 40, 50]);
    assert.equal(summary.minMs, 10);
    assert.equal(summary.p50Ms, 30);
    assert.equal(summary.p95Ms, 50);
    assert.equal(summary.maxMs, 50);
  }, q0CaseTimeoutMs(resolveQ0TierFromEnv()));
});
