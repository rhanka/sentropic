// Row 18 (L3a-L1) — Durable batch reception, idempotence/conflict refusal,
// 4 MiB ceiling, and L6b m12 terminal progress compaction on real SQLite.
// Plan/09 L3a-L1 named REDs:
//   "a complete batch is received durably once and receipt is distinct from publication"
//   "the same batch identity with different bytes is refused and no prefix is acknowledged"
//   "terminal progress is compacted under prolonged flow and restart or replay skips no work while idempotence receipts are retained"

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import {
  buildFactBatch as engramBuildFactBatch,
  buildGenerationCompletionMessage as engramBuildCompletionMessage,
  CONTENT_POLICY_VERSION as ENGRAM_CONTENT_POLICY_VERSION,
  CONTRACT_VERSION as ENGRAM_CONTRACT_VERSION,
  createGenerationCorrelation as engramCreateCorrelation,
  POLICY_VERSION as ENGRAM_POLICY_VERSION,
  PRODUCER_NAME as ENGRAM_PRODUCER_NAME,
  toCommitAndChangedFileFacts,
  toRefObservationFact,
  toTrackedRefFact,
  type BranchComparisonFactDto,
  type CodeFileDeletionFactDto,
  type LineAttributionFactDto,
  type ReasonAnchorFactDto,
  type SymbolCorrespondenceFactDto,
} from '@sentropic/engram-live';
import {
  buildGenerationCompletionMessage,
  buildLiveFactBatch,
  classifyLiveFactPrivacy,
  committedViewName,
  computeLiveBatchDigest,
  createGenerationCorrelation,
  decodeStoredLiveFact,
  LIVE_CONTRACT_VERSION,
  LIVE_POLICY_VERSION,
  LIVE_PRODUCER_NAME,
  MAX_LIVE_FACT_BATCH_BYTES,
  openLiveSqliteStore,
  storageKeyForLiveFact,
  validateLiveFactBatch,
  type BatchDeliveryReceiptDto,
  type LiveCommitFactDto,
  type LiveFactBatchDto,
  type LiveRefStateFactDto,
  type LiveScope,
} from '../src/live/index.js';
import {
  deriveCloneIdentity,
  deriveDeclarationIdentity,
  deriveWorktreeIdentity,
  EXPLICIT_LIVE_CAPABILITY,
  INITIAL_DECLARATION_REVISION,
  type WorkspaceDeclarationDto,
} from '../src/live-storage/registration.js';
import { grantFor } from './storage/authority-corpus.js';
import { expectCode } from './storage/atomic-corpus.js';

const makeDeclarationFixture = (tenant: string, suffix: string) => {
  const clone = deriveCloneIdentity({
    hostScope: `host:${tenant}`,
    commonDirRealpath: `/repos/${suffix}/.git`,
    commonDirProjectFingerprint: `fp-proj-${suffix}`,
    oidAlgorithm: 'sha1',
  });
  const worktree = deriveWorktreeIdentity({
    hostScope: `host:${tenant}`,
    clone,
    worktreePath: `/repos/${suffix}`,
    gitDir: `/repos/${suffix}/.git`,
    worktreeFingerprint: `ws:${suffix}`,
  });
  const declId = deriveDeclarationIdentity({
    hostScope: `host:${tenant}`,
    clone,
    worktree,
  });
  const declaration: WorkspaceDeclarationDto = {
    tenant,
    principal: 'principal-live',
    hostFingerprint: `ws:${suffix}`,
    identityUncertainty: [],
    declarationId: declId.declarationId,
    cloneId: declId.cloneId,
    worktreeId: declId.worktreeId,
    authorizedRoots: [`/repos/${suffix}`],
    liveCapability: EXPLICIT_LIVE_CAPABILITY,
    policyVersion: LIVE_POLICY_VERSION,
    declarationRevision: INITIAL_DECLARATION_REVISION,
  };
  return { clone, worktree, declId, declaration };
};

const makeCommitFact = (cloneId: string, hexSeed: string, message: string): LiveCommitFactDto => {
  const oid = hexSeed.padEnd(40, 'a').slice(0, 40);
  const treeOid = (`f${hexSeed}`).padEnd(40, 'b').slice(0, 40);
  return toCommitAndChangedFileFacts({
    cloneId,
    algorithm: 'sha1',
    oid,
    tree: treeOid,
    parents: [],
    author: { name: 'Alice', email: 'alice@example.com', unixSeconds: 1700000000, offsetMinutes: 0 },
    committer: { name: 'Alice', email: 'alice@example.com', unixSeconds: 1700000000, offsetMinutes: 0 },
    subject: message.slice(0, 80),
    message: new Uint8Array(Buffer.from(message, 'utf8')),
    parentDiffs: [],
    extractorVersion: 'git-stream/1',
    policyVersion: LIVE_POLICY_VERSION,
  }).commit;
};

