// Row 18 (L3a-L1) — Authority, m8 fencing across all 7 write classes,
// clone vs worktree scope isolation, S-L6a exact identity triangle hardening,
// and atomic unregister (withdraw + cancel delayed work + private barrier & purge).
// Plan/09 L3a-L1 named REDs:
//   "a fencing token revoked before any real write causes no mutation and no publication"
//   "a clone-scoped committed token fences committed writes and a worktree-scoped token cannot write the private view of another worktree"
//   "a declaration without the exact identity triangle is refused with no fingerprint fallback and a stale revision cannot publish"
//   "unregister withdraws the declaration cancels delayed work and requests the private purge as one atomic operation and an injected failure between its steps leaves the declaration either fully registered or fully withdrawn"

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import { toCommitAndChangedFileFacts } from '@sentropic/engram-live';
import {
  buildGenerationCompletionMessage,
  buildLiveFactBatch,
  committedViewName,
  createGenerationCorrelation,
  LIVE_CONTENT_POLICY_VERSION,
  LIVE_CONTRACT_VERSION,
  LIVE_POLICY_VERSION,
  LIVE_PRODUCER_NAME,
  openLiveSqliteStore,
  privateViewName,
  REQUIRED_STORAGE_FENCING_WRITE_CLASSES,
  storageKeyForLiveFact,
  type BatchDeliveryReceiptDto,
  type LiveCommitFactDto,
  type LiveLocalSnapshotFactDto,
  type LiveScope,
} from '../src/live/index.js';
import {
  deriveCloneIdentity,
  deriveDeclarationIdentity,
  deriveWorktreeIdentity,
  EXPLICIT_LIVE_CAPABILITY,
  INITIAL_DECLARATION_REVISION,
  type DeclarationRevocationDto,
  type WorkspaceDeclarationDto,
} from '../src/live-storage/registration.js';
import { createInMemoryPrivateKeyProvider } from '../src/storage/sqlite/index.js';
import { grantFor } from './storage/authority-corpus.js';
import { expectCode } from './storage/atomic-corpus.js';

const makeDeclarationFixture = (tenant: string, suffix: string, worktreeSuffix = 'main') => {
  const clone = deriveCloneIdentity({
    hostScope: `host:${tenant}`,
    commonDirRealpath: `/repos/${suffix}/.git`,
    commonDirProjectFingerprint: `fp-proj-${suffix}`,
    oidAlgorithm: 'sha1',
  });
  const worktree = deriveWorktreeIdentity({
    hostScope: `host:${tenant}`,
    clone,
    worktreePath: `/repos/${suffix}/${worktreeSuffix}`,
    gitDir: `/repos/${suffix}/.git/worktrees/${worktreeSuffix}`,
    worktreeFingerprint: `ws:${suffix}:${worktreeSuffix}`,
  });
  const declId = deriveDeclarationIdentity({ hostScope: `host:${tenant}`, clone, worktree });
  const declaration: WorkspaceDeclarationDto = {
    tenant,
    principal: 'principal-auth',
    hostFingerprint: `ws:${suffix}:${worktreeSuffix}`,
    identityUncertainty: [],
    declarationId: declId.declarationId,
    cloneId: declId.cloneId,
    worktreeId: declId.worktreeId,
    authorizedRoots: [`/repos/${suffix}/${worktreeSuffix}`],
    liveCapability: EXPLICIT_LIVE_CAPABILITY,
    policyVersion: LIVE_POLICY_VERSION,
    declarationRevision: INITIAL_DECLARATION_REVISION,
  };
  return { clone, worktree, declId, declaration };
};

const makeCommitFact = (cloneId: string, hexSeed: string, message: string): LiveCommitFactDto =>
  toCommitAndChangedFileFacts({
    cloneId,
    algorithm: 'sha1',
    oid: hexSeed.padEnd(40, 'a').slice(0, 40),
    tree: (`f${hexSeed}`).padEnd(40, 'b').slice(0, 40),
    parents: [],
    author: { name: 'Carol', email: 'carol@example.com', unixSeconds: 1700000200, offsetMinutes: 0 },
    committer: { name: 'Carol', email: 'carol@example.com', unixSeconds: 1700000200, offsetMinutes: 0 },
    subject: message.slice(0, 80),
    message: new Uint8Array(Buffer.from(message, 'utf8')),
    parentDiffs: [],
    extractorVersion: 'git-stream/1',
    policyVersion: LIVE_POLICY_VERSION,
  }).commit;

