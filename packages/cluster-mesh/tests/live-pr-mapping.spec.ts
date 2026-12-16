// Row 19 (P1-S) — All-state GitHub PR mapping receipts on the live adapter
// (SPEC_LIVE §5; plan/09 P1-S).
// Plan/09 P1-S named GUARD:
//   "PR metadata receipts never acknowledge a failed private object acquisition"

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import {
  buildGenerationCompletionMessage,
  buildLiveFactBatch,
  committedViewName,
  createGenerationCorrelation,
  decodeStoredLiveFact,
  LIVE_CONTRACT_VERSION,
  LIVE_POLICY_VERSION,
  LIVE_PRODUCER_NAME,
  openLiveSqliteStore,
  storageKeyForLiveFact,
  type BatchDeliveryReceiptDto,
  type LivePrAttributionFactDto,
  type LiveProgressFactDto,
  type LivePullRequestObservationFactDto,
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
  const declId = deriveDeclarationIdentity({ hostScope: `host:${tenant}`, clone, worktree });
  const declaration: WorkspaceDeclarationDto = {
    tenant,
    principal: 'principal-pr',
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

const sha1Oid = (seed: string) => ({
  algorithm: 'sha1' as const,
  oid: seed.padEnd(40, '0').slice(0, 40),
});

const makeCommittedCompletion = (
  producerGenerationId: string,
  batchScope: LiveScope,
  declaration: WorkspaceDeclarationDto,
  receipts: readonly BatchDeliveryReceiptDto[],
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
        refsFingerprint: 'a'.repeat(64),
        headCommit: null,
        rootOids: [],
        configAttributesFingerprint: 'b'.repeat(64),
        completeHistoryFrontier: true,
      },
    }),
    receipts,
    completionState: 'complete',
    coverage: [{ axis: 'pr-metadata', state: 'current', reason: 'complete', pendingCount: 0, complete: true }],
    exclusions: [],
    errors: [],
    remainingWork: 0,
    completedAt,
  });

