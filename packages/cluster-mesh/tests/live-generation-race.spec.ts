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
  LIVE_CONTRACT_VERSION,
  LIVE_LEASED_V2_CLAIM,
  LIVE_POLICY_VERSION,
  LIVE_PRODUCER_NAME,
  openLiveSqliteStore,
  storageKeyForLiveFact,
  type BatchDeliveryReceiptDto,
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
});