const makeLocalSnapshotFact = (
  tenant: string,
  cloneId: string,
  worktreeId: string,
  hexSeed: string,
): LiveLocalSnapshotFactDto => ({
  scope: { tenant, clone: cloneId, worktree: worktreeId },
  worktreeId,
  snapshotId: `lsnap:${hexSeed.padEnd(64, '0').slice(0, 64)}`,
  kind: 'working-tree',
  diffKind: 'unstaged',
  capturedAt: 1700000250,
  diffDigest: 'a'.repeat(64),
  sealed: {
    state: 'metadata-only',
    reason: 'metadata:no-key',
  },
  policyVersion: LIVE_CONTENT_POLICY_VERSION,
});

const makeCommittedCompletion = (
  producerGenerationId: string,
  batchScope: LiveScope,
  declaration: WorkspaceDeclarationDto,
  receipts: readonly BatchDeliveryReceiptDto[],
  completedAt: number,
  declarationRevisionOverride?: number,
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
        declarationRevision: declarationRevisionOverride ?? declaration.declarationRevision,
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
    }),
    receipts,
    completionState: 'complete',
    coverage: [{ axis: 'dag', state: 'current', reason: 'complete', pendingCount: 0, complete: true }],
    exclusions: [],
    errors: [],
    remainingWork: 0,
    completedAt,
  });