describe('P1-S live PR mapping receipts', () => {
  // Plan/09 P1-S named GUARD
  it('PR metadata receipts never acknowledge a failed private object acquisition', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-pr-guard-'));
    const path = join(dir, 'live-pr-guard.db');
    const incarnation = 'live-pr-inc-1';
    const scope = { tenantId: 'tenant-pr1', workspaceId: 'ws-pr1' };
    const grant = grantFor({
      token: 'g-live-pr1',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T06:00:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone } = makeDeclarationFixture(scope.tenantId, 'repo-pr1');

    const store1 = openLiveSqliteStore({ path, incarnation, cursorSecret: 's-pr1', now: clock });
    try {
      store1.declarations.register(scope, declaration);
      const { token } = await store1.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });

      const prObs: LivePullRequestObservationFactDto = {
        kind: 'pr-observation',
        schemaVersion: 1,
        observationId: 'obs:pr:42:v1',
        cloneId: clone.cloneId,
        repositoryOwner: 'acme',
        repositoryRepo: 'core',
        number: 42,
        state: 'open',
        isDraft: false,
        updatedAt: nowMs,
        headOid: sha1Oid('42a1'),
        headRef: 'feat/auth',
        baseOid: sha1Oid('0001'),
        baseRef: 'main',
      };

      const metadataCursorFact: LiveProgressFactDto = {
        kind: 'progress',
        schemaVersion: 1,
        progressKind: 'pr-cursor',
        cloneId: clone.cloneId,
        cursor: {
          repositoryOwner: 'acme',
          repositoryRepo: 'core',
          updatedAtCursor: nowMs,
          lastSuccessAt: nowMs,
          lastEtag: '"etag-page-1"',
          sweepKind: 'incremental',
        },
      };

      const failedObjectJobFact: LiveProgressFactDto = {
        kind: 'progress',
        schemaVersion: 1,
        progressKind: 'pr-object-job',
        cloneId: clone.cloneId,
        job: {
          repositoryOwner: 'acme',
          repositoryRepo: 'core',
          prNumber: 42,
          headOid: sha1Oid('42a1'),
          state: 'failed',
          attempts: 2,
          lastError: 'rate_limited',
          acquiredOid: null,
          totalCommits: 1501,
          acquiredCommits: 0,
        },
      };

      const batch = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000001001',
        batchId: 'batch:0000001001',
        facts: [prObs, metadataCursorFact, failedObjectJobFact],
      });

      const prReceipt = await store1.adapter.deliverPrSyncBatch(scope, grant, batch, token, {
        observationFrontier: { domains: { pr: '1' } },
      });

      // Metadata receipt succeeds (distinct from publication), while failed object job is NEVER acknowledged!
      assert.equal(prReceipt.batchReceipt.received, true);
      assert.equal(prReceipt.batchReceipt.published, false);
      assert.equal(prReceipt.metadataCursorRecorded, true);
      assert.equal(prReceipt.observedPullRequests.length, 1);
      assert.equal(prReceipt.acknowledgedObjectAcquisitions.length, 0);
      assert.equal(prReceipt.pendingOrFailedObjectJobs.length, 1);
      assert.equal(prReceipt.pendingOrFailedObjectJobs[0]!.prNumber, 42);
      assert.equal(prReceipt.pendingOrFailedObjectJobs[0]!.state, 'failed');
      assert.equal(prReceipt.pendingOrFailedObjectJobs[0]!.lastError, 'rate_limited');

      // Advancing metadata cursor in a later batch MUST STILL NOT acknowledge or clear the failed object job!
      const nextCursorBatch = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000001001',
        batchId: 'batch:0000001002',
        facts: [
          {
            kind: 'progress',
            schemaVersion: 1,
            progressKind: 'pr-cursor',
            cloneId: clone.cloneId,
            cursor: {
              repositoryOwner: 'acme',
              repositoryRepo: 'core',
              updatedAtCursor: nowMs + 1000,
              lastSuccessAt: nowMs + 1000,
              lastEtag: '"etag-page-2"',
              sweepKind: 'incremental',
            },
          },
        ],
      });
      const cursorOnlyReceipt = await store1.adapter.deliverPrSyncBatch(scope, grant, nextCursorBatch, token, {
        observationFrontier: { domains: { pr: '2' } },
      });
      assert.equal(cursorOnlyReceipt.metadataCursorRecorded, true);
      assert.equal(cursorOnlyReceipt.acknowledgedObjectAcquisitions.length, 0);
    } finally {
      store1.close();
    }

    // Reopen SQLite from disk: metadata cursor advanced, yet PR #42 object job stays durably failed/unacknowledged!
    const store2 = openLiveSqliteStore({ path, incarnation, cursorSecret: 's-pr1', now: clock });
    try {
      const savedCursor = store2.adapter.getPrMetadataCursor(scope, 'acme', 'core');
      assert.ok(savedCursor);
      assert.equal(savedCursor.updatedAtCursor, nowMs + 1000);
      assert.equal(savedCursor.lastEtag, '"etag-page-2"');

      const jobs = store2.adapter.listPrObjectJobs(scope, 'acme', 'core');
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0]!.prNumber, 42);
      assert.equal(jobs[0]!.state, 'failed');
      assert.equal(jobs[0]!.acknowledged, false);
    } finally {
      store2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('moving PR heads remain distinct observations, mismatched acquired OIDs are refused, and unknown base attribution stays partial', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-pr-bounds-'));
    const path = join(dir, 'live-pr-bounds.db');
    const scope = { tenantId: 'tenant-pr2', workspaceId: 'ws-pr2' };
    const grant = grantFor({
      token: 'g-live-pr2',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T06:10:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone } = makeDeclarationFixture(scope.tenantId, 'repo-pr2');

    const store = openLiveSqliteStore({ path, incarnation: 'live-pr2-inc-1', cursorSecret: 's-pr2', now: clock });
    try {
      store.declarations.register(scope, declaration);
      const { token } = await store.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });

      // 1. Refuse a job claiming 'acquired' when acquiredOid !== headOid (OID substitution forbidden!)
      const substitutedJobBatch = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000001010',
        batchId: 'batch:0000001010',
        facts: [
          {
            kind: 'progress',
            schemaVersion: 1,
            progressKind: 'pr-object-job',
            cloneId: clone.cloneId,
            job: {
              repositoryOwner: 'acme',
              repositoryRepo: 'core',
              prNumber: 77,
              headOid: sha1Oid('77a1'),
              state: 'acquired',
              attempts: 1,
              lastError: null,
              acquiredOid: sha1Oid('77b2'),
            },
          },
        ],
      });
      await expectCode(
        () => store.adapter.deliverPrSyncBatch(scope, grant, substitutedJobBatch, token, {
          observationFrontier: { domains: { pr: '1' } },
        }),
        'invalid-command',
        'acquired PR object job with mismatched OID is refused',
      );

      // 2. Refuse fabricated 'complete' attribution when baseOid is null
      const fabricatedAttr: LivePrAttributionFactDto = {
        kind: 'pr-attribution',
        schemaVersion: 1,
        cloneId: clone.cloneId,
        repositoryOwner: 'acme',
        repositoryRepo: 'core',
        prNumber: 77,
        baseOid: null,
        headOid: sha1Oid('77a1'),
        mergeBaseOids: [],
        mergeStrategy: 'squash',
        status: 'complete',
        reason: 'fabricated',
      };
      const badAttrBatch = {
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000001010',
        batchId: 'batch:0000001011',
        batchDigest: '0'.repeat(64),
        facts: [fabricatedAttr],
      };
      await expectCode(
        () => store.adapter.deliverPrSyncBatch(scope, grant, badAttrBatch, token),
        'invalid-command',
        'complete attribution with null baseOid is refused',
      );

      // 3. Two observations of moving PR #77 head + valid partial attribution + verified object acquisition
      const obs1: LivePullRequestObservationFactDto = {
        kind: 'pr-observation',
        schemaVersion: 1,
        observationId: 'obs:pr:77:head1',
        cloneId: clone.cloneId,
        repositoryOwner: 'acme',
        repositoryRepo: 'core',
        number: 77,
        state: 'open',
        isDraft: false,
        updatedAt: nowMs,
        headOid: sha1Oid('77a1'),
        headRef: 'feat/force-pushed',
        baseOid: sha1Oid('0001'),
        baseRef: 'main',
      };
      const obs2: LivePullRequestObservationFactDto = {
        ...obs1,
        observationId: 'obs:pr:77:head2',
        updatedAt: nowMs + 500,
        headOid: sha1Oid('77b2'),
        state: 'merged',
        mergeOid: sha1Oid('77c3'),
        mergeStrategy: 'squash',
      };
      const partialAttr: LivePrAttributionFactDto = {
        kind: 'pr-attribution',
        schemaVersion: 1,
        cloneId: clone.cloneId,
        repositoryOwner: 'acme',
        repositoryRepo: 'core',
        prNumber: 77,
        baseOid: null,
        headOid: sha1Oid('77b2'),
        mergeBaseOids: [],
        mergeOid: sha1Oid('77c3'),
        mergeStrategy: 'squash',
        status: 'partial',
        reason: 'missing-historical-base',
      };
      const verifiedJob: LiveProgressFactDto = {
        kind: 'progress',
        schemaVersion: 1,
        progressKind: 'pr-object-job',
        cloneId: clone.cloneId,
        job: {
          repositoryOwner: 'acme',
          repositoryRepo: 'core',
          prNumber: 77,
          headOid: sha1Oid('77b2'),
          state: 'acquired',
          attempts: 1,
          lastError: null,
          acquiredOid: sha1Oid('77b2'),
          totalCommits: 1501,
          acquiredCommits: 1501,
        },
      };

      const okBatch = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000001012',
        batchId: 'batch:0000001012',
        facts: [obs1, obs2, partialAttr, verifiedJob],
      });
      const prReceipt = await store.adapter.deliverPrSyncBatch(scope, grant, okBatch, token, {
        observationFrontier: { domains: { pr: '1' } },
      });
      assert.equal(prReceipt.observedPullRequests.length, 2);
      assert.equal(prReceipt.acknowledgedObjectAcquisitions.length, 1);
      assert.equal(prReceipt.acknowledgedObjectAcquisitions[0]!.acquiredOid.oid, sha1Oid('77b2').oid);
      assert.equal(prReceipt.pendingOrFailedObjectJobs.length, 0);
      assert.equal(prReceipt.attributionSummaries[0]!.status, 'partial');

      // Publish and confirm BOTH moving observations remain distinct in the published view!
      await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(okBatch.generationId, okBatch.scope, declaration, [prReceipt.batchReceipt], nowMs + 600),
        token,
      );

      const view = committedViewName(clone.cloneId);
      const savedObs1 = await store.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(obs1));
      const savedObs2 = await store.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(obs2));
      assert.ok(savedObs1 !== null && decodeStoredLiveFact<LivePullRequestObservationFactDto>(savedObs1).headOid.oid.startsWith('77a1'));
      assert.ok(savedObs2 !== null && decodeStoredLiveFact<LivePullRequestObservationFactDto>(savedObs2).headOid.oid.startsWith('77b2'));
      assert.notEqual(storageKeyForLiveFact(obs1), storageKeyForLiveFact(obs2));
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('Finding 9 RED: PR mapping replay is side-effect-free, monotonic across failed -> acquired -> replay failed after restart, and atomic with batch reception', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-f9-pr-monotonic-'));
    const path = join(dir, 'live-f9.db');
    const incarnation = 'live-f9-inc-1';
    const scope = { tenantId: 'tenant-f9', workspaceId: 'ws-f9' };
    const grant = grantFor({
      token: 'g-live-f9',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T06:30:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone } = makeDeclarationFixture(scope.tenantId, 'repo-f9');
    const headOid = sha1Oid('99a1');

    const failedBatch = buildLiveFactBatch({
      scope: { tenant: scope.tenantId, clone: clone.cloneId },
      producerName: LIVE_PRODUCER_NAME,
      contractVersion: LIVE_CONTRACT_VERSION,
      policyVersion: LIVE_POLICY_VERSION,
      generationId: 'gen:0000001099',
      batchId: 'batch:f9-failed',
      facts: [
        {
          kind: 'progress',
          schemaVersion: 1,
          progressKind: 'pr-cursor',
          cloneId: clone.cloneId,
          cursor: {
            repositoryOwner: 'acme',
            repositoryRepo: 'core',
            updatedAtCursor: nowMs + 100,
            lastSuccessAt: nowMs + 100,
            lastEtag: '"etag-old"',
            sweepKind: 'incremental',
          },
        },
        {
          kind: 'progress',
          schemaVersion: 1,
          progressKind: 'pr-object-job',
          cloneId: clone.cloneId,
          job: {
            repositoryOwner: 'acme',
            repositoryRepo: 'core',
            prNumber: 99,
            headOid,
            state: 'failed',
            attempts: 1,
            lastError: 'rate_limited',
            acquiredOid: null,
          },
        },
      ],
    });

    const acquiredBatch = buildLiveFactBatch({
      scope: { tenant: scope.tenantId, clone: clone.cloneId },
      producerName: LIVE_PRODUCER_NAME,
      contractVersion: LIVE_CONTRACT_VERSION,
      policyVersion: LIVE_POLICY_VERSION,
      generationId: 'gen:0000001099',
      batchId: 'batch:f9-acquired',
      facts: [
        {
          kind: 'progress',
          schemaVersion: 1,
          progressKind: 'pr-cursor',
          cloneId: clone.cloneId,
          cursor: {
            repositoryOwner: 'acme',
            repositoryRepo: 'core',
            updatedAtCursor: nowMs + 500,
            lastSuccessAt: nowMs + 500,
            lastEtag: '"etag-new"',
            sweepKind: 'incremental',
          },
        },
        {
          kind: 'progress',
          schemaVersion: 1,
          progressKind: 'pr-object-job',
          cloneId: clone.cloneId,
          job: {
            repositoryOwner: 'acme',
            repositoryRepo: 'core',
            prNumber: 99,
            headOid,
            state: 'acquired',
            attempts: 2,
            lastError: null,
            acquiredOid: headOid,
          },
        },
      ],
    });

    let firstFailedReceiptId = '';
    const store1 = openLiveSqliteStore({ path, incarnation, cursorSecret: 's-f9', now: clock });
    try {
      store1.declarations.register(scope, declaration);
      const { token } = await store1.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });

      // Step 1: deliver failed PR job + older cursor
      const rFail = await store1.adapter.deliverPrSyncBatch(scope, grant, failedBatch, token, {
        observationFrontier: { domains: { pr: '1' } },
      });
      firstFailedReceiptId = rFail.batchReceipt.receiptId;

      // Step 2: deliver acquired PR job + newer cursor
      const rAcq = await store1.adapter.deliverPrSyncBatch(scope, grant, acquiredBatch, token, {
        observationFrontier: { domains: { pr: '2' } },
      });
      assert.equal(rAcq.acknowledgedObjectAcquisitions.length, 1);

      // Step 3: interrupted PR batch MUST NOT leave batch receipt or PR cursor/job partially committed
      const interruptedPrBatch = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000001099',
        batchId: 'batch:f9-interrupted',
        facts: [
          {
            kind: 'progress',
            schemaVersion: 1,
            progressKind: 'pr-cursor',
            cloneId: clone.cloneId,
            cursor: {
              repositoryOwner: 'acme',
              repositoryRepo: 'core',
              updatedAtCursor: nowMs + 900,
              lastSuccessAt: nowMs + 900,
              lastEtag: '"etag-interrupted"',
              sweepKind: 'incremental',
            },
          },
        ],
      });
      await assert.rejects(
        () =>
          store1.adapter.deliverPrSyncBatch(scope, grant, interruptedPrBatch, token, {
            observationFrontier: { domains: { pr: '3' } },
            injectFailureAfterStage: true,
          }),
        /injected/i,
      );
      assert.equal(store1.adapter.findBatchReceipt(scope, interruptedPrBatch.batchId), null);
      assert.equal(store1.adapter.getPrMetadataCursor(scope, 'acme', 'core')?.updatedAtCursor, nowMs + 500);
    } finally {
      store1.close();
    }

    // Restart from disk and replay the older FAILED batch + deliver a distinct older failed batch!
    const store2 = openLiveSqliteStore({ path, incarnation, cursorSecret: 's-f9', now: clock });
    try {
      const { token: token2 } = await store2.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });

      const replayedFail = await store2.adapter.deliverPrSyncBatch(scope, grant, failedBatch, token2, {
        observationFrontier: { domains: { pr: '1' } },
      });
      assert.equal(replayedFail.batchReceipt.receiptId, firstFailedReceiptId);

      // Durable state MUST NOT regress from acquired -> failed or cursor +500 -> +100!
      const cursorAfterReplay = store2.adapter.getPrMetadataCursor(scope, 'acme', 'core');
      assert.equal(cursorAfterReplay?.updatedAtCursor, nowMs + 500, 'replaying older batch must not regress PR metadata cursor');
      assert.equal(cursorAfterReplay?.lastEtag, '"etag-new"');

      const jobsAfterReplay = store2.adapter.listPrObjectJobs(scope, 'acme', 'core');
      assert.equal(jobsAfterReplay.length, 1);
      assert.equal(jobsAfterReplay[0]!.state, 'acquired', 'replaying failed batch must not regress acquired job');
      assert.equal(jobsAfterReplay[0]!.acknowledged, true, 'replaying failed batch must not clear acknowledgement');

      // Even a distinct NEW batch carrying an older failed job / older cursor MUST NOT regress acquired state!
      const staleNewBatch = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000001099',
        batchId: 'batch:f9-stale-new',
        facts: [
          {
            kind: 'progress',
            schemaVersion: 1,
            progressKind: 'pr-cursor',
            cloneId: clone.cloneId,
            cursor: {
              repositoryOwner: 'acme',
              repositoryRepo: 'core',
              updatedAtCursor: nowMs + 200,
              lastSuccessAt: nowMs + 200,
              lastEtag: '"etag-stale"',
              sweepKind: 'incremental',
            },
          },
          {
            kind: 'progress',
            schemaVersion: 1,
            progressKind: 'pr-object-job',
            cloneId: clone.cloneId,
            job: {
              repositoryOwner: 'acme',
              repositoryRepo: 'core',
              prNumber: 99,
              headOid,
              state: 'failed',
              attempts: 1,
              lastError: 'offline',
              acquiredOid: null,
            },
          },
        ],
      });
      await store2.adapter.deliverPrSyncBatch(scope, grant, staleNewBatch, token2, {
        observationFrontier: { domains: { pr: '3' } },
      });
      assert.equal(store2.adapter.getPrMetadataCursor(scope, 'acme', 'core')?.updatedAtCursor, nowMs + 500);
      assert.equal(store2.adapter.listPrObjectJobs(scope, 'acme', 'core')[0]!.state, 'acquired');
      assert.equal(store2.adapter.listPrObjectJobs(scope, 'acme', 'core')[0]!.acknowledged, true);
    } finally {
      store2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