const makeRefFact = (cloneId: string, refName: string, hexSeed: string): LiveRefStateFactDto =>
  toTrackedRefFact(cloneId, 'sha1', {
    refName,
    kind: 'local-branch',
    oid: hexSeed.padEnd(40, 'a').slice(0, 40),
    generation: 1,
    activity: null,
    deletedAt: null,
    lastObservedAt: 1700000000000,
  });

const makeCommittedCompletion = (
  producerGenerationId: string,
  batchScope: LiveScope,
  declaration: WorkspaceDeclarationDto,
  receipts: readonly BatchDeliveryReceiptDto[],
  completedAt: number,
  completionState: 'complete' | 'aborted' = 'complete',
  abortReason?: string,
) => {
  const correlation = createGenerationCorrelation({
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
      refsFingerprint: 'a'.repeat(64),
      headCommit: null,
      rootOids: [],
      configAttributesFingerprint: 'b'.repeat(64),
      completeHistoryFrontier: true,
    },
  });
  return buildGenerationCompletionMessage({
    correlation,
    receipts,
    completionState,
    coverage: [{ axis: 'dag', state: 'current', reason: 'complete', pendingCount: 0, complete: true }],
    exclusions: [],
    errors: [],
    remainingWork: 0,
    ...(abortReason !== undefined ? { abortReason } : {}),
    completedAt,
  });
};

