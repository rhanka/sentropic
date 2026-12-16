// Row 20 (L3a-L2) — Bounded pinned readers over leased-snapshots-v2:
// 200 facts / 1 MiB page bounds, single pinned generation per cursor,
// multi-repository vector continuation, authenticated reopening (Q2 A),
// deterministic stale-boundary restart, and non-resyncing authorization denials.
// Plan/09 L3a-L2 named RED:
//   "a page is bounded to 200 facts and 1 MiB and its cursor pins one published generation"

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import {
  buildLiveFactBatch,
  buildLiveGenerationCompletionMessage,
  committedViewName,
  LIVE_CONTRACT_VERSION,
  LIVE_POLICY_VERSION,
  LIVE_PRODUCER_NAME,
  MAX_READER_PAGE_BYTES,
  MAX_READER_PAGE_FACTS,
  openLiveSqliteStore,
  type LiveCommitFactDto,
} from '../src/live/index.js';
import {
  deriveCloneIdentity,
  deriveDeclarationIdentity,
  deriveWorktreeIdentity,
  EXPLICIT_LIVE_CAPABILITY,
  INITIAL_DECLARATION_REVISION,
  type WorkspaceDeclarationDto,
} from '../src/live-storage/registration.js';
import { StorageDeniedError } from '../src/storage/errors.js';
import { grantFor } from './storage/authority-corpus.js';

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
    principal: 'principal-reader',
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

const makeCommitFact = (cloneId: string, idx: number, message: string): LiveCommitFactDto => {
  const hex = idx.toString(16).padStart(8, '0');
  return {
    kind: 'commit',
    schemaVersion: 1,
    cloneId,
    oid: { algorithm: 'sha1', value: hex.padEnd(40, 'a') },
    treeOid: { algorithm: 'sha1', value: (`f${hex}`).padEnd(40, 'b').slice(0, 40) },
    parents: [],
    authorName: 'ReaderTest',
    authorTimestamp: 1700001000 + idx,
    committerName: 'ReaderTest',
    committerTimestamp: 1700001000 + idx,
    message,
  };
};

