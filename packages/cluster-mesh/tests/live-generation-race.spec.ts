// Row 18 (L3a-L1) — Generation race (G0/G1), bounded rebase, pin preservation
// across rebase, tombstone non-resurrection (Q1 A), and Rule 2.5 recovery table.
// Astra GL3 named RED:
//   "shared-storage-rebase-preserves-pins"
// Plan/09 L3a-L1 named RED:
//   "hot work published as G1 rejects a historical publication staged against G0 and the rebase keeps the G1 observations"

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import { toCommitAndChangedFileFacts, toTrackedRefFact } from '@sentropic/engram-live';
import {
  buildGenerationCompletionMessage,
  buildLiveFactBatch,
  committedViewName,
  createGenerationCorrelation,
  decodeStoredLiveFact,
  encodeStoredLiveFact,
  LIVE_CONTRACT_VERSION,
  LIVE_GENERATIONS_V1_CLAIM,
  LIVE_LEASED_V2_CLAIM,
  LIVE_POLICY_VERSION,
  LIVE_PRODUCER_NAME,
  openLiveSqliteStore,
  storageKeyForLiveFact,
  type BatchDeliveryReceiptDto,
  type CodeRelationFactDto,
  type LiveCommitFactDto,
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
import type { ScopedRuntime } from '../src/storage/scope-runtime.js';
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
    principal: 'principal-race',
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

const makeCommitFact = (cloneId: string, hexSeed: string, message: string): LiveCommitFactDto =>
  toCommitAndChangedFileFacts({
    cloneId,
    algorithm: 'sha1',
    oid: hexSeed.padEnd(40, 'a').slice(0, 40),
    tree: (`f${hexSeed}`).padEnd(40, 'b').slice(0, 40),
    parents: [],
    author: { name: 'Bob', email: 'bob@example.com', unixSeconds: 1700000100, offsetMinutes: 0 },
    committer: { name: 'Bob', email: 'bob@example.com', unixSeconds: 1700000100, offsetMinutes: 0 },
    subject: message.slice(0, 80),
    message: new Uint8Array(Buffer.from(message, 'utf8')),
    parentDiffs: [],
    extractorVersion: 'git-stream/1',
    policyVersion: LIVE_POLICY_VERSION,
  }).commit;

const makeRefFact = (cloneId: string, refName: string, hexSeed: string): LiveRefStateFactDto =>
  toTrackedRefFact(cloneId, 'sha1', {
    refName,
    kind: 'local-branch',
    oid: hexSeed.padEnd(40, 'a').slice(0, 40),
    generation: 1,
    activity: null,
    deletedAt: null,
    lastObservedAt: 1700000100000,
  });

const makeCommittedCompletion = (
  producerGenerationId: string,
  batchScope: LiveScope,
  declaration: WorkspaceDeclarationDto,
  receipts: readonly BatchDeliveryReceiptDto[],
  completedAt: number,
  completionState: 'complete' | 'aborted' = 'complete',
  abortReason?: string,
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
    completionState,
    coverage: [{ axis: 'dag', state: 'current', reason: 'complete', pendingCount: 0, complete: true }],
    exclusions: [],
    errors: [],
    remainingWork: 0,
    ...(abortReason !== undefined ? { abortReason } : {}),
    completedAt,
  });