describe('L3a-L1 live batches, receipts and m12 compaction', () => {
  it('a complete batch is received durably once and receipt is distinct from publication', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-batch-'));
    const path = join(dir, 'live-batch.db');
    const incarnation = 'live-batch-inc-1';
    const scope = { tenantId: 'tenant-b1', workspaceId: 'ws-b1' };
    const grant = grantFor({
      token: 'g-live-b1',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T03:00:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone } = makeDeclarationFixture(scope.tenantId, 'repo-b1');

    const store1 = openLiveSqliteStore({ path, incarnation, cursorSecret: 'live-b1-secret', now: clock });
    let firstReceiptId = '';
    let firstBatchDigest = '';
    const commitFact = makeCommitFact(clone.cloneId, '1001', 'initial commit');
    const refFact = makeRefFact(clone.cloneId, 'refs/heads/main', '1001');
    const batch = buildLiveFactBatch({
      scope: { tenant: scope.tenantId, clone: clone.cloneId },
      producerName: LIVE_PRODUCER_NAME,
      contractVersion: LIVE_CONTRACT_VERSION,
      policyVersion: LIVE_POLICY_VERSION,
      generationId: 'gen:0000000001',
      batchId: 'batch:0000000001',
      facts: [commitFact, refFact],
    });

    try {
      store1.declarations.register(scope, declaration);
      const { token } = await store1.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 60_000,
      });

      // Deliver batch with finalBatch: true -> receipt MUST still report published: false!
      const receipt1 = await store1.adapter.deliverBatch(scope, grant, batch, token, {
        finalBatch: true,
        observationFrontier: { domains: { refs: '1' } },
      });
      assert.equal(receipt1.kind, 'batch-receipt');
      assert.equal(receipt1.received, true);
      assert.equal(receipt1.published, false);
      assert.equal(receipt1.completeBatch, true);
      assert.equal(receipt1.batchId, batch.batchId);
      assert.equal(receipt1.batchDigest, batch.batchDigest);
      assert.equal(receipt1.finalBatch, true);
      firstReceiptId = receipt1.receiptId;
      firstBatchDigest = receipt1.batchDigest;

      // Receipt is strictly distinct from publication: published view pointer is STILL null/0
      // and current committed record is NOT yet visible!
      const view = committedViewName(clone.cloneId);
      const ptrBefore = await store1.adapter.viewPointer(scope, grant, view);
      assert.equal(ptrBefore.generation, null);
      assert.equal(ptrBefore.version, 0);
      assert.equal(
        await store1.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(commitFact)),
        null,
      );

      // Idempotent retry with identical bytes returns the EXACT same durable receiptId
      const receiptRetry = await store1.adapter.deliverBatch(scope, grant, batch, token, {
        finalBatch: true,
        observationFrontier: { domains: { refs: '1' } },
      });
      assert.equal(receiptRetry.receiptId, firstReceiptId);
      assert.equal(receiptRetry.batchDigest, firstBatchDigest);
      assert.equal(receiptRetry.published, false);
    } finally {
      store1.close();
    }

    // Reopen SQLite from disk: durable receipt persists, retry is STILL idempotent, and
    // explicit completion message is what publishes the generation!
    const store2 = openLiveSqliteStore({ path, incarnation, cursorSecret: 'live-b1-secret', now: clock });
    try {
      const persistedReceipt = store2.adapter.findBatchReceipt(scope, batch.batchId);
      assert.ok(persistedReceipt);
      assert.equal(persistedReceipt.receiptId, firstReceiptId);
      assert.equal(persistedReceipt.published, false);

      const { token: token2 } = await store2.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 60_000,
      });

      const receiptAfterReopen = await store2.adapter.deliverBatch(scope, grant, batch, token2, {
        finalBatch: true,
        observationFrontier: { domains: { refs: '1' } },
      });
      assert.equal(receiptAfterReopen.receiptId, firstReceiptId);
      assert.equal(receiptAfterReopen.published, false);

      // Now send separate neutral completion control message -> publication happens atomically!
      const completionMsg = makeCommittedCompletion(
        batch.generationId,
        batch.scope,
        declaration,
        [receiptAfterReopen],
        nowMs,
      );

      const outcome = await store2.adapter.completeGeneration(scope, grant, completionMsg, token2);
      assert.equal(outcome.status, 'published');
      assert.equal(outcome.published, true);
      assert.equal(outcome.pointerVersion, 1);
      assert.notEqual(outcome.storageGenerationId, batch.generationId);
      assert.ok(!outcome.storageGenerationId.startsWith('gen:'));

      const view = committedViewName(clone.cloneId);
      const ptrAfter = await store2.adapter.viewPointer(scope, grant, view);
      assert.equal(ptrAfter.generation, outcome.storageGenerationId);
      assert.equal(ptrAfter.version, 1);

      const storedCommit = await store2.adapter.readCurrentRecord(
        scope,
        grant,
        view,
        storageKeyForLiveFact(commitFact),
      );
      assert.ok(storedCommit !== null);
      const decodedCommit = decodeStoredLiveFact<LiveCommitFactDto>(storedCommit);
      assert.equal(Buffer.from(decodedCommit.message).toString('utf8'), 'initial commit');
    } finally {
      store2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('the same batch identity with different bytes is refused and no prefix is acknowledged', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-conflict-'));
    const path = join(dir, 'live-conflict.db');
    const scope = { tenantId: 'tenant-b2', workspaceId: 'ws-b2' };
    const grant = grantFor({
      token: 'g-live-b2',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T03:10:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone } = makeDeclarationFixture(scope.tenantId, 'repo-b2');

    const store = openLiveSqliteStore({ path, incarnation: 'live-b2-inc-1', cursorSecret: 's-b2', now: clock });
    try {
      store.declarations.register(scope, declaration);
      const { token } = await store.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 60_000,
      });

      const factA = makeCommitFact(clone.cloneId, '2001', 'commit A');
      const factB = makeCommitFact(clone.cloneId, '2002', 'commit B different');
      const batchA = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000002',
        batchId: 'batch:0000000099',
        facts: [factA],
      });
      const receiptA = await store.adapter.deliverBatch(scope, grant, batchA, token);
      assert.equal(receiptA.received, true);

      // Same batchId with different payload bytes MUST be refused with idempotency-conflict
      const conflictingBatch = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000002',
        batchId: 'batch:0000000099',
        facts: [factA, factB],
      });
      assert.notEqual(conflictingBatch.batchDigest, batchA.batchDigest);

      await expectCode(
        () => store.adapter.deliverBatch(scope, grant, conflictingBatch, token),
        'idempotency-conflict',
        'same batchId with different bytes refused',
      );

      // Verify original receipt is intact and no prefix (factB) was staged or acknowledged
      const retained = store.adapter.findBatchReceipt(scope, 'batch:0000000099');
      assert.ok(retained);
      assert.equal(retained.batchDigest, batchA.batchDigest);
      assert.equal(retained.receiptId, receiptA.receiptId);

      // Also verify oversized (> 4 MiB) batch is refused before delivery with zero prefix acknowledged
      const hugeMessage = 'x'.repeat(MAX_LIVE_FACT_BATCH_BYTES + 1024);
      const oversizedFact = makeCommitFact(clone.cloneId, '2003', hugeMessage);
      const oversizedBatch: LiveFactBatchDto = {
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000002',
        batchId: 'batch:0000000100',
        batchDigest: computeLiveBatchDigest({
          scope: { tenant: scope.tenantId, clone: clone.cloneId },
          producerName: LIVE_PRODUCER_NAME,
          contractVersion: LIVE_CONTRACT_VERSION,
          policyVersion: LIVE_POLICY_VERSION,
          generationId: 'gen:0000000002',
          batchId: 'batch:0000000100',
          facts: [factB, oversizedFact],
        }),
        facts: [factB, oversizedFact],
      };

      await expectCode(
        () => store.adapter.deliverBatch(scope, grant, oversizedBatch, token),
        'capacity-exceeded',
        'oversized >4 MiB batch refused before delivery',
      );
      assert.equal(store.adapter.findBatchReceipt(scope, 'batch:0000000100'), null);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('terminal progress is compacted under prolonged flow and restart or replay skips no work while idempotence receipts are retained', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-m12-'));
    const path = join(dir, 'live-m12.db');
    const incarnation = 'live-m12-inc-1';
    const scope = { tenantId: 'tenant-m12', workspaceId: 'ws-m12' };
    const grant = grantFor({
      token: 'g-live-m12',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    let nowMs = Date.parse('2026-12-16T03:20:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone } = makeDeclarationFixture(scope.tenantId, 'repo-m12');

    const totalTerminal = 60;
    const retainedBatches: { batch: LiveFactBatchDto; receiptId: string }[] = [];

    const store1 = openLiveSqliteStore({ path, incarnation, cursorSecret: 's-m12', now: clock });
    try {
      store1.declarations.register(scope, declaration);
      const { token } = await store1.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });

      // Prolonged flow: 60 terminal batches + progress entries interspersed with 3 active/pending items
      for (let i = 1; i <= totalTerminal; i += 1) {
        nowMs += 100;
        const fact = makeCommitFact(clone.cloneId, i.toString(16).padStart(4, '0'), `flow commit ${i}`);
        const batch = buildLiveFactBatch({
          scope: { tenant: scope.tenantId, clone: clone.cloneId },
          producerName: LIVE_PRODUCER_NAME,
          contractVersion: LIVE_CONTRACT_VERSION,
          policyVersion: LIVE_POLICY_VERSION,
          generationId: 'gen:0000000010',
          batchId: `batch:${String(i).padStart(10, '0')}`,
          facts: [fact],
        });
        const receipt = await store1.adapter.deliverBatch(scope, grant, batch, token);
        await store1.adapter.recordProgress(
          scope,
          grant,
          {
            operationKey: `op:terminal:${i}`,
            status: 'terminal',
            cursor: `cursor:${i}`,
          },
          token,
        );
        if (i === 1 || i === 30 || i === 60) {
          retainedBatches.push({ batch, receiptId: receipt.receiptId });
        }
      }

      // 3 active/pending work items that MUST NOT be compacted or skipped
      await store1.adapter.recordProgress(
        scope,
        grant,
        { operationKey: 'op:pending:alpha', status: 'pending', cursor: 'oid:alpha' },
        token,
      );
      await store1.adapter.recordProgress(
        scope,
        grant,
        { operationKey: 'op:inprogress:beta', status: 'in_progress', cursor: 'oid:beta' },
        token,
      );
      await store1.adapter.recordProgress(
        scope,
        grant,
        { operationKey: 'op:pending:gamma', status: 'pending', cursor: 'oid:gamma' },
        token,
      );

      // Compact terminal progress to bounded cap (maxRetainedTerminal: 5)
      const compaction = store1.adapter.compactProgress(scope, grant, { maxRetainedTerminal: 5 });
      assert.equal(compaction.retainedTerminal, 5);
      assert.equal(compaction.retainedActive, 3);
      assert.ok(compaction.removedTerminal >= totalTerminal - 5);
      assert.ok(compaction.retainedReceipts >= totalTerminal);
    } finally {
      store1.close();
    }

    // Restart from disk and verify:
    // 1) durable progress remains bounded (5 terminal, 3 active)
    // 2) ALL 3 pending/in_progress items survive without skipping any work
    // 3) ALL idempotence receipts (including oldest batch #1!) survive and replay idempotently
    // 4) Conflicting replay on oldest compacted batch #1 is STILL refused!
    const store2 = openLiveSqliteStore({ path, incarnation, cursorSecret: 's-m12', now: clock });
    try {
      const pending = store2.adapter.listPendingProgress(scope);
      assert.deepEqual(
        pending.map((p) => p.operationKey),
        ['op:pending:alpha', 'op:inprogress:beta', 'op:pending:gamma'],
      );

      const { token: token2 } = await store2.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });

      for (const { batch, receiptId } of retainedBatches) {
        const replayed = await store2.adapter.deliverBatch(scope, grant, batch, token2);
        assert.equal(replayed.receiptId, receiptId);
        assert.equal(replayed.batchDigest, batch.batchDigest);
      }

      // Conflicting bytes on oldest batch #1 MUST still fail idempotency-conflict after compaction & restart
      const oldest = retainedBatches[0]!.batch;
      const tampered = buildLiveFactBatch({
        scope: oldest.scope,
        producerName: oldest.producerName,
        contractVersion: oldest.contractVersion,
        policyVersion: oldest.policyVersion,
        generationId: oldest.generationId,
        batchId: oldest.batchId,
        facts: [makeCommitFact(clone.cloneId, 'ffff', 'tampered commit 1')],
      });
      await expectCode(
        () => store2.adapter.deliverBatch(scope, grant, tampered, token2),
        'idempotency-conflict',
        'compacted oldest batch receipt still blocks conflicting bytes after restart',
      );
    } finally {
      store2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('Finding 1: adapter validates and ingests real @sentropic/engram-live producer batches and completion messages', async () => {
    assert.equal(LIVE_PRODUCER_NAME, ENGRAM_PRODUCER_NAME);
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-f1-real-'));
    const path = join(dir, 'live-f1.db');
    const scope = { tenantId: 'tenant-f1', workspaceId: 'ws-f1' };
    const grant = grantFor({
      token: 'g-live-f1',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T03:30:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { clone, declaration } = makeDeclarationFixture('tenant-f1', 'repo-f1');
    const commitOid = '1'.repeat(40);
    const treeOid = '2'.repeat(40);
    const blobOid = '3'.repeat(40);
    const rawBytes = new Uint8Array([0x72, 0x65, 0x61, 0x6c, 0x00, 0xff, 0xfe]);
    const { commit, changedFiles } = toCommitAndChangedFileFacts({
      cloneId: clone.cloneId,
      algorithm: 'sha1',
      oid: commitOid,
      tree: treeOid,
      parents: [],
      author: { name: 'Alice', email: 'alice@example.com', unixSeconds: 1700000000, offsetMinutes: 0 },
      committer: { name: 'Alice', email: 'alice@example.com', unixSeconds: 1700000000, offsetMinutes: 0 },
      subject: 'real producer commit',
      message: rawBytes,
      parentDiffs: [
        {
          parentIndex: -1,
          files: [
            {
              path: new Uint8Array(Buffer.from('src/main.ts', 'utf8')),
              previousPath: null,
              status: 'A',
              statusScore: null,
              oldMode: '000000',
              newMode: '100644',
              oldOid: '0'.repeat(40),
              newOid: blobOid,
              added: 10,
              deleted: 0,
            },
          ],
        },
      ],
      extractorVersion: 'git-stream/1',
      policyVersion: ENGRAM_POLICY_VERSION,
    });
    const refObs = toRefObservationFact(
      clone.cloneId,
      'sha1',
      'local-branch',
      {
        refName: 'refs/heads/main',
        oid: commitOid,
        observedAt: 1700000000000,
        absent: false,
      },
      1,
    );
    const refState = toTrackedRefFact(clone.cloneId, 'sha1', {
      refName: 'refs/heads/main',
      kind: 'local-branch',
      oid: commitOid,
      generation: 1,
      activity: null,
      deletedAt: null,
      lastObservedAt: 1700000000000,
    });
    const built = engramBuildFactBatch({
      scope: { tenant: 'tenant-f1', clone: clone.cloneId },
      producerName: ENGRAM_PRODUCER_NAME,
      contractVersion: ENGRAM_CONTRACT_VERSION,
      policyVersion: ENGRAM_POLICY_VERSION,
      generationId: 'gen:0000000001',
      batchId: 'batch:real-0001',
      facts: [commit, ...changedFiles, refObs, refState],
    });
    const validated = validateLiveFactBatch(built.batch);
    assert.equal(validated.ok, true, `real producer batch rejected: ${validated.errors.join('; ')}`);

    const store = openLiveSqliteStore({ path, incarnation: 'live-f1-inc-1', cursorSecret: 's-f1', now: clock });
    try {
      store.declarations.register(scope, declaration);
      const { token } = await store.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });
      const receipt = await store.adapter.deliverBatch(scope, grant, built.batch, token, {
        finalBatch: true,
        observationFrontier: { domains: { refs: '1' } },
      });
      const correlation = engramCreateCorrelation({
        producerGenerationId: 'gen:0000000001',
        policyVersion: ENGRAM_POLICY_VERSION,
        view: 'committed',
        scope: built.batch.scope,
        authorizingDeclaration: {
          declarationId: declaration.declarationId,
          cloneId: declaration.cloneId,
          worktreeId: declaration.worktreeId,
          declarationRevision: declaration.declarationRevision,
        },
        sourceBoundary: {
          view: 'committed',
          oidAlgorithm: 'sha1',
          observedAt: 1700000000000,
          refsFingerprint: 'a'.repeat(64),
          headCommit: { algorithm: 'sha1', oid: commitOid },
          rootOids: [{ algorithm: 'sha1', oid: commitOid }],
          configAttributesFingerprint: 'b'.repeat(64),
          completeHistoryFrontier: true,
        },
      });
      const completion = engramBuildCompletionMessage({
        correlation,
        receipts: [receipt],
        completionState: 'complete',
        coverage: [{ axis: 'dag', state: 'current', reason: 'complete', pendingCount: 0, complete: true }],
        exclusions: [],
        errors: [],
        remainingWork: 0,
        completedAt: 1700000002000,
      });
      assert.equal(completion.producerName, 'engram-live');
      const outcome = await store.adapter.completeGeneration(scope, grant, completion, token);
      assert.equal(outcome.status, 'published');
      const view = committedViewName(clone.cloneId);
      const storedRaw = await store.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(commit));
      assert.ok(storedRaw !== null);
      const decoded = decodeStoredLiveFact<LiveCommitFactDto>(storedRaw);
      assert.deepEqual(Array.from(decoded.message), Array.from(rawBytes));
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Finding 8 RED: private CodeFileDeletionFactDto is classified private and distinct real DTOs without id get distinct storage keys', () => {
    const { clone, worktree } = makeDeclarationFixture('tenant-f8', 'repo-f8');
    const privDeletion: CodeFileDeletionFactDto = {
      kind: 'code-file-deletion',
      schemaVersion: 1,
      cloneId: clone.cloneId,
      worktreeId: worktree.worktreeId,
      snapshotId: `lsnap:${'a'.repeat(64)}`,
      beforeTree: null,
      afterTree: null,
      path: new Uint8Array(Buffer.from('src/secret.ts', 'utf8')),
      language: 'typescript',
      beforeContentHash: '1'.repeat(64),
      beforeTopologyHash: '2'.repeat(64),
      invalidatedSymbolIds: ['sym:1'],
      invalidatedSlots: ['slot:1'],
      unresolved: [],
      extractorVersion: 'l5/1',
      resolverVersion: 'l5-res/1',
      policyVersion: ENGRAM_CONTENT_POLICY_VERSION,
    };
    assert.equal(classifyLiveFactPrivacy(privDeletion as unknown as never), 'private');

    const committedDeletionA: CodeFileDeletionFactDto = {
      ...privDeletion,
      worktreeId: null,
      snapshotId: null,
      beforeTree: { algorithm: 'sha1', oid: 'a'.repeat(40) },
      afterTree: { algorithm: 'sha1', oid: 'b'.repeat(40) },
      path: new Uint8Array(Buffer.from('src/a.ts', 'utf8')),
      policyVersion: ENGRAM_POLICY_VERSION,
    };
    const committedDeletionB: CodeFileDeletionFactDto = {
      ...committedDeletionA,
      path: new Uint8Array(Buffer.from('src/b.ts', 'utf8')),
    };
    assert.notEqual(
      storageKeyForLiveFact(committedDeletionA as unknown as never),
      storageKeyForLiveFact(committedDeletionB as unknown as never),
    );

    const cmpA: BranchComparisonFactDto = {
      kind: 'branch-comparison',
      schemaVersion: 1,
      cloneId: clone.cloneId,
      comparisonKind: 'current-diff',
      state: 'complete',
      baseTip: { algorithm: 'sha1', oid: '1'.repeat(40) },
      branchTip: { algorithm: 'sha1', oid: '2'.repeat(40) },
      mergeBases: [{ algorithm: 'sha1', oid: '1'.repeat(40) }],
      baseSource: 'default-base',
      comparatorVersion: 'cmp/1',
      gitVersion: '2.45.0',
      policyVersion: ENGRAM_POLICY_VERSION,
      perParent: [],
      diffs: [],
    };
    const cmpB: BranchComparisonFactDto = {
      ...cmpA,
      branchTip: { algorithm: 'sha1', oid: '3'.repeat(40) },
    };
    assert.notEqual(
      storageKeyForLiveFact(cmpA as unknown as never),
      storageKeyForLiveFact(cmpB as unknown as never),
    );

    const attrA: LineAttributionFactDto = {
      kind: 'line-attribution',
      schemaVersion: 1,
      cloneId: clone.cloneId,
      target: { algorithm: 'sha1', oid: '1'.repeat(40) },
      path: new Uint8Array(Buffer.from('src/x.ts', 'utf8')),
      ranges: [{ startLine: 1, endLine: 5 }],
      policyVersion: ENGRAM_POLICY_VERSION,
      options: { ignoreWhitespace: false, detectCopies: false, detectRenames: true, maxDepth: 10 },
      calculationVersion: 'g1/1',
      gitVersion: '2.45.0',
      retainedRoot: null,
      state: 'complete',
      origins: [],
      parentEvidence: [],
      gaps: [],
    };
    const attrB: LineAttributionFactDto = {
      ...attrA,
      path: new Uint8Array(Buffer.from('src/y.ts', 'utf8')),
    };
    assert.notEqual(
      storageKeyForLiveFact(attrA as unknown as never),
      storageKeyForLiveFact(attrB as unknown as never),
    );

    const symA: SymbolCorrespondenceFactDto = {
      kind: 'symbol-correspondence',
      schemaVersion: 1,
      cloneId: clone.cloneId,
      before: { algorithm: 'sha1', oid: '1'.repeat(40) },
      after: { algorithm: 'sha1', oid: '2'.repeat(40) },
      policyVersion: ENGRAM_POLICY_VERSION,
      options: { maxDepth: 10, followRenames: true, includeAmbiguous: true },
      calculationVersion: 'g2/1',
      extractorVersion: 'l5/1',
      state: 'complete',
      correspondences: [],
      parentEvidence: [],
      gaps: [],
    };
    const symB: SymbolCorrespondenceFactDto = {
      ...symA,
      after: { algorithm: 'sha1', oid: '3'.repeat(40) },
    };
    assert.notEqual(
      storageKeyForLiveFact(symA as unknown as never),
      storageKeyForLiveFact(symB as unknown as never),
    );

    const reasonA: ReasonAnchorFactDto = {
      kind: 'reason-anchor',
      anchorKind: 'commit',
      commit: { algorithm: 'sha1', oid: '1'.repeat(40) },
      scope: { tenant: 'tenant-f8', clone: clone.cloneId },
      schemaVersion: 1,
      policyVersion: ENGRAM_POLICY_VERSION,
    };
    const reasonB: ReasonAnchorFactDto = {
      ...reasonA,
      commit: { algorithm: 'sha1', oid: '2'.repeat(40) },
    };
    assert.notEqual(
      storageKeyForLiveFact(reasonA as unknown as never),
      storageKeyForLiveFact(reasonB as unknown as never),
    );
  });

  it('Finding 2 RED: concurrent duplicate/distinct/conflicting batch deliveries and interruption between staging and receipt commit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-f2-atomic-'));
    const path = join(dir, 'live-f2.db');
    const incarnation = 'live-f2-inc-1';
    const scope = { tenantId: 'tenant-f2', workspaceId: 'ws-f2' };
    const grant = grantFor({
      token: 'g-live-f2',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T03:40:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone } = makeDeclarationFixture(scope.tenantId, 'repo-f2');

    const store1 = openLiveSqliteStore({ path, incarnation, cursorSecret: 's-f2', now: clock });
    try {
      store1.declarations.register(scope, declaration);
      const { token } = await store1.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });

      // 1. Concurrent identical duplicate deliveries MUST return the EXACT SAME persisted receiptId!
      const dupBatch = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000501',
        batchId: 'batch:f2-dup-1',
        facts: [makeCommitFact(clone.cloneId, 'f201', 'dup commit')],
      });
      const [dupR1, dupR2, dupR3] = await Promise.all([
        store1.adapter.deliverBatch(scope, grant, dupBatch, token),
        store1.adapter.deliverBatch(scope, grant, dupBatch, token),
        store1.adapter.deliverBatch(scope, grant, dupBatch, token),
      ]);
      const persistedDup = store1.adapter.findBatchReceipt(scope, dupBatch.batchId);
      assert.ok(persistedDup);
      assert.equal(dupR1.receiptId, persistedDup.receiptId, 'dup 1 must return persisted receiptId');
      assert.equal(dupR2.receiptId, persistedDup.receiptId, 'dup 2 must return persisted receiptId');
      assert.equal(dupR3.receiptId, persistedDup.receiptId, 'dup 3 must return persisted receiptId');

      // 2. Concurrent distinct batches on the same generation MUST NOT overwrite each other's session metadata!
      const bA = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000501',
        batchId: 'batch:f2-distinct-a',
        facts: [makeCommitFact(clone.cloneId, 'f202', 'concurrent commit A')],
      });
      const bB = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000501',
        batchId: 'batch:f2-distinct-b',
        facts: [makeCommitFact(clone.cloneId, 'f203', 'concurrent commit B')],
      });
      const [rA, rB] = await Promise.all([
        store1.adapter.deliverBatch(scope, grant, bA, token),
        store1.adapter.deliverBatch(scope, grant, bB, token),
      ]);

      // 3. Concurrent conflicting deliveries (same batchId, different bytes): exactly one wins, other gets idempotency-conflict
      const cWin = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000501',
        batchId: 'batch:f2-conflict-1',
        facts: [makeCommitFact(clone.cloneId, 'f204', 'conflict variant A')],
      });
      const cLose = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000501',
        batchId: 'batch:f2-conflict-1',
        facts: [makeCommitFact(clone.cloneId, 'f205', 'conflict variant B')],
      });
      const settled = await Promise.allSettled([
        store1.adapter.deliverBatch(scope, grant, cWin, token),
        store1.adapter.deliverBatch(scope, grant, cLose, token),
      ]);
      const fulfilled = settled.filter((s) => s.status === 'fulfilled');
      const rejected = settled.filter((s) => s.status === 'rejected');
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.equal((rejected[0] as PromiseRejectedResult).reason?.code, 'idempotency-conflict');
      const winReceipt = (fulfilled[0] as PromiseFulfilledResult<BatchDeliveryReceiptDto>).value;

      // 4. Interruption between staging and receipt/session commit MUST be recoverable and refuse conflicting retry!
      const interruptedBatch = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000501',
        batchId: 'batch:f2-interrupted',
        facts: [makeCommitFact(clone.cloneId, 'f206', 'interrupted commit')],
      });
      await assert.rejects(
        () =>
          store1.adapter.deliverBatch(scope, grant, interruptedBatch, token, {
            injectFailureAfterStage: true,
          } as unknown as Record<string, unknown>),
        /injected/i,
      );
      // Receipt must NOT have been committed on interruption
      assert.equal(store1.adapter.findBatchReceipt(scope, interruptedBatch.batchId), null);

      // Conflicting bytes for the interrupted batchId MUST be refused!
      const interruptedConflict = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000501',
        batchId: 'batch:f2-interrupted',
        facts: [makeCommitFact(clone.cloneId, 'f207', 'different bytes after crash')],
      });
      await expectCode(
        () => store1.adapter.deliverBatch(scope, grant, interruptedConflict, token),
        'idempotency-conflict',
        'conflicting retry of interrupted batch must fail with idempotency-conflict',
      );

      // Retrying the exact same batch recovers cleanly and publishes ALL batches (including concurrent A & B)!
      const rInt = await store1.adapter.deliverBatch(scope, grant, interruptedBatch, token);
      const completion = makeCommittedCompletion(
        'gen:0000000501',
        dupBatch.scope,
        declaration,
        [persistedDup, rA, rB, winReceipt, rInt],
        nowMs,
      );
      const pub = await store1.adapter.completeGeneration(scope, grant, completion, token);
      assert.equal(pub.status, 'published');
      const view = committedViewName(clone.cloneId);
      assert.ok(await store1.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(bA.facts[0]!)));
      assert.ok(await store1.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(bB.facts[0]!)));
      assert.ok(await store1.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(interruptedBatch.facts[0]!)));
    } finally {
      store1.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('Finding 3 RED: completion enforces exact durable generation manifest, receiptIds, byteLengths, messageDigest, view/declaration binding, and replay identity', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-f3-complete-'));
    const path = join(dir, 'live-f3.db');
    const scope = { tenantId: 'tenant-f3', workspaceId: 'ws-f3' };
    const grant = grantFor({
      token: 'g-live-f3',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T03:50:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone } = makeDeclarationFixture(scope.tenantId, 'repo-f3');

    const store = openLiveSqliteStore({ path, incarnation: 'live-f3-inc-1', cursorSecret: 's-f3', now: clock });
    try {
      store.declarations.register(scope, declaration);
      const { token } = await store.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });

      const b1 = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000601',
        batchId: 'batch:f3-1',
        facts: [makeCommitFact(clone.cloneId, 'f301', 'batch 1')],
      });
      const b2 = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000601',
        batchId: 'batch:f3-2',
        facts: [makeCommitFact(clone.cloneId, 'f302', 'batch 2')],
      });
      const bOther = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000602',
        batchId: 'batch:f3-other-gen',
        facts: [makeCommitFact(clone.cloneId, 'f303', 'other generation batch')],
      });

      const r1 = await store.adapter.deliverBatch(scope, grant, b1, token);
      const r2 = await store.adapter.deliverBatch(scope, grant, b2, token);
      const rOther = await store.adapter.deliverBatch(scope, grant, bOther, token);

      // 1. Omitted batch (only r1, missing r2) MUST be rejected!
      const omittedMsg = makeCommittedCompletion('gen:0000000601', b1.scope, declaration, [r1], nowMs);
      await expectCode(
        () => store.adapter.completeGeneration(scope, grant, omittedMsg, token),
        'invalid-command',
        'omitted batch in completion manifest must be rejected',
      );

      // 2. Unrelated batch (from gen:0000000602, stamped as gen:0000000601) MUST be rejected!
      const forgedOtherReceipt: BatchDeliveryReceiptDto = { ...rOther, producerGenerationId: 'gen:0000000601' };
      const unrelatedMsg = makeCommittedCompletion(
        'gen:0000000601',
        b1.scope,
        declaration,
        [r1, r2, forgedOtherReceipt],
        nowMs,
      );
      await expectCode(
        () => store.adapter.completeGeneration(scope, grant, unrelatedMsg, token),
        'invalid-command',
        'unrelated batch from another generation must be rejected',
      );

      // 3. Mismatched receiptId MUST be rejected!
      const wrongReceiptIdMsg = makeCommittedCompletion(
        'gen:0000000601',
        b1.scope,
        declaration,
        [{ ...r1, receiptId: 'rcpt-forged-id' }, r2],
        nowMs,
      );
      await expectCode(
        () => store.adapter.completeGeneration(scope, grant, wrongReceiptIdMsg, token),
        'invalid-command',
        'mismatched receiptId must be rejected',
      );

      // 4. Mismatched byteLength MUST be rejected!
      const wrongByteLenMsg = makeCommittedCompletion(
        'gen:0000000601',
        b1.scope,
        declaration,
        [{ ...r1, byteLength: r1.byteLength + 1 }, r2],
        nowMs,
      );
      await expectCode(
        () => store.adapter.completeGeneration(scope, grant, wrongByteLenMsg, token),
        'invalid-command',
        'mismatched byteLength must be rejected',
      );

      // 5. Tampered messageDigest MUST be rejected!
      const validMsg = makeCommittedCompletion('gen:0000000601', b1.scope, declaration, [r1, r2], nowMs);
      const tamperedDigestMsg = { ...validMsg, messageDigest: '0'.repeat(64) };
      await expectCode(
        () => store.adapter.completeGeneration(scope, grant, tamperedDigestMsg, token),
        'invalid-command',
        'tampered messageDigest must be rejected',
      );

      // 6. Valid completion publishes cleanly; identical replay returns same outcome; DIFFERENT completion message replay fails idempotency-conflict!
      const pub1 = await store.adapter.completeGeneration(scope, grant, validMsg, token);
      assert.equal(pub1.status, 'published');
      const replaySame = await store.adapter.completeGeneration(scope, grant, validMsg, token);
      assert.equal(replaySame.status, 'published');
      if (replaySame.status === 'published' && pub1.status === 'published') {
        assert.equal(replaySame.storageGenerationId, pub1.storageGenerationId);
      }

      const differentMsg = makeCommittedCompletion('gen:0000000601', b1.scope, declaration, [r1, r2], nowMs + 999);
      assert.notEqual(differentMsg.messageDigest, validMsg.messageDigest);
      await expectCode(
        () => store.adapter.completeGeneration(scope, grant, differentMsg, token),
        'idempotency-conflict',
        'replay with different completion messageDigest must be refused',
      );
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
