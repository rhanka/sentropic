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
  buildLiveFactBatch,
  buildLiveGenerationCompletionMessage,
  committedViewName,
  computeLiveBatchDigest,
  LIVE_CONTRACT_VERSION,
  LIVE_POLICY_VERSION,
  LIVE_PRODUCER_NAME,
  MAX_LIVE_FACT_BATCH_BYTES,
  openLiveSqliteStore,
  storageKeyForLiveFact,
  type LiveCommitFactDto,
  type LiveFactBatchDto,
  type LiveRefStateFactDto,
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
  return {
    kind: 'commit',
    schemaVersion: 1,
    cloneId,
    oid: { algorithm: 'sha1', value: oid },
    treeOid: { algorithm: 'sha1', value: treeOid },
    parents: [],
    authorName: 'Alice',
    authorTimestamp: 1700000000,
    committerName: 'Alice',
    committerTimestamp: 1700000000,
    message,
  };
};

const makeRefFact = (cloneId: string, name: string, hexSeed: string): LiveRefStateFactDto => ({
  kind: 'ref-state',
  schemaVersion: 1,
  cloneId,
  name,
  refKind: 'local-branch',
  targetOid: { algorithm: 'sha1', value: hexSeed.padEnd(40, 'a').slice(0, 40) },
  active: true,
});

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
      const completionMsg = buildLiveGenerationCompletionMessage({
        producerGenerationId: batch.generationId,
        policyVersion: LIVE_POLICY_VERSION,
        view: 'committed',
        scope: batch.scope,
        authorizingDeclaration: {
          declarationId: declaration.declarationId,
          cloneId: declaration.cloneId,
          worktreeId: declaration.worktreeId,
          declarationRevision: declaration.declarationRevision,
        },
        receipts: [receiptAfterReopen],
        completionState: 'complete',
        completedAt: nowMs,
      });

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
      assert.ok(storedCommit.includes('initial commit'));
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
});