describe('L3a-L1 live authority, m8 fencing, identity triangle and atomic unregister', () => {
  it('a fencing token revoked before any real write causes no mutation and no publication', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-m8-'));
    const path = join(dir, 'live-m8.db');
    const scope = { tenantId: 'tenant-m8', workspaceId: 'ws-m8' };
    const grant = grantFor({
      token: 'g-live-m8',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T05:00:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone } = makeDeclarationFixture(scope.tenantId, 'repo-m8');

    assert.deepEqual(REQUIRED_STORAGE_FENCING_WRITE_CLASSES, [
      'fact',
      'cursor',
      'progress',
      'park',
      'relation-repair',
      'marker-delete',
      'generation-publish',
    ]);

    const store = openLiveSqliteStore({ path, incarnation: 'live-m8-inc-1', cursorSecret: 's-m8', now: clock });
    try {
      store.declarations.register(scope, declaration);
      const view = committedViewName(clone.cloneId);

      // Stage one valid batch with a live token so we can also test revocation right before generation-publish
      const { token: validToken } = await store.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });
      const seedBatch = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000100',
        batchId: 'batch:0000000100',
        facts: [makeCommitFact(clone.cloneId, 'aa01', 'staged before revoke')],
      });
      const seedReceipt = await store.adapter.deliverBatch(scope, grant, seedBatch, validToken);

      // Revoke the fencing token BEFORE each of the 7 real write classes!
      store.revokeFencingToken(scope, validToken);

      // 1. fact write
      const blockedBatch = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000101',
        batchId: 'batch:0000000101',
        facts: [makeCommitFact(clone.cloneId, 'aa02', 'must not persist')],
      });
      await expectCode(
        () => store.adapter.deliverBatch(scope, grant, blockedBatch, validToken),
        'denied',
        'revoked token blocks fact write',
      );
      assert.equal(store.adapter.findBatchReceipt(scope, blockedBatch.batchId), null);

      // 2. cursor write
      await expectCode(
        () =>
          store.adapter.writeCursor(
            scope,
            grant,
            { cursorKey: 'pr:acme/app', value: '2026-12-16T05:00:00Z' },
            validToken,
          ),
        'denied',
        'revoked token blocks cursor write',
      );
      assert.equal(store.adapter.readCursor(scope, 'pr:acme/app'), null);

      // 3. progress write
      await expectCode(
        () =>
          store.adapter.recordProgress(
            scope,
            grant,
            { operationKey: 'prog:blocked', status: 'pending', cursor: 'c1' },
            validToken,
          ),
        'denied',
        'revoked token blocks progress write',
      );
      assert.equal(store.adapter.listPendingProgress(scope).length, 0);

      // 4. park write
      await expectCode(
        () =>
          store.adapter.parkWork(
            scope,
            grant,
            { parkKey: 'park:blocked', reason: 'rate-limited', resumeAfterMs: nowMs + 5000 },
            validToken,
          ),
        'denied',
        'revoked token blocks park write',
      );
      assert.equal(store.adapter.listParkedWork(scope).length, 0);

      // 5. relation-repair write
      await expectCode(
        () =>
          store.adapter.repairRelations(
            scope,
            grant,
            {
              repairId: 'repair:blocked',
              view,
              changes: [{ kind: 'add', relation: 'code-rel', from: 'code:a', to: 'code:b' }],
            },
            validToken,
          ),
        'denied',
        'revoked token blocks relation-repair write',
      );
      assert.equal(store.adapter.listRelationRepairs(scope).length, 0);

      // 6. marker-delete write
      await expectCode(
        () => store.adapter.deleteMarker(scope, grant, { markerId: 'marker:1' }, validToken),
        'denied',
        'revoked token blocks marker-delete write',
      );
      assert.equal(store.adapter.listDeletedMarkers(scope).length, 0);

      // 7. generation-publish write
      const completionMsg = makeCommittedCompletion(
        seedBatch.generationId,
        seedBatch.scope,
        declaration,
        [seedReceipt],
        nowMs,
      );
      await expectCode(
        () => store.adapter.completeGeneration(scope, grant, completionMsg, validToken),
        'denied',
        'revoked token blocks generation publication',
      );

      // Zero publication occurred
      const ptr = await store.adapter.viewPointer(scope, grant, view);
      assert.equal(ptr.generation, null);
      assert.equal(ptr.version, 0);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('a clone-scoped committed token fences committed writes and a worktree-scoped token cannot write the private view of another worktree', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-scope-fence-'));
    const path = join(dir, 'live-scope-fence.db');
    const scope = { tenantId: 'tenant-sf', workspaceId: 'ws-sf' };
    const grant = grantFor({
      token: 'g-live-sf',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T05:10:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const wtA = makeDeclarationFixture(scope.tenantId, 'repo-sf', 'wt-a');
    const wtB = makeDeclarationFixture(scope.tenantId, 'repo-sf', 'wt-b');
    assert.equal(wtA.clone.cloneId, wtB.clone.cloneId);
    assert.notEqual(wtA.worktree.worktreeId, wtB.worktree.worktreeId);

    const store = openLiveSqliteStore({
      path,
      incarnation: 'live-sf-inc-1',
      cursorSecret: 's-sf',
      now: clock,
      privateKeyProvider: createInMemoryPrivateKeyProvider(),
    });
    try {
      store.declarations.register(scope, wtA.declaration);
      store.declarations.register(scope, wtB.declaration);

      // Clone-scoped token (worktree === undefined) fences committed writes
      const { token: cloneToken } = await store.issueFencingToken({
        scope,
        declaration: wtA.declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });
      assert.equal(cloneToken.scope.worktree, undefined);

      const committedBatch = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: wtA.clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000200',
        batchId: 'batch:0000000200',
        facts: [makeCommitFact(wtA.clone.cloneId, 'cc01', 'committed with clone token')],
      });
      const rCommitted = await store.adapter.deliverBatch(scope, grant, committedBatch, cloneToken);
      assert.equal(rCommitted.received, true);

      // Clone-scoped token CANNOT write a private worktree batch (private requires worktree scope!)
      const privateBatchB = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: wtB.clone.cloneId, worktree: wtB.worktree.worktreeId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_CONTENT_POLICY_VERSION,
        generationId: 'gen:0000000201',
        batchId: 'batch:0000000201',
        facts: [makeLocalSnapshotFact(scope.tenantId, wtB.clone.cloneId, wtB.worktree.worktreeId, 'b1')],
      });
      await expectCode(
        () => store.adapter.deliverBatch(scope, grant, privateBatchB, cloneToken),
        'denied',
        'clone-scoped token cannot write private worktree view',
      );

      // Worktree-A token CANNOT write worktree-B's private view!
      const { token: tokenWtA } = await store.issueFencingToken({
        scope,
        declaration: wtA.declaration,
        view: 'private',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });
      assert.equal(tokenWtA.scope.worktree, wtA.worktree.worktreeId);

      await expectCode(
        () => store.adapter.deliverBatch(scope, grant, privateBatchB, tokenWtA),
        'denied',
        'worktree-A token cannot write worktree-B private view',
      );
      assert.equal(store.adapter.findBatchReceipt(scope, privateBatchB.batchId), null);

      // Worktree-A token CAN write worktree-A's own private view
      const privateBatchA = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: wtA.clone.cloneId, worktree: wtA.worktree.worktreeId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_CONTENT_POLICY_VERSION,
        generationId: 'gen:0000000202',
        batchId: 'batch:0000000202',
        facts: [makeLocalSnapshotFact(scope.tenantId, wtA.clone.cloneId, wtA.worktree.worktreeId, 'a1')],
      });
      const rPrivA = await store.adapter.deliverBatch(scope, grant, privateBatchA, tokenWtA, {
        observationFrontier: { domains: { worktree: '1' } },
      });
      assert.equal(rPrivA.received, true);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('a declaration without the exact identity triangle is refused with no fingerprint fallback and a stale revision cannot publish', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-triangle-'));
    const path = join(dir, 'live-triangle.db');
    const scope = { tenantId: 'tenant-tri', workspaceId: 'ws-tri' };
    const grant = grantFor({
      token: 'g-live-tri',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T05:20:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone, worktree } = makeDeclarationFixture(scope.tenantId, 'repo-tri');

    const store = openLiveSqliteStore({ path, incarnation: 'live-tri-inc-1', cursorSecret: 's-tri', now: clock });
    try {
      // Missing exact identity triangle (only fingerprint, omitted/invalid declarationId/cloneId/worktreeId) -> refused!
      const missingTriangle = {
        ...declaration,
        declarationId: '',
        cloneId: '',
        worktreeId: '',
      } as unknown as WorkspaceDeclarationDto;
      await expectCode(
        () => Promise.resolve().then(() => store.declarations.register(scope, missingTriangle)),
        'invalid-command',
        'declaration missing exact triangle refused without fingerprint fallback',
      );

      // Wrong derived declarationId for (hostScope, clone, worktree) -> refused!
      const forgedTriangle: WorkspaceDeclarationDto = {
        ...declaration,
        declarationId: 'decl:forged-non-matching-id',
      };
      await expectCode(
        () =>
          Promise.resolve().then(() =>
            store.declarations.register(scope, forgedTriangle, {
              expectedDerivation: { hostScope: `host:${scope.tenantId}`, clone, worktree },
            }),
          ),
        'invalid-command',
        'forged declarationId mismatched against canonical derivation refused',
      );

      // Register valid revision 1
      store.declarations.register(scope, declaration, {
        expectedDerivation: { hostScope: `host:${scope.tenantId}`, clone, worktree },
      });

      // Blind upsert / skipping revision (rev 1 -> rev 3 or rev 1 -> rev 1) MUST be refused!
      await expectCode(
        () => Promise.resolve().then(() => store.declarations.revise(scope, { ...declaration, declarationRevision: 1 })),
        'cas-conflict',
        'same-revision upsert refused',
      );
      await expectCode(
        () => Promise.resolve().then(() => store.declarations.revise(scope, { ...declaration, declarationRevision: 3 })),
        'cas-conflict',
        'non-monotonic revision jump refused',
      );

      // Issue fencing token bound to revision 1 and deliver a batch
      const { token: rev1Token } = await store.issueFencingToken({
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
        generationId: 'gen:0000000300',
        batchId: 'batch:0000000300',
        facts: [makeCommitFact(clone.cloneId, 'dd01', 'rev 1 batch')],
      });
      const r1 = await store.adapter.deliverBatch(scope, grant, b1, rev1Token);

      // Advance declaration to revision 2
      const rev2Decl: WorkspaceDeclarationDto = { ...declaration, declarationRevision: 2 };
      store.declarations.revise(scope, rev2Decl);

      // Attempting to publish with stale revision 1 token/completion MUST be denied!
      const staleCompletion = makeCommittedCompletion(b1.generationId, b1.scope, declaration, [r1], nowMs, 1);
      await expectCode(
        () => store.adapter.completeGeneration(scope, grant, staleCompletion, rev1Token),
        'denied',
        'stale declaration revision cannot publish',
      );

      const view = committedViewName(clone.cloneId);
      assert.equal((await store.adapter.viewPointer(scope, grant, view)).generation, null);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('unregister withdraws the declaration cancels delayed work and requests the private purge as one atomic operation and an injected failure between its steps leaves the declaration either fully registered or fully withdrawn', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-atomic-unreg-'));
    const path = join(dir, 'live-atomic-unreg.db');
    const scope = { tenantId: 'tenant-unreg', workspaceId: 'ws-unreg' };
    const grant = grantFor({
      token: 'g-live-unreg',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T05:30:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone, worktree, declId } = makeDeclarationFixture(scope.tenantId, 'repo-unreg');

    const store = openLiveSqliteStore({ path, incarnation: 'live-unreg-inc-1', cursorSecret: 's-unreg', now: clock });
    try {
      store.declarations.register(scope, declaration);
      store.declarations.enqueueDelayedWork(scope, {
        workId: 'delayed-job-1',
        declarationId: declaration.declarationId,
        cloneId: clone.cloneId,
        worktreeId: worktree.worktreeId,
        kind: 'reconcile',
      });
      store.declarations.enqueueDelayedWork(scope, {
        workId: 'delayed-job-2',
        declarationId: declaration.declarationId,
        cloneId: clone.cloneId,
        worktreeId: worktree.worktreeId,
        kind: 'backfill',
      });

      const revocation: DeclarationRevocationDto = {
        declarationId: declaration.declarationId,
        tenant: scope.tenantId,
        cloneId: clone.cloneId,
        worktreeId: worktree.worktreeId,
        declarationRevision: declaration.declarationRevision,
        reason: 'workspace-remove',
        requestPrivatePurge: {
          purgePrivateSnapshots: true,
          purgeDerivedIndexes: true,
          revokeDecryptability: true,
          preserveCommittedHistory: true,
        },
      };
      const privView = privateViewName(clone.cloneId, worktree.worktreeId);

      // Inject failure at EACH intermediate boundary -> EVERY rollback must leave declaration FULLY REGISTERED!
      for (const failPoint of ['withdraw', 'cancel-work', 'barrier'] as const) {
        assert.throws(
          () => store.declarations.unregister(scope, revocation, { injectFailureAfterStep: failPoint }),
          /injected atomic unregister failure/,
        );

        assert.equal(
          store.declarations.status(scope, declId),
          'declared',
          `after injected failure at ${failPoint}, declaration stays fully registered`,
        );
        assert.equal(
          store.declarations.listPendingDelayedWork(scope, declaration.declarationId).length,
          2,
          `after injected failure at ${failPoint}, delayed work stays intact`,
        );
        assert.equal(
          store.kernel.barriers!.isAccessible(scope, privView),
          true,
          `after injected failure at ${failPoint}, no partial private barrier remains`,
        );
      }

      // Now run unregister without injected failure -> ALL steps commit atomically!
      const receipt = store.declarations.unregister(scope, revocation);
      assert.equal(receipt.withdrawn, true);
      assert.equal(receipt.cancelledDelayedWork, 2);
      assert.equal(receipt.privateBarrierActivated, true);
      assert.ok(receipt.purgeIntentId.length > 0);

      assert.equal(store.declarations.status(scope, declId), 'withdrawn');
      assert.equal(store.declarations.listPendingDelayedWork(scope, declaration.declarationId).length, 0);
      assert.equal(store.kernel.barriers!.isAccessible(scope, privView), false);
      const purgeJob = store.kernel.purge!.inspectPurgeJob(scope, receipt.purgeIntentId);
      assert.ok(purgeJob);
      assert.equal(purgeJob.privacy, 'private');
      assert.equal(purgeJob.state, 'pending');

      // And any further write for the withdrawn declaration is denied!
      const { token: staleToken } = await store.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 60_000,
        skipDeclarationCheck: true,
      });
      const bAfter = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000400',
        batchId: 'batch:0000000400',
        facts: [makeCommitFact(clone.cloneId, 'ee01', 'after unregister')],
      });
      await expectCode(
        () => store.adapter.deliverBatch(scope, grant, bAfter, staleToken),
        'denied',
        'withdrawn declaration rejects subsequent batch delivery',
      );
      assert.equal(
        await store.adapter.readCurrentRecord(
          scope,
          grant,
          committedViewName(clone.cloneId),
          storageKeyForLiveFact(bAfter.facts[0]!),
        ),
        null,
      );
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('Finding 4 RED: sibling declarations are not interchangeable, withdrawal revokes issued fences, and revocation between admission and commit blocks all 7 write classes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-f4-fence-'));
    const path = join(dir, 'live-f4.db');
    const scope = { tenantId: 'tenant-f4', workspaceId: 'ws-f4' };
    const grant = grantFor({
      token: 'g-live-f4',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T05:40:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const wtA = makeDeclarationFixture(scope.tenantId, 'repo-f4', 'wt-a');
    const wtB = makeDeclarationFixture(scope.tenantId, 'repo-f4', 'wt-b');
    assert.equal(wtA.clone.cloneId, wtB.clone.cloneId);

    const store = openLiveSqliteStore({ path, incarnation: 'live-f4-inc-1', cursorSecret: 's-f4', now: clock });
    try {
      store.declarations.register(scope, wtA.declaration);
      store.declarations.register(scope, wtB.declaration);

      // Issue committed token bound strictly to wtA
      const { token: tokA } = await store.issueFencingToken({
        scope,
        declaration: wtA.declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });
      // Withdraw wtA while sibling wtB remains active at the same revision 1!
      store.declarations.unregister(scope, {
        declarationId: wtA.declaration.declarationId,
        tenant: scope.tenantId,
        cloneId: wtA.clone.cloneId,
        worktreeId: wtA.worktree.worktreeId,
        declarationRevision: wtA.declaration.declarationRevision,
        reason: 'owner-request',
        requestPrivatePurge: {
          purgePrivateSnapshots: true,
          purgeDerivedIndexes: true,
          revokeDecryptability: true,
          preserveCommittedHistory: true,
        },
      });

      // Sibling wtB MUST NOT authorize tokA (withdrawn wtA)!
      const bSibling = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: wtA.clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000701',
        batchId: 'batch:f4-sibling',
        facts: [makeCommitFact(wtA.clone.cloneId, 'f401', 'must be denied after wtA withdrawal')],
      });
      await expectCode(
        () => store.adapter.deliverBatch(scope, grant, bSibling, tokA),
        'denied',
        'withdrawn declaration fence cannot piggyback on sibling declaration on same clone',
      );
      assert.equal(store.adapter.findBatchReceipt(scope, bSibling.batchId), null);

      // Now test revocation injected BETWEEN admission and commit for all 7 write classes using fresh wtB tokens!
      const view = committedViewName(wtB.clone.cloneId);

      // Pre-stage one batch for class 7 (generation-publish)
      const { token: tokPub } = await store.issueFencingToken({
        scope,
        declaration: wtB.declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });
      const bSeed = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: wtB.clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000702',
        batchId: 'batch:f4-seed',
        facts: [makeCommitFact(wtB.clone.cloneId, 'f402', 'seed for publish race')],
      });
      const rSeed = await store.adapter.deliverBatch(scope, grant, bSeed, tokPub);
      const compSeed = makeCommittedCompletion(bSeed.generationId, bSeed.scope, wtB.declaration, [rSeed], nowMs);

      const raceClasses: {
        readonly name: string;
        readonly run: (tok: Awaited<ReturnType<typeof store.issueFencingToken>>['token']) => Promise<unknown>;
      }[] = [
        {
          name: 'fact',
          run: (tok) =>
            store.adapter.deliverBatch(
              scope,
              grant,
              buildLiveFactBatch({
                scope: { tenant: scope.tenantId, clone: wtB.clone.cloneId },
                producerName: LIVE_PRODUCER_NAME,
                contractVersion: LIVE_CONTRACT_VERSION,
                policyVersion: LIVE_POLICY_VERSION,
                generationId: 'gen:0000000703',
                batchId: 'batch:f4-race-fact',
                facts: [makeCommitFact(wtB.clone.cloneId, 'f403', 'race fact')],
              }),
              tok,
              { beforeCommitHook: () => store.revokeFencingToken(scope, tok) } as unknown as Record<string, unknown>,
            ),
        },
        {
          name: 'cursor',
          run: (tok) =>
            store.adapter.writeCursor(
              scope,
              grant,
              { cursorKey: 'race:cursor', value: 'v1' },
              tok,
              { beforeCommitHook: () => store.revokeFencingToken(scope, tok) } as unknown as Record<string, unknown>,
            ),
        },
        {
          name: 'progress',
          run: (tok) =>
            store.adapter.recordProgress(
              scope,
              grant,
              { operationKey: 'race:prog', status: 'pending', cursor: 'c1' },
              tok,
              { beforeCommitHook: () => store.revokeFencingToken(scope, tok) } as unknown as Record<string, unknown>,
            ),
        },
        {
          name: 'park',
          run: (tok) =>
            store.adapter.parkWork(
              scope,
              grant,
              { parkKey: 'race:park', reason: 'test', resumeAfterMs: nowMs + 1000 },
              tok,
              { beforeCommitHook: () => store.revokeFencingToken(scope, tok) } as unknown as Record<string, unknown>,
            ),
        },
        {
          name: 'relation-repair',
          run: (tok) =>
            store.adapter.repairRelations(
              scope,
              grant,
              {
                repairId: 'race:repair',
                view,
                changes: [{ kind: 'add', relation: 'code-rel', from: 'code:a', to: 'code:b' }],
              },
              tok,
              { beforeCommitHook: () => store.revokeFencingToken(scope, tok) } as unknown as Record<string, unknown>,
            ),
        },
        {
          name: 'marker-delete',
          run: (tok) =>
            store.adapter.deleteMarker(
              scope,
              grant,
              { markerId: 'race:marker' },
              tok,
              { beforeCommitHook: () => store.revokeFencingToken(scope, tok) } as unknown as Record<string, unknown>,
            ),
        },
      ];

      for (const item of raceClasses) {
        const { token: tok } = await store.issueFencingToken({
          scope,
          declaration: wtB.declaration,
          view: 'committed',
          ownerId: grant.principalId,
          ttlMs: 120_000,
        });
        await expectCode(() => item.run(tok), 'denied', `in-tx revocation blocks ${item.name}`);
      }

      // Class 7: generation-publish — inject declaration withdrawal between admission and commit!
      await expectCode(
        () =>
          store.adapter.completeGeneration(scope, grant, compSeed, tokPub, {
            beforeCommitHook: () =>
              store.declarations.unregister(scope, {
                declarationId: wtB.declaration.declarationId,
                tenant: scope.tenantId,
                cloneId: wtB.clone.cloneId,
                worktreeId: wtB.worktree.worktreeId,
                declarationRevision: wtB.declaration.declarationRevision,
                reason: 'policy-withdrawn',
                requestPrivatePurge: {
                  purgePrivateSnapshots: true,
                  purgeDerivedIndexes: true,
                  revokeDecryptability: true,
                  preserveCommittedHistory: true,
                },
              }),
          } as unknown as Record<string, unknown>),
        'denied',
        'in-tx declaration withdrawal blocks generation-publish',
      );

      // Verify ZERO mutations persisted across all 7 write classes!
      assert.equal(store.adapter.findBatchReceipt(scope, 'batch:f4-race-fact'), null);
      assert.equal(store.adapter.readCursor(scope, 'race:cursor'), null);
      assert.equal(store.adapter.listPendingProgress(scope).length, 0);
      assert.equal(store.adapter.listParkedWork(scope).length, 0);
      assert.equal(store.adapter.listRelationRepairs(scope).length, 0);
      assert.equal(store.adapter.listDeletedMarkers(scope).length, 0);
      assert.equal((await store.adapter.viewPointer(scope, grant, view)).generation, null);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