describe('L3a-L1 live generation race, bounded rebase and pin preservation', () => {
  // Astra GL3 first named RED
  it('shared-storage-rebase-preserves-pins', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-rebase-pins-'));
    const path = join(dir, 'rebase-pins.db');
    const scope = { tenantId: 'tenant-pin', workspaceId: 'ws-pin' };
    const grant = grantFor({
      token: 'g-live-pin',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T04:00:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone } = makeDeclarationFixture(scope.tenantId, 'repo-pins');

    const store = openLiveSqliteStore({ path, incarnation: 'live-pins-inc-1', cursorSecret: 's-pins', now: clock });
    try {
      store.declarations.register(scope, declaration);
      const { token } = await store.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });
      const view = committedViewName(clone.cloneId);

      // 1. Publish baseline G0 with commit c0 and ref main -> c0
      const c0 = makeCommitFact(clone.cloneId, 'c000', 'base c0');
      const ref0 = makeRefFact(clone.cloneId, 'refs/heads/main', 'c000');
      const b0 = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000001',
        batchId: 'batch:0000000001',
        facts: [c0, ref0],
      });
      const r0 = await store.adapter.deliverBatch(scope, grant, b0, token, {
        observationFrontier: { domains: { refs: '1' } },
      });
      const g0 = await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(b0.generationId, b0.scope, declaration, [r0], nowMs),
        token,
      );
      assert.equal(g0.status, 'published');

      // 2. Acquire a v2 leased pin on G0 BEFORE any concurrent hot publish or rebase
      const bound = store.kernel.bindNew(grant) as unknown as ScopedRuntime;
      const v2 = bound.leasedSnapshotsV2(LIVE_LEASED_V2_CLAIM);
      const pinG0 = await v2.pin([view], 60_000);
      assert.equal(pinG0.generations[view], g0.storageGenerationId);
      const g0RefBefore = await v2.readPinned(pinG0, view, storageKeyForLiveFact(ref0));
      assert.ok(g0RefBefore !== null && decodeStoredLiveFact<LiveRefStateFactDto>(g0RefBefore).target?.oid.startsWith('c000'));

      // 3. Historical backfill begins at G0 (stages historical commit h1 + stale ref main->c0)
      const h1 = makeCommitFact(clone.cloneId, '00f1', 'historical h1');
      const bHist = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000002',
        batchId: 'batch:0000000002',
        facts: [h1, ref0],
      });
      const rHist = await store.adapter.deliverBatch(scope, grant, bHist, token, {
        observationFrontier: { domains: { refs: '1' } },
      });

      // 4. Hot work begins at G0 and publishes G1 (advances ref main -> c1, frontier refs: '2')
      const c1 = makeCommitFact(clone.cloneId, 'c111', 'hot c1');
      const ref1 = makeRefFact(clone.cloneId, 'refs/heads/main', 'c111');
      const bHot = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000003',
        batchId: 'batch:0000000003',
        facts: [c1, ref1],
      });
      const rHot = await store.adapter.deliverBatch(scope, grant, bHot, token, {
        observationFrontier: { domains: { refs: '2' } },
      });
      const g1 = await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(bHot.generationId, bHot.scope, declaration, [rHot], nowMs + 10),
        token,
      );
      assert.equal(g1.status, 'published');
      assert.equal(g1.pointerVersion, 2);

      // Pin G1 as well before historical rebase runs
      const pinG1 = await v2.pin([view], 60_000);
      assert.equal(pinG1.generations[view], g1.storageGenerationId);

      // 5. Historical rebase against G1 succeeds and publishes G2 with h1 + G1's newer ref main->c1
      const histCompletion = makeCommittedCompletion(bHist.generationId, bHist.scope, declaration, [rHist], nowMs + 20);

      const rebasedOutcome = await store.adapter.completeGeneration(scope, grant, histCompletion, token, {
        allowRebase: true,
        // Rule 4.5: evicted closures are rebuilt or explicitly dropped, never silently dropped.
        rebuildEvicted: () => ({}),
      });
      assert.equal(rebasedOutcome.status, 'published');
      assert.equal(rebasedOutcome.pointerVersion, 3);

      // 6. Both pins (pinG0 AND pinG1) MUST remain completely intact, unmodified, and readable!
      assert.equal(pinG0.generations[view], g0.storageGenerationId);
      assert.equal(pinG1.generations[view], g1.storageGenerationId);
      assert.equal(await v2.readPinned(pinG0, view, storageKeyForLiveFact(ref0)), g0RefBefore);
      assert.equal(await v2.readPinned(pinG0, view, storageKeyForLiveFact(h1)), null);
      assert.equal(await v2.readPinned(pinG0, view, storageKeyForLiveFact(c1)), null);

      const g1RefAfter = await v2.readPinned(pinG1, view, storageKeyForLiveFact(ref1));
      assert.ok(g1RefAfter !== null && decodeStoredLiveFact<LiveRefStateFactDto>(g1RefAfter).target?.oid.startsWith('c111'));
      assert.equal(await v2.readPinned(pinG1, view, storageKeyForLiveFact(h1)), null);

      // Current published G2 has c0, c1, h1 AND keeps G1's newer ref main->c1 (NOT stale c000!)
      const currentRef = await store.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(ref1));
      assert.ok(currentRef !== null && decodeStoredLiveFact<LiveRefStateFactDto>(currentRef).target?.oid.startsWith('c111'));
      const currentH1 = await store.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(h1));
      assert.ok(currentH1 !== null && Buffer.from(decodeStoredLiveFact<LiveCommitFactDto>(currentH1).message).toString('utf8') === 'historical h1');

      await v2.release(pinG0);
      await v2.release(pinG1);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('hot work published as G1 rejects a historical publication staged against G0 and the rebase keeps the G1 observations', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-race-'));
    const path = join(dir, 'live-race.db');
    const scope = { tenantId: 'tenant-race', workspaceId: 'ws-race' };
    const grant = grantFor({
      token: 'g-live-race',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T04:10:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone } = makeDeclarationFixture(scope.tenantId, 'repo-race');

    const store = openLiveSqliteStore({ path, incarnation: 'live-race-inc-1', cursorSecret: 's-race', now: clock });
    try {
      store.declarations.register(scope, declaration);
      const { token } = await store.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });
      const view = committedViewName(clone.cloneId);

      // Publish G0
      const c0 = makeCommitFact(clone.cloneId, '0000', 'g0 commit');
      const ref0 = makeRefFact(clone.cloneId, 'refs/heads/main', '0000');
      const b0 = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000010',
        batchId: 'batch:0000000010',
        facts: [c0, ref0],
      });
      const r0 = await store.adapter.deliverBatch(scope, grant, b0, token, {
        observationFrontier: { domains: { refs: '1' } },
      });
      await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(b0.generationId, b0.scope, declaration, [r0], nowMs),
        token,
      );

      // Historical work begins against G0 (adds historical commit + older ref value)
      const histCommit = makeCommitFact(clone.cloneId, '0099', 'old ancestor 99');
      const staleRef = makeRefFact(clone.cloneId, 'refs/heads/main', '0000');
      const bHist = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000011',
        batchId: 'batch:0000000011',
        facts: [histCommit, staleRef],
      });
      const rHist = await store.adapter.deliverBatch(scope, grant, bHist, token, {
        observationFrontier: { domains: { refs: '1' } },
      });

      // Hot work publishes G1 advancing refs/heads/main -> hot1 and frontier refs: '2'
      const hotCommit = makeCommitFact(clone.cloneId, '0100', 'hot commit 100');
      const hotRef = makeRefFact(clone.cloneId, 'refs/heads/main', '0100');
      const bHot = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000012',
        batchId: 'batch:0000000012',
        facts: [hotCommit, hotRef],
      });
      const rHot = await store.adapter.deliverBatch(scope, grant, bHot, token, {
        observationFrontier: { domains: { refs: '2' } },
      });
      const g1 = await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(bHot.generationId, bHot.scope, declaration, [rHot], nowMs + 10),
        token,
      );
      assert.equal(g1.status, 'published');

      // Direct publication of historical work without rebase MUST fail with cas-conflict!
      const histCompletion = makeCommittedCompletion(bHist.generationId, bHist.scope, declaration, [rHist], nowMs + 20);

      await expectCode(
        () => store.adapter.completeGeneration(scope, grant, histCompletion, token, { allowRebase: false }),
        'cas-conflict',
        'historical publication staged against G0 rejected after hot G1 published',
      );

      // Now execute explicit bounded rebase (Rule 2.5):
      // drops stale ref observation from historical batch, preserves G1's newer ref observation,
      // and publishes historical commit alongside G1!
      const rebaseOutcome = await store.adapter.rebaseGeneration(
        scope,
        grant,
        {
          producerGenerationId: bHist.generationId,
          view: 'committed',
          cloneId: clone.cloneId,
          completionMessage: histCompletion,
          // Rule 4.5: the stale observation is dropped by an explicit rebuild decision (empty plan).
          rebuildEvicted: () => ({}),
        },
        token,
      );
      assert.equal(rebaseOutcome.status, 'published');
      assert.ok(rebaseOutcome.droppedRecords.includes(storageKeyForLiveFact(staleRef)));

      const finalRef = await store.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(hotRef));
      assert.ok(finalRef !== null && decodeStoredLiveFact<LiveRefStateFactDto>(finalRef).target?.oid.startsWith('0100'), 'G1 newer ref observation MUST be preserved after rebase');
      const finalHist = await store.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(histCommit));
      assert.ok(
        finalHist !== null && Buffer.from(decodeStoredLiveFact<LiveCommitFactDto>(finalHist).message).toString('utf8') === 'old ancestor 99',
        'historical commit survived rebase',
      );

      // Rule 2.5 idempotent retry on already-published rebase returns committed receipt without re-publishing
      const retryOutcome = await store.adapter.rebaseGeneration(
        scope,
        grant,
        {
          producerGenerationId: bHist.generationId,
          view: 'committed',
          cloneId: clone.cloneId,
          completionMessage: histCompletion,
        },
        token,
      );
      assert.equal(retryOutcome.status, 'published');
      assert.equal(retryOutcome.storageGenerationId, rebaseOutcome.storageGenerationId);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('tombstone non-resurrection and budget exhaustion abort followed by fresh begin', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-q1a-'));
    const path = join(dir, 'live-q1a.db');
    const scope = { tenantId: 'tenant-q1a', workspaceId: 'ws-q1a' };
    const grant = grantFor({
      token: 'g-live-q1a',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T04:20:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone } = makeDeclarationFixture(scope.tenantId, 'repo-q1a');

    const store = openLiveSqliteStore({ path, incarnation: 'live-q1a-inc-1', cursorSecret: 's-q1a', now: clock });
    try {
      store.declarations.register(scope, declaration);
      const { token } = await store.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });
      const view = committedViewName(clone.cloneId);

      // Publish G0 with refs/heads/ephemeral -> c0
      const refEph = makeRefFact(clone.cloneId, 'refs/heads/ephemeral', 'e000');
      const b0 = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000020',
        batchId: 'batch:0000000020',
        facts: [refEph],
      });
      const r0 = await store.adapter.deliverBatch(scope, grant, b0, token, {
        observationFrontier: { domains: { refs: '1' } },
      });
      await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(b0.generationId, b0.scope, declaration, [r0], nowMs),
        token,
      );
      assert.ok((await store.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(refEph))) !== null);

      // Historical batch stages against G0 containing the old ref
      const cOld = makeCommitFact(clone.cloneId, '0077', 'commit 77');
      const bHist = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000021',
        batchId: 'batch:0000000021',
        facts: [cOld, refEph],
      });
      const rHist = await store.adapter.deliverBatch(scope, grant, bHist, token, {
        observationFrontier: { domains: { refs: '1' } },
      });

      // Hot work deletes refs/heads/ephemeral as a Q1-A tombstone (target: null, deletedAt !== null) in G1
      const refDeleted: LiveRefStateFactDto = toTrackedRefFact(clone.cloneId, 'sha1', {
        refName: 'refs/heads/ephemeral',
        kind: 'local-branch',
        oid: null,
        generation: 2,
        activity: null,
        deletedAt: nowMs + 5,
        lastObservedAt: nowMs + 5,
      });
      const bDel = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000022',
        batchId: 'batch:0000000022',
        facts: [refDeleted],
      });
      const rDel = await store.adapter.deliverBatch(scope, grant, bDel, token, {
        observationFrontier: { domains: { refs: '2' } },
      });
      await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(bDel.generationId, bDel.scope, declaration, [rDel], nowMs + 10),
        token,
      );
      assert.equal(await store.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(refEph)), null);

      // Rebase historical batch over G1: MUST NOT resurrect the tombstoned ref!
      const histCompletion = makeCommittedCompletion(bHist.generationId, bHist.scope, declaration, [rHist], nowMs + 20);

      const rebased = await store.adapter.completeGeneration(scope, grant, histCompletion, token, {
        allowRebase: true,
        // Rule 4.5: the stale ref observation is dropped by an explicit rebuild decision (empty plan).
        rebuildEvicted: () => ({}),
      });
      assert.equal(rebased.status, 'published');
      assert.equal(
        await store.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(refEph)),
        null,
        'tombstoned ref MUST NOT be resurrected by historical rebase',
      );
      assert.ok((await store.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(cOld))) !== null);

      // Budget exhaustion -> abort -> fresh begin with same producerGenerationId succeeds (Rule 2.5)
      const cBudget = makeCommitFact(clone.cloneId, '0088', 'commit 88');
      const bBudget = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000030',
        batchId: 'batch:0000000030',
        facts: [cBudget],
      });
      const rBudget = await store.adapter.deliverBatch(scope, grant, bBudget, token);
      // Advance view so rebase has to examine rows
      const cAdv = makeCommitFact(clone.cloneId, '0089', 'commit 89');
      const bAdv = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000031',
        batchId: 'batch:0000000031',
        facts: [cAdv],
      });
      const rAdv = await store.adapter.deliverBatch(scope, grant, bAdv, token);
      await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(bAdv.generationId, bAdv.scope, declaration, [rAdv], nowMs + 30),
        token,
      );

      const budgetCompletion = makeCommittedCompletion(bBudget.generationId, bBudget.scope, declaration, [rBudget], nowMs + 40);
      await expectCode(
        () =>
          store.adapter.rebaseGeneration(
            scope,
            grant,
            {
              producerGenerationId: bBudget.generationId,
              view: 'committed',
              cloneId: clone.cloneId,
              completionMessage: budgetCompletion,
              workBudget: { maxExaminedBytes: 1 },
            },
            token,
          ),
        'capacity-exceeded',
        'tiny rebase workBudget fails cleanly with capacity-exceeded',
      );

      // Explicitly abort the exhausted lineage -> binding released -> fresh begin succeeds!
      const abortOutcome = await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(bBudget.generationId, bBudget.scope, declaration, [rBudget], nowMs + 50, 'aborted', 'rebase-budget-exhausted'),
        token,
      );
      assert.equal(abortOutcome.status, 'aborted');
      assert.equal(abortOutcome.published, false);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('Finding 5 RED: AMEND-L3A Rule 2.5 recovery — fresh observation/begin/publish after abort under same producer ID, denied abort, subsequent CAS conflict, and uncertain publication recovery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-f5-recovery-'));
    const path = join(dir, 'live-f5.db');
    const scope = { tenantId: 'tenant-f5', workspaceId: 'ws-f5' };
    const grant = grantFor({
      token: 'g-live-f5',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T04:40:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone } = makeDeclarationFixture(scope.tenantId, 'repo-f5');
    const view = committedViewName(clone.cloneId);

    const store = openLiveSqliteStore({ path, incarnation: 'live-f5-inc-1', cursorSecret: 's-f5', now: clock });
    try {
      store.declarations.register(scope, declaration);
      const { token } = await store.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });

      // 1. Budget-exhaustion abort MUST release stored session so fresh observation -> begin -> deliver -> publish succeeds under EXACT SAME producerGenerationId!
      const sameProdId = 'gen:0000000501';
      const bFirst = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: sameProdId,
        batchId: 'batch:f5-attempt1',
        facts: [makeCommitFact(clone.cloneId, '5001', 'first attempt')],
      });
      const rFirst = await store.adapter.deliverBatch(scope, grant, bFirst, token);
      const aborted = await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(sameProdId, bFirst.scope, declaration, [rFirst], nowMs + 1, 'aborted', 'rebase-budget-exhausted'),
        token,
      );
      assert.equal(aborted.status, 'aborted');

      // Fresh observation -> begin -> deliver -> publish under the EXACT SAME producerGenerationId!
      const cFresh = makeCommitFact(clone.cloneId, '5002', 'fresh attempt after abort');
      const bFresh = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: sameProdId,
        batchId: 'batch:f5-attempt2',
        facts: [cFresh],
      });
      const rFresh = await store.adapter.deliverBatch(scope, grant, bFresh, token);
      const pubFresh = await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(sameProdId, bFresh.scope, declaration, [rFresh], nowMs + 2),
        token,
      );
      assert.equal(pubFresh.status, 'published');
      assert.ok(await store.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(cFresh)));
      assert.equal(await store.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(bFirst.facts[0]!)), null);

      // 2. Denied abort MUST NOT clear stored session (renewed credential still recovers & publishes!)
      const { token: tok2 } = await store.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });
      const bDeniedAbort = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000502',
        batchId: 'batch:f5-denied-abort',
        facts: [makeCommitFact(clone.cloneId, '5003', 'must survive denied abort')],
      });
      const rDeniedAbort = await store.adapter.deliverBatch(scope, grant, bDeniedAbort, tok2);
      const handleBeforeDeniedAbort = store.adapter.generationHandleForProducer(scope, bDeniedAbort.generationId);
      assert.ok(handleBeforeDeniedAbort);
      store.revokeFencingToken(scope, tok2);
      await expectCode(
        () =>
          store.adapter.completeGeneration(
            scope,
            grant,
            makeCommittedCompletion(bDeniedAbort.generationId, bDeniedAbort.scope, declaration, [rDeniedAbort], nowMs + 3, 'aborted', 'caller-cancel'),
            tok2,
          ),
        'denied',
        'abort with revoked fence must be denied',
      );
      assert.equal(
        store.adapter.generationHandleForProducer(scope, bDeniedAbort.generationId)?.generation,
        handleBeforeDeniedAbort.generation,
        'denied abort must not clear stored session',
      );
      // Renew fence and publish the still-live lineage cleanly
      const { token: tok2Renewed } = await store.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });
      const pubAfterDeniedAbort = await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(bDeniedAbort.generationId, bDeniedAbort.scope, declaration, [rDeniedAbort], nowMs + 4),
        tok2Renewed,
        { allowRebase: true },
      );
      assert.equal(pubAfterDeniedAbort.status, 'published');

      // 3. Subsequent CAS conflict during rebase (multi-hop CAS: G1 conflicts, then G2 commits mid-rebase -> second rebase step publishes cleanly!)
      const cMulti = makeCommitFact(clone.cloneId, '5004', 'multi-hop rebase commit');
      const bMulti = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000503',
        batchId: 'batch:f5-multi-cas',
        facts: [cMulti],
      });
      const rMulti = await store.adapter.deliverBatch(scope, grant, bMulti, tok2Renewed);

      // Advance view with G1
      const cG1 = makeCommitFact(clone.cloneId, '5005', 'concurrent G1');
      const bG1 = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000504',
        batchId: 'batch:f5-g1',
        facts: [cG1],
      });
      const rG1 = await store.adapter.deliverBatch(scope, grant, bG1, tok2Renewed);
      await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(bG1.generationId, bG1.scope, declaration, [rG1], nowMs + 5),
        tok2Renewed,
      );

      // Inject a SECOND concurrent publish (G2) right after rebase step 1 (before step 1 publishes)!
      let injectedG2 = false;
      const cG2 = makeCommitFact(clone.cloneId, '5006', 'concurrent G2 mid-rebase');
      const pubMulti = await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(bMulti.generationId, bMulti.scope, declaration, [rMulti], nowMs + 6),
        tok2Renewed,
        {
          allowRebase: true,
          // Rule 4.5: evicted derived index records are dropped by an explicit rebuild decision.
          rebuildEvicted: () => ({}),
          onRebasedBeforePublish: async () => {
            if (injectedG2) return;
            injectedG2 = true;
            // Directly advance view with a concurrent G2 generation via kernel
            const bound = store.kernel.bindNew(grant) as unknown as ScopedRuntime;
            const gPort = bound.generationsExact(LIVE_LEASED_V2_CLAIM.profile === 'leased-snapshots-v2' ? (await import('../src/live/index.js')).LIVE_GENERATIONS_V1_CLAIM : (await import('../src/live/index.js')).LIVE_GENERATIONS_V1_CLAIM);
            const wf = { fenceId: tok2Renewed.tokenId, epoch: String(tok2Renewed.epoch) };
            const h2 = await gPort.begin(view, { producerGenerationId: 'gen:0000000505' }, { fence: wf });
            await gPort.stage(h2, { records: { [storageKeyForLiveFact(cG2)]: encodeStoredLiveFact(bG1.scope, cG2) } }, { fence: wf });
            await gPort.sealStep(h2, 100, { fence: wf });
            await gPort.publish(h2, { metadata: '{"concurrent":"G2"}' }, { fence: wf });
          },
        } as unknown as Record<string, unknown>,
      );
      assert.equal(injectedG2, true);
      assert.equal(pubMulti.status, 'published');
      assert.ok(await store.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(cMulti)));
      assert.ok(await store.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(cG1)));
      assert.ok(await store.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(cG2)));

      // 4. Uncertain publication outcome (commit succeeded in SQLite, response lost before session recorded publishedOutcome) -> retry recovers committed receipt without re-publishing!
      const cUncertain = makeCommitFact(clone.cloneId, '5007', 'uncertain commit');
      const bUncertain = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000506',
        batchId: 'batch:f5-uncertain',
        facts: [cUncertain],
      });
      const rUncertain = await store.adapter.deliverBatch(scope, grant, bUncertain, tok2Renewed);
      const compUncertain = makeCommittedCompletion(bUncertain.generationId, bUncertain.scope, declaration, [rUncertain], nowMs + 7);
      await expectCode(
        () =>
          store.adapter.completeGeneration(scope, grant, compUncertain, tok2Renewed, {
            injectUncertainPublishAfterCommit: true,
          } as unknown as Record<string, unknown>),
        'unavailable',
        'injected uncertain publish throws unavailable after commit',
      );
      const ptrAfterUncertain = await store.adapter.viewPointer(scope, grant, view);
      assert.ok(ptrAfterUncertain.generation !== null);

      // Recovery retry MUST confirm already-published generation & receipt without throwing or re-publishing!
      const recovered = await store.adapter.completeGeneration(scope, grant, compUncertain, tok2Renewed);
      assert.equal(recovered.status, 'published');
      if (recovered.status === 'published') {
        assert.equal(recovered.storageGenerationId, ptrAfterUncertain.generation);
        assert.equal(recovered.pointerVersion, ptrAfterUncertain.version);
        assert.ok(recovered.publicationReceiptId.length > 0);
      }
      assert.equal((await store.adapter.viewPointer(scope, grant, view)).version, ptrAfterUncertain.version);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('Finding 6 RED: real indexed memberships/projections/relationships with homogeneous stamps, real relation repair, and Rule 4.5 rebuild-or-abort', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-f6-indexed-'));
    const path = join(dir, 'live-f6.db');
    const scope = { tenantId: 'tenant-f6', workspaceId: 'ws-f6' };
    const grant = grantFor({
      token: 'g-live-f6',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T04:50:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone } = makeDeclarationFixture(scope.tenantId, 'repo-f6');
    const view = committedViewName(clone.cloneId);

    const store = openLiveSqliteStore({ path, incarnation: 'live-f6-inc-1', cursorSecret: 's-f6', now: clock });
    try {
      store.declarations.register(scope, declaration);
      const { token } = await store.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });

      // 1. Deliver commit (with parent) + changedFile + tracked ref + code-relation -> must stage REAL memberships, projections, relationships!
      const parentOid = '1'.repeat(40);
      const childOid = '2'.repeat(40);
      const { commit, changedFiles } = toCommitAndChangedFileFacts({
        cloneId: clone.cloneId,
        algorithm: 'sha1',
        oid: childOid,
        tree: '3'.repeat(40),
        parents: [parentOid],
        author: { name: 'Ada', email: 'ada@example.com', unixSeconds: 1700000100, offsetMinutes: 0 },
        committer: { name: 'Ada', email: 'ada@example.com', unixSeconds: 1700000100, offsetMinutes: 0 },
        subject: 'indexed commit',
        message: new Uint8Array(Buffer.from('indexed commit', 'utf8')),
        parentDiffs: [
          {
            parentIndex: 0,
            files: [
              {
                path: new Uint8Array(Buffer.from('src/app.ts', 'utf8')),
                previousPath: null,
                status: 'M',
                statusScore: null,
                oldMode: '100644',
                newMode: '100644',
                oldOid: '4'.repeat(40),
                newOid: '5'.repeat(40),
                added: 5,
                deleted: 1,
              },
            ],
          },
        ],
        extractorVersion: 'git-stream/1',
        policyVersion: LIVE_POLICY_VERSION,
      });
      const refMain = makeRefFact(clone.cloneId, 'refs/heads/main', '2'.repeat(40));
      const codeRel: CodeRelationFactDto = {
        kind: 'code-relation',
        schemaVersion: 1,
        cloneId: clone.cloneId,
        relationId: 'rel:calls:fnA->fnB',
        role: 'calls',
        source: {
          symbolId: 'sym:fnA',
          slot: 'slot:fnA',
          path: new Uint8Array(Buffer.from('src/app.ts', 'utf8')),
          tree: { algorithm: 'sha1', oid: '3'.repeat(40) },
        },
        target: {
          symbolId: 'sym:fnB',
          slot: 'slot:fnB',
          path: new Uint8Array(Buffer.from('src/lib.ts', 'utf8')),
          tree: { algorithm: 'sha1', oid: '3'.repeat(40) },
        },
        external: false,
        extractorVersion: 'l5/1',
        resolverVersion: 'l5-res/1',
        policyVersion: LIVE_POLICY_VERSION,
      };

      const bIdx = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000601',
        batchId: 'batch:f6-indexed',
        facts: [commit, ...changedFiles, refMain, codeRel],
      });
      const rIdx = await store.adapter.deliverBatch(scope, grant, bIdx, token, {
        observationFrontier: { domains: { refs: '1' } },
      });
      const pubIdx = await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(bIdx.generationId, bIdx.scope, declaration, [rIdx], nowMs + 1),
        token,
      );
      assert.equal(pubIdx.status, 'published');

      const commitKey = storageKeyForLiveFact(commit);
      const fileKey = storageKeyForLiveFact(changedFiles[0]!);
      const refKey = storageKeyForLiveFact(refMain);
      const commitSuffix = commitKey.slice('commit:'.length);
      const fileSuffix = fileKey.slice('file:'.length);
      const refSuffix = refKey.slice('ref:'.length);

      // Verify REAL indexed projections, memberships, and relationships were published!
      const adapterAny = store.adapter as unknown as {
        readCurrentProjection?: (s: typeof scope, g: typeof grant, v: string, k: string) => Promise<string | null>;
        readCurrentMemberships?: (s: typeof scope, g: typeof grant, v: string) => Promise<Record<string, boolean>>;
        readCurrentRelationships?: (s: typeof scope, g: typeof grant, v: string) => Promise<readonly { relation: string; from: string; to: string }[]>;
      };
      assert.equal(typeof adapterAny.readCurrentProjection, 'function', 'adapter must expose readCurrentProjection');
      assert.equal(typeof adapterAny.readCurrentMemberships, 'function', 'adapter must expose readCurrentMemberships');
      assert.equal(typeof adapterAny.readCurrentRelationships, 'function', 'adapter must expose readCurrentRelationships');

      assert.ok(await adapterAny.readCurrentProjection!(scope, grant, view, `p:commit:${commitSuffix}`), 'commit projection must exist');
      assert.ok(await adapterAny.readCurrentProjection!(scope, grant, view, `p:file:${fileSuffix}`), 'file projection must exist');
      assert.ok(await adapterAny.readCurrentProjection!(scope, grant, view, `p:ref:${refSuffix}`), 'ref projection must exist');

      const mems = await adapterAny.readCurrentMemberships!(scope, grant, view);
      assert.equal(mems[`m:commit:${commitSuffix}`], true);
      assert.equal(mems[`m:file:${fileSuffix}`], true);
      assert.equal(mems[`m:ref:${refSuffix}`], true);

      const rels = await adapterAny.readCurrentRelationships!(scope, grant, view);
      assert.ok(
        rels.some((r) => r.relation === 'parent' && r.from === commitKey && r.to === `commit:sha1:${parentOid}`),
        'parent relationship must be indexed',
      );
      assert.ok(
        rels.some((r) => r.relation === 'touches' && r.from === commitKey && r.to === fileKey),
        'touches relationship must be indexed',
      );
      assert.ok(
        rels.some((r) => r.relation === 'code-rel' && r.from === 'sym:fnA' && r.to === 'sym:fnB'),
        'code-rel relationship must be indexed',
      );
      assert.ok(
        rels.some((r) => r.relation === 'points-to' && r.from === refKey && r.to === `commit:sha1:${childOid}`),
        'points-to relationship must be indexed',
      );

      // 2. repairRelations MUST actually apply relationship changes to the generation view & forbid removing immutable-canonical relations!
      await store.adapter.repairRelations(
        scope,
        grant,
        {
          repairId: 'repair:add-code-rel',
          view,
          changes: [{ kind: 'add', relation: 'code-rel', from: 'sym:fnB', to: 'sym:fnC' }],
        },
        token,
      );
      const relsAfterAdd = await adapterAny.readCurrentRelationships!(scope, grant, view);
      assert.ok(
        relsAfterAdd.some((r) => r.relation === 'code-rel' && r.from === 'sym:fnB' && r.to === 'sym:fnC'),
        'repairRelations add must actually mutate published relationships',
      );

      await expectCode(
        () =>
          store.adapter.repairRelations(
            scope,
            grant,
            {
              repairId: 'repair:illegal-remove-immutable',
              view,
              changes: [{ kind: 'remove', relation: 'code-rel', from: 'sym:fnB', to: 'sym:fnC' }],
            },
            token,
          ),
        'invalid-command',
        'removing immutable-canonical relationship must be rejected',
      );

      // 3. Rule 4.5 rebuild-or-abort on evicted closures during rebase!
      const refFeatV1 = makeRefFact(clone.cloneId, 'refs/heads/feature', '6'.repeat(40));
      const cFeat = makeCommitFact(clone.cloneId, '6001', 'feature commit');
      const bAbortCase = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000602',
        batchId: 'batch:f6-rule45-abort',
        facts: [cFeat, refFeatV1],
      });
      const rAbortCase = await store.adapter.deliverBatch(scope, grant, bAbortCase, token, {
        observationFrontier: { domains: { refs: '2' } },
      });

      // Hot G1 updates refs/heads/feature at frontier '3'
      const refFeatV2 = makeRefFact(clone.cloneId, 'refs/heads/feature', '7'.repeat(40));
      const bHotFeat = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000603',
        batchId: 'batch:f6-hot-feat',
        facts: [refFeatV2],
      });
      const rHotFeat = await store.adapter.deliverBatch(scope, grant, bHotFeat, token, {
        observationFrontier: { domains: { refs: '3' } },
      });
      await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(bHotFeat.generationId, bHotFeat.scope, declaration, [rHotFeat], nowMs + 2),
        token,
      );

      // Rule 4.5(a): when caller cannot prove a safe rebuild (rebuildEvicted returns null), MUST abort & release lineage!
      const abortMessage45 = makeCommittedCompletion(
        bAbortCase.generationId,
        bAbortCase.scope,
        declaration,
        [rAbortCase],
        nowMs + 3,
      );
      const abortOptions45 = {
        allowRebase: true,
        rebuildEvicted: () => null,
      } as unknown as Record<string, unknown>;
      const abortRule45 = await store.adapter.completeGeneration(scope, grant, abortMessage45, token, abortOptions45);
      assert.equal(abortRule45.status, 'aborted', 'Rule 4.5 must abort when safe rebuild cannot be proven');
      assert.equal(store.adapter.generationHandleForProducer(scope, bAbortCase.generationId), null, 'Rule 4.5 abort must release session');
      // Finding 13 residual: replaying the Rule 4.5 aborted completion returns the durable aborted
      // outcome instead of degrading into unknown-producer (the session was released by the abort).
      const abortReplay45 = await store.adapter.completeGeneration(scope, grant, abortMessage45, token, abortOptions45);
      assert.equal(abortReplay45.status, 'aborted', 'Rule 4.5 abort replay must return the durable aborted outcome');
      assert.equal(abortReplay45.published, false);

      // Rule 4.5(b): rebuild from new base + fresh observations with fresh stamps >= current publishes rebuilt record, membership, projection & relationship!
      const bRebuild = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000604',
        batchId: 'batch:f6-rule45-rebuild',
        facts: [makeCommitFact(clone.cloneId, '6002', 'rebuilt commit'), refFeatV1],
      });
      const rRebuild = await store.adapter.deliverBatch(scope, grant, bRebuild, token, {
        observationFrontier: { domains: { refs: '3' } },
      });

      // Hot G2 tombstones refs/heads/feature at frontier '4' (m:ref = false vs staged true -> evicts full record + membership + projection closure!)
      const refFeatTombstone: LiveRefStateFactDto = toTrackedRefFact(clone.cloneId, 'sha1', {
        refName: 'refs/heads/feature',
        kind: 'local-branch',
        oid: null,
        generation: 4,
        activity: null,
        deletedAt: nowMs + 4,
        lastObservedAt: nowMs + 4,
      });
      const bHotFeat2 = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000605',
        batchId: 'batch:f6-hot-feat2',
        facts: [refFeatTombstone],
      });
      const rHotFeat2 = await store.adapter.deliverBatch(scope, grant, bHotFeat2, token, {
        observationFrontier: { domains: { refs: '4' } },
      });
      await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(bHotFeat2.generationId, bHotFeat2.scope, declaration, [rHotFeat2], nowMs + 4),
        token,
      );

      const refFeatFresh = makeRefFact(clone.cloneId, 'refs/heads/feature', '9'.repeat(40));
      const featKey = storageKeyForLiveFact(refFeatFresh);
      const featSuffix = featKey.slice('ref:'.length);
      let sawEvictedClosure = false;
      const pubRebuilt = await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(bRebuild.generationId, bRebuild.scope, declaration, [rRebuild], nowMs + 5),
        token,
        {
          allowRebase: true,
          rebuildEvicted: async (ctx: {
            droppedRecords: readonly string[];
            droppedMemberships: readonly string[];
            droppedProjections: readonly string[];
          }) => {
            sawEvictedClosure =
              ctx.droppedRecords.includes(featKey) &&
              ctx.droppedMemberships.includes(`m:ref:${featSuffix}`) &&
              ctx.droppedProjections.includes(`p:ref:${featSuffix}`);
            return {
              records: { [featKey]: encodeStoredLiveFact(bRebuild.scope, refFeatFresh) },
              memberships: { [`m:ref:${featSuffix}`]: true },
              projections: {
                [`p:ref:${featSuffix}`]: JSON.stringify({
                  refName: refFeatFresh.refName,
                  kind: refFeatFresh.refKind,
                  target: refFeatFresh.target,
                }),
              },
              relationships: [
                {
                  kind: 'add',
                  relation: 'points-to',
                  from: featKey,
                  to: `commit:sha1:${'9'.repeat(40)}`,
                },
              ],
              observationFrontier: { domains: { refs: '5' } },
            };
          },
        } as unknown as Record<string, unknown>,
      );
      assert.equal(sawEvictedClosure, true, 'Rule 4.5 callback must observe evicted record, membership, and projection');
      assert.equal(pubRebuilt.status, 'published');
      const rebuiltProj = await adapterAny.readCurrentProjection!(scope, grant, view, `p:ref:${featSuffix}`);
      assert.ok(rebuiltProj?.includes('9'.repeat(40)), 'rebuilt projection must reflect fresh observation');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('Finding 13 RED: an aborted lineage accepts the identical batch again into the fresh generation, and an aborted completion replay stays idempotent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-f13-abort-redeliver-'));
    const path = join(dir, 'live-f13.db');
    const scope = { tenantId: 'tenant-f13', workspaceId: 'ws-f13' };
    const grant = grantFor({
      token: 'g-live-f13',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T10:20:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone } = makeDeclarationFixture(scope.tenantId, 'repo-f13');
    const view = committedViewName(clone.cloneId);

    const store = openLiveSqliteStore({ path, incarnation: 'live-f13-inc-1', cursorSecret: 's-f13', now: clock });
    try {
      store.declarations.register(scope, declaration);
      const { token } = await store.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });

      // 1. Abort a lineage that already committed a durable batch receipt
      const producerId = 'gen:0000000701';
      const fact = makeCommitFact(clone.cloneId, '7001', 'redelivered after abort');
      const batch = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: producerId,
        batchId: 'batch:f13-attempt1',
        facts: [fact],
      });
      const firstDelivery = await store.adapter.deliverBatch(scope, grant, batch, token);
      const aborted = await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(producerId, batch.scope, declaration, [firstDelivery], nowMs + 1, 'aborted', 'caller-cancel'),
        token,
      );
      assert.equal(aborted.status, 'aborted');
      assert.equal(store.adapter.generationHandleForProducer(scope, producerId), null, 'confirmed abort must release the stored session');

      // 2. Rule 2.5 fresh attempt: the EXACT same batch bytes under the same producer generation
      const redelivered = await store.adapter.deliverBatch(scope, grant, batch, token);
      assert.equal(redelivered.receiptId, firstDelivery.receiptId, 'durable receipt identity is preserved across the restart');
      assert.equal(redelivered.batchDigest, firstDelivery.batchDigest);

      const republished = await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(producerId, batch.scope, declaration, [redelivered], nowMs + 2),
        token,
      );
      assert.equal(republished.status, 'published', 'the redelivered batch must stage and publish into the fresh lineage');
      const stored = await store.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(fact));
      assert.ok(stored !== null, 'the redelivered batch fact must be present in the published generation');

      // 3. Replaying a confirmed aborted completion returns the aborted outcome instead of unknown-producer
      const producerId2 = 'gen:0000000702';
      const batch2 = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: producerId2,
        batchId: 'batch:f13-attempt2',
        facts: [makeCommitFact(clone.cloneId, '7002', 'aborted replay')],
      });
      const delivery2 = await store.adapter.deliverBatch(scope, grant, batch2, token);
      const abortMessage = makeCommittedCompletion(
        producerId2,
        batch2.scope,
        declaration,
        [delivery2],
        nowMs + 3,
        'aborted',
        'caller-cancel',
      );
      const aborted2 = await store.adapter.completeGeneration(scope, grant, abortMessage, token);
      assert.equal(aborted2.status, 'aborted');
      const replay = await store.adapter.completeGeneration(scope, grant, abortMessage, token);
      assert.equal(replay.status, 'aborted', 'aborted completion replay must return the aborted outcome, not unknown-producer');
      assert.equal(replay.published, false);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('Finding 14 RED: Rule 4.5 aborts and releases when a rebase evicts closures and no rebuild callback is supplied', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-f14-rule45-default-'));
    const path = join(dir, 'live-f14.db');
    const scope = { tenantId: 'tenant-f14', workspaceId: 'ws-f14' };
    const grant = grantFor({
      token: 'g-live-f14',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T10:40:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone } = makeDeclarationFixture(scope.tenantId, 'repo-f14');
    const view = committedViewName(clone.cloneId);

    const store = openLiveSqliteStore({ path, incarnation: 'live-f14-inc-1', cursorSecret: 's-f14', now: clock });
    try {
      store.declarations.register(scope, declaration);
      const { token } = await store.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });

      // G0: base observation of refs/heads/main at frontier refs:1
      const refBase = makeRefFact(clone.cloneId, 'refs/heads/main', '0000');
      const bBase = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000801',
        batchId: 'batch:f14-base',
        facts: [makeCommitFact(clone.cloneId, '0000', 'rule 4.5 base commit'), refBase],
      });
      const rBase = await store.adapter.deliverBatch(scope, grant, bBase, token, {
        observationFrontier: { domains: { refs: '1' } },
      });
      await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion('gen:0000000801', bBase.scope, declaration, [rBase], nowMs),
        token,
      );

      // Historical batch staged against G0 with the same, now superseded, ref observation
      const histCommit = makeCommitFact(clone.cloneId, '0099', 'rule 4.5 evicted history');
      const bHist = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000802',
        batchId: 'batch:f14-historical',
        facts: [histCommit, makeRefFact(clone.cloneId, 'refs/heads/main', '0000')],
      });
      const rHist = await store.adapter.deliverBatch(scope, grant, bHist, token, {
        observationFrontier: { domains: { refs: '1' } },
      });

      // Hot G1 advances refs/heads/main at frontier refs:2, so the historical staged ref MUST be evicted
      const refHot = makeRefFact(clone.cloneId, 'refs/heads/main', '0100');
      const bHot = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000000803',
        batchId: 'batch:f14-hot',
        facts: [makeCommitFact(clone.cloneId, '0100', 'rule 4.5 hot commit'), refHot],
      });
      const rHot = await store.adapter.deliverBatch(scope, grant, bHot, token, {
        observationFrontier: { domains: { refs: '2' } },
      });
      const pubHot = await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion('gen:0000000803', bHot.scope, declaration, [rHot], nowMs + 1),
        token,
      );
      assert.equal(pubHot.status, 'published');

      // Rule 4.5 default: evicted closures and no rebuild callback MUST abort and release, never publish a silent drop
      const histMessage = makeCommittedCompletion('gen:0000000802', bHist.scope, declaration, [rHist], nowMs + 2);
      const outcome = await store.adapter.completeGeneration(scope, grant, histMessage, token, { allowRebase: true });
      assert.equal(outcome.status, 'aborted', 'Rule 4.5 must not publish an evicted closure without a rebuild decision');
      assert.equal(outcome.published, false);
      assert.equal(
        outcome.status === 'aborted' ? outcome.reason : null,
        'rule-4.5-evictions-require-rebuild',
        'the default Rule 4.5 abort must name the missing rebuild path',
      );
      assert.equal(
        store.adapter.generationHandleForProducer(scope, 'gen:0000000802'),
        null,
        'default Rule 4.5 abort must release the lineage',
      );

      // Finding 13 residual: replaying the default Rule 4.5 aborted completion returns the durable
      // aborted outcome instead of unknown-producer for the released lineage.
      const replay = await store.adapter.completeGeneration(scope, grant, histMessage, token, { allowRebase: true });
      assert.equal(replay.status, 'aborted', 'default Rule 4.5 abort replay must return the durable aborted outcome');
      assert.equal(replay.published, false);
      assert.equal(
        replay.status === 'aborted' ? replay.reason : null,
        'rule-4.5-evictions-require-rebuild',
        'the replayed default Rule 4.5 abort must keep its reason',
      );

      // The lossy generation published nothing: the newer hot observation survives untouched
      const refAfter = await store.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(refHot));
      assert.ok(refAfter !== null);
      assert.ok(decodeStoredLiveFact<LiveRefStateFactDto>(refAfter).target?.oid.startsWith('0100'));
      assert.equal(
        await store.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(histCommit)),
        null,
        'an aborted lossy rebase MUST NOT publish the evicted batch',
      );
      assert.equal(
        (await store.adapter.viewPointer(scope, grant, view)).version,
        pubHot.status === 'published' ? pubHot.pointerVersion : -1,
        'the aborted rebase must not advance the view pointer',
      );
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('Finding 13 RED: a retired successor releases the lineage and its completion replay stays a durable abort', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-f13-released-'));
    const path = join(dir, 'live-f13-rel.db');
    const scope = { tenantId: 'tenant-f13rel', workspaceId: 'ws-f13rel' };
    const grant = grantFor({
      token: 'g-live-f13rel',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T11:20:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone } = makeDeclarationFixture(scope.tenantId, 'repo-f13rel');
    const view = committedViewName(clone.cloneId);
    const producerId = 'gen:0000000901';
    const batchFor = (fact: LiveCommitFactDto, generationId: string, batchId: string) =>
      buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId,
        batchId,
        facts: [fact],
      });

    const store = openLiveSqliteStore({ path, incarnation: 'live-f13rel-inc-1', cursorSecret: 's-f13rel', now: clock });
    try {
      store.declarations.register(scope, declaration);
      const { token } = await store.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });
      const fence = { fenceId: token.tokenId, epoch: String(token.epoch) };

      // G0 baseline, then the lineage stages its batch against G0.
      const cBase = makeCommitFact(clone.cloneId, '9000', 'f13 released base');
      const bBase = batchFor(cBase, 'gen:0000000900', 'batch:f13rel-base');
      const rBase = await store.adapter.deliverBatch(scope, grant, bBase, token);
      await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion('gen:0000000900', bBase.scope, declaration, [rBase], nowMs),
        token,
      );
      const cStaged = makeCommitFact(clone.cloneId, '9001', 'f13 released staged');
      const bStaged = batchFor(cStaged, producerId, 'batch:f13rel-staged');
      const rStaged = await store.adapter.deliverBatch(scope, grant, bStaged, token);
      const message = makeCommittedCompletion(producerId, bStaged.scope, declaration, [rStaged], nowMs + 1);

      // A concurrent publication moves the view, so the staged publish must rebase.
      const cConcurrent = makeCommitFact(clone.cloneId, '9002', 'f13 released concurrent');
      const bConcurrent = batchFor(cConcurrent, 'gen:0000000902', 'batch:f13rel-concurrent');
      const rConcurrent = await store.adapter.deliverBatch(scope, grant, bConcurrent, token);
      const pubConcurrent = await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion('gen:0000000902', bConcurrent.scope, declaration, [rConcurrent], nowMs + 2),
        token,
      );
      assert.equal(pubConcurrent.status, 'published');

      // The rebase creates a successor and the producer dies before publishing it.
      await assert.rejects(
        () =>
          store.adapter.completeGeneration(scope, grant, message, token, {
            allowRebase: true,
            rebuildEvicted: () => ({}),
            onRebasedBeforePublish: () => {
              throw new Error('injected crash after rebase before publish');
            },
          } as unknown as Record<string, unknown>),
        /injected/i,
      );
      const successor = store.adapter.generationHandleForProducer(scope, producerId);
      assert.ok(successor !== null, 'the interrupted rebase must leave its successor handle in the session');

      // Retiring the lineage tip also releases its producer binding, so the storage can no longer
      // resume this lineage: the Rule 2.5 recovery inspection must read that as a released abort.
      const bound = store.kernel.bindNew(grant) as unknown as ScopedRuntime;
      await bound.generationsExact(LIVE_GENERATIONS_V1_CLAIM).abort(successor, { fence });

      const released = await store.adapter.completeGeneration(scope, grant, message, token);
      assert.equal(released.status, 'aborted', 'a released lineage MUST NOT resolve as a publication');
      assert.equal(released.published, false);
      assert.equal(released.status === 'aborted' ? released.reason : null, 'aborted-released');
      assert.equal(
        store.adapter.generationHandleForProducer(scope, producerId),
        null,
        'the released abort must clear the stored session',
      );

      // Finding 13 residual: the replay of a released completion returns the durable aborted
      // outcome instead of degrading into a lineage error.
      const replay = await store.adapter.completeGeneration(scope, grant, message, token);
      assert.equal(replay.status, 'aborted', 'the released abort replay must return the durable outcome');
      assert.equal(replay.published, false);
      assert.equal(replay.status === 'aborted' ? replay.reason : null, 'aborted-released');
      assert.ok(
        await store.adapter.readCurrentRecord(scope, grant, view, storageKeyForLiveFact(cConcurrent)),
        'the concurrent publication must stay current and untouched',
      );
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