describe('L3a-L2 bounded pinned readers', () => {
  // Plan/09 L3a-L2 named RED
  it('a page is bounded to 200 facts and 1 MiB and its cursor pins one published generation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-readers-'));
    const path = join(dir, 'live-readers.db');
    const scope = { tenantId: 'tenant-r1', workspaceId: 'ws-r1' };
    const grant = grantFor({
      token: 'g-live-r1',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T07:00:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone } = makeDeclarationFixture(scope.tenantId, 'repo-r1');

    assert.equal(MAX_READER_PAGE_FACTS, 200);
    assert.equal(MAX_READER_PAGE_BYTES, 1_048_576);

    const store = openLiveSqliteStore({ path, incarnation: 'live-r1-inc-1', cursorSecret: 's-r1', now: clock });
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

      // 1. Publish G1 with 250 commits (exceeds 200-fact page cap!)
      const g1Facts = Array.from({ length: 250 }, (_, i) => makeCommitFact(clone.cloneId, i + 1, `g1-commit-${i + 1}`));
      const b1 = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000002001',
        batchId: 'batch:0000002001',
        facts: g1Facts,
      });
      const r1 = await store.adapter.deliverBatch(scope, grant, b1, token);
      const g1 = await store.adapter.completeGeneration(
        scope,
        grant,
        buildLiveGenerationCompletionMessage({
          producerGenerationId: b1.generationId,
          policyVersion: LIVE_POLICY_VERSION,
          view: 'committed',
          scope: b1.scope,
          authorizingDeclaration: {
            declarationId: declaration.declarationId,
            cloneId: declaration.cloneId,
            worktreeId: declaration.worktreeId,
            declarationRevision: declaration.declarationRevision,
          },
          receipts: [r1],
          completionState: 'complete',
          completedAt: nowMs,
        }),
        token,
      );

      // Request page 1 asking for 500 facts (above 200 cap) -> MUST clamp to 200 facts & <= 1 MiB!
      const page1 = await store.readers.readPage(scope, grant, {
        views: [view],
        limitFacts: 500,
        limitBytes: 5_000_000,
        ttlMs: 60_000,
      });
      assert.equal(page1.outcome, 'page');
      assert.equal(page1.facts.length, 200);
      assert.ok(page1.encodedBytes <= MAX_READER_PAGE_BYTES);
      assert.equal(page1.generations[view], g1.storageGenerationId);
      assert.ok(page1.cursor !== null);

      // Publish G2 with 10 NEW commits while page 1 cursor is STILL open on G1!
      const g2Facts = Array.from({ length: 10 }, (_, i) =>
        makeCommitFact(clone.cloneId, 1000 + i, `g2-new-commit-${i}`),
      );
      const b2 = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000002002',
        batchId: 'batch:0000002002',
        facts: g2Facts,
      });
      const r2 = await store.adapter.deliverBatch(scope, grant, b2, token);
      const g2 = await store.adapter.completeGeneration(
        scope,
        grant,
        buildLiveGenerationCompletionMessage({
          producerGenerationId: b2.generationId,
          policyVersion: LIVE_POLICY_VERSION,
          view: 'committed',
          scope: b2.scope,
          authorizingDeclaration: {
            declarationId: declaration.declarationId,
            cloneId: declaration.cloneId,
            worktreeId: declaration.worktreeId,
            declarationRevision: declaration.declarationRevision,
          },
          receipts: [r2],
          completionState: 'complete',
          completedAt: nowMs + 10,
        }),
        token,
      );
      assert.notEqual(g2.storageGenerationId, g1.storageGenerationId);

      // Continue with page1.cursor -> MUST stay pinned to G1 (50 remaining facts, ZERO g2 facts mixed in!)
      const page2 = await store.readers.readPage(scope, grant, {
        views: [view],
        cursor: page1.cursor,
        limitFacts: 200,
        ttlMs: 60_000,
      });
      assert.equal(page2.outcome, 'page');
      assert.equal(page2.generations[view], g1.storageGenerationId);
      assert.equal(page2.facts.length, 50);
      assert.equal(page2.cursor, null);
      const allMsgs = [...page1.facts, ...page2.facts].map((f) => (f.fact as LiveCommitFactDto).message);
      assert.equal(allMsgs.length, 250);
      assert.ok(allMsgs.every((m) => m.startsWith('g1-commit-')), 'cursor traversal never mixes G2 facts into G1');

      // 2. Prove 1 MiB encoded-bytes ceiling independently of the 200-fact cap on a dedicated clone/view:
      // publish 20 commits each ~120 KiB (~2.4 MiB total, well below 200 facts)
      const largeFixture = makeDeclarationFixture(scope.tenantId, 'repo-r1-large');
      store.declarations.register(scope, largeFixture.declaration);
      const { token: largeToken } = await store.issueFencingToken({
        scope,
        declaration: largeFixture.declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });
      const largeView = committedViewName(largeFixture.clone.cloneId);
      const largeBody = 'L'.repeat(120_000);
      const largeFacts = Array.from({ length: 20 }, (_, i) =>
        makeCommitFact(largeFixture.clone.cloneId, 2000 + i, `large-${i}-${largeBody}`),
      );
      const b3 = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: largeFixture.clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000002003',
        batchId: 'batch:0000002003',
        facts: largeFacts,
      });
      const r3 = await store.adapter.deliverBatch(scope, grant, b3, largeToken);
      await store.adapter.completeGeneration(
        scope,
        grant,
        buildLiveGenerationCompletionMessage({
          producerGenerationId: b3.generationId,
          policyVersion: LIVE_POLICY_VERSION,
          view: 'committed',
          scope: b3.scope,
          authorizingDeclaration: {
            declarationId: largeFixture.declaration.declarationId,
            cloneId: largeFixture.declaration.cloneId,
            worktreeId: largeFixture.declaration.worktreeId,
            declarationRevision: largeFixture.declaration.declarationRevision,
          },
          receipts: [r3],
          completionState: 'complete',
          completedAt: nowMs + 20,
        }),
        largeToken,
      );

      const byteBoundedPage = await store.readers.readPage(scope, grant, {
        views: [largeView],
        limitFacts: 200,
        ttlMs: 60_000,
      });
      assert.equal(byteBoundedPage.outcome, 'page');
      assert.ok(byteBoundedPage.encodedBytes <= MAX_READER_PAGE_BYTES);
      assert.ok(byteBoundedPage.facts.length > 0 && byteBoundedPage.facts.length < 20);
      assert.ok(byteBoundedPage.cursor !== null);
      await store.readers.closeCursor(scope, grant, byteBoundedPage.cursor);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('multi-repository v2 reopening preserves the exact vector, not-retained triggers stale-boundary restart, and undefined denial reason never resyncs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-readers-v2-'));
    const path = join(dir, 'live-readers-v2.db');
    const scope = { tenantId: 'tenant-r2', workspaceId: 'ws-r2' };
    const grant = grantFor({
      token: 'g-live-r2',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    let nowMs = Date.parse('2026-12-16T07:10:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const repoA = makeDeclarationFixture(scope.tenantId, 'repo-a');
    const repoB = makeDeclarationFixture(scope.tenantId, 'repo-b');

    const store = openLiveSqliteStore({ path, incarnation: 'live-r2-inc-1', cursorSecret: 's-r2', now: clock });
    try {
      store.declarations.register(scope, repoA.declaration);
      store.declarations.register(scope, repoB.declaration);

      const { token: tokA } = await store.issueFencingToken({
        scope,
        declaration: repoA.declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 600_000,
      });
      const { token: tokB } = await store.issueFencingToken({
        scope,
        declaration: repoB.declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 600_000,
      });

      const viewA = committedViewName(repoA.clone.cloneId);
      const viewB = committedViewName(repoB.clone.cloneId);

      // Populate repoA (3 facts) and repoB (3 facts)
      const bA = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: repoA.clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000003001',
        batchId: 'batch:0000003001',
        facts: [1, 2, 3].map((i) => makeCommitFact(repoA.clone.cloneId, i, `repoA-${i}`)),
      });
      const rA = await store.adapter.deliverBatch(scope, grant, bA, tokA);
      const gA1 = await store.adapter.completeGeneration(
        scope,
        grant,
        buildLiveGenerationCompletionMessage({
          producerGenerationId: bA.generationId,
          policyVersion: LIVE_POLICY_VERSION,
          view: 'committed',
          scope: bA.scope,
          authorizingDeclaration: {
            declarationId: repoA.declaration.declarationId,
            cloneId: repoA.declaration.cloneId,
            worktreeId: repoA.declaration.worktreeId,
            declarationRevision: repoA.declaration.declarationRevision,
          },
          receipts: [rA],
          completionState: 'complete',
          completedAt: nowMs,
        }),
        tokA,
      );

      const bB = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: repoB.clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000003002',
        batchId: 'batch:0000003002',
        facts: [11, 12, 13].map((i) => makeCommitFact(repoB.clone.cloneId, i, `repoB-${i}`)),
      });
      const rB = await store.adapter.deliverBatch(scope, grant, bB, tokB);
      const gB1 = await store.adapter.completeGeneration(
        scope,
        grant,
        buildLiveGenerationCompletionMessage({
          producerGenerationId: bB.generationId,
          policyVersion: LIVE_POLICY_VERSION,
          view: 'committed',
          scope: bB.scope,
          authorizingDeclaration: {
            declarationId: repoB.declaration.declarationId,
            cloneId: repoB.declaration.cloneId,
            worktreeId: repoB.declaration.worktreeId,
            declarationRevision: repoB.declaration.declarationRevision,
          },
          receipts: [rB],
          completionState: 'complete',
          completedAt: nowMs,
        }),
        tokB,
      );

      // Multi-repository vector read: page 1 takes 2 facts with short 10s TTL
      const p1 = await store.readers.readPage(scope, grant, {
        views: [viewA, viewB],
        limitFacts: 2,
        ttlMs: 10_000,
      });
      assert.equal(p1.outcome, 'page');
      assert.equal(p1.facts.length, 2);
      assert.equal(p1.generations[viewA], gA1.storageGenerationId);
      assert.equal(p1.generations[viewB], gB1.storageGenerationId);
      assert.ok(p1.cursor !== null);

      // Advance clock past pin expiry (15s > 10s) AND publish a newer generation G_A2 on repoA
      nowMs += 15_000;
      const bA2 = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: repoA.clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000003003',
        batchId: 'batch:0000003003',
        facts: [makeCommitFact(repoA.clone.cloneId, 99, 'repoA-newer-g2')],
      });
      const rA2 = await store.adapter.deliverBatch(scope, grant, bA2, tokA);
      await store.adapter.completeGeneration(
        scope,
        grant,
        buildLiveGenerationCompletionMessage({
          producerGenerationId: bA2.generationId,
          policyVersion: LIVE_POLICY_VERSION,
          view: 'committed',
          scope: bA2.scope,
          authorizingDeclaration: {
            declarationId: repoA.declaration.declarationId,
            cloneId: repoA.declaration.cloneId,
            worktreeId: repoA.declaration.worktreeId,
            declarationRevision: repoA.declaration.declarationRevision,
          },
          receipts: [rA2],
          completionState: 'complete',
          completedAt: nowMs,
        }),
        tokA,
      );

      // Continue with p1.cursor -> pin expired, Q2-A authenticated reopening reopens EXACT (gA1, gB1) vector!
      const p2 = await store.readers.readPage(scope, grant, {
        views: [viewA, viewB],
        cursor: p1.cursor,
        limitFacts: 2,
        ttlMs: 10_000,
        allowReopen: true,
      });
      assert.equal(p2.outcome, 'page');
      assert.equal(p2.reopened, true);
      assert.equal(p2.generations[viewA], gA1.storageGenerationId);
      assert.equal(p2.generations[viewB], gB1.storageGenerationId);
      assert.ok(p2.cursor !== null);

      // Now expire p2's pin AND dispose superseded gA1 via ordinary dispose(viewA) -> reopening MUST return stale-boundary ('not-retained')!
      nowMs += 15_000;
      const boundMaint = store.kernel.bindNew(grant) as unknown as import('../src/storage/scope-runtime.js').ScopedRuntime;
      const genPort = boundMaint.generationsExact(
        (await import('../src/live/index.js')).LIVE_GENERATIONS_V1_CLAIM,
      );
      const reclaimed = await genPort.dispose(viewA);
      assert.ok(reclaimed.includes(gA1.storageGenerationId));

      const staleRes = await store.readers.readPage(scope, grant, {
        views: [viewA, viewB],
        cursor: p2.cursor,
        limitFacts: 2,
        ttlMs: 10_000,
        allowReopen: true,
      });
      assert.equal(staleRes.outcome, 'stale-boundary');
      assert.equal(staleRes.reason, 'not-retained');
      assert.equal(staleRes.restartRequired, true);

      // Finally: authorization denial (reason === undefined) MUST NOT resync/reopen — surfaces StorageDeniedError unchanged!
      const revokedGrant = grantFor({
        token: 'g-live-r2-revoked',
        moduleId: 'engram-live',
        scope,
        operations: ['read'],
      });
      const pAuth = await store.readers.readPage(scope, revokedGrant, {
        views: [viewA],
        limitFacts: 1,
        ttlMs: 60_000,
      });
      assert.equal(pAuth.outcome, 'page');
      assert.ok(pAuth.cursor !== null);
      store.kernel.revoke(revokedGrant.token);

      await assert.rejects(
        () =>
          store.readers.readPage(scope, revokedGrant, {
            views: [viewA],
            cursor: pAuth.cursor!,
            limitFacts: 1,
            ttlMs: 60_000,
            allowReopen: true,
          }),
        (err: unknown) => err instanceof StorageDeniedError && err.reason === undefined,
      );
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
