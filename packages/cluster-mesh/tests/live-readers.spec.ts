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
import { toCommitAndChangedFileFacts, toTrackedRefFact } from '@sentropic/engram-live';
import {
  buildGenerationCompletionMessage,
  buildLiveFactBatch,
  canonicalEncodeValue,
  committedViewName,
  createGenerationCorrelation,
  LIVE_CONTRACT_VERSION,
  LIVE_INDEX_CHUNK_PREFIX,
  LIVE_INDEX_META_KEY,
  LIVE_MANIFEST_RECORD_KEY,
  LIVE_POLICY_VERSION,
  LIVE_PRODUCER_NAME,
  MAX_READER_PAGE_BYTES,
  MAX_READER_PAGE_FACTS,
  openLiveSqliteStore,
  type BatchDeliveryReceiptDto,
  type LiveCommitFactDto,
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
import { StorageDeniedError, StorageInvalidCommandError } from '../src/storage/errors.js';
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
  return toCommitAndChangedFileFacts({
    cloneId,
    algorithm: 'sha1',
    oid: hex.padEnd(40, 'a'),
    tree: (`f${hex}`).padEnd(40, 'b').slice(0, 40),
    parents: [],
    author: { name: 'ReaderTest', email: 'reader@example.com', unixSeconds: 1700001000 + idx, offsetMinutes: 0 },
    committer: { name: 'ReaderTest', email: 'reader@example.com', unixSeconds: 1700001000 + idx, offsetMinutes: 0 },
    subject: message.slice(0, 80),
    message: new Uint8Array(Buffer.from(message, 'utf8')),
    parentDiffs: [],
    extractorVersion: 'git-stream/1',
    policyVersion: LIVE_POLICY_VERSION,
  }).commit;
};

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
    coverage: [{ axis: 'dag', state: 'current', reason: 'complete', pendingCount: 0, complete: true }],
    exclusions: [],
    errors: [],
    remainingWork: 0,
    completedAt,
  });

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
        makeCommittedCompletion(b1.generationId, b1.scope, declaration, [r1], nowMs),
        token,
      );
      assert.equal(g1.status, 'published');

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
        makeCommittedCompletion(b2.generationId, b2.scope, declaration, [r2], nowMs + 10),
        token,
      );
      assert.equal(g2.status, 'published');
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
      const allMsgs = [...page1.facts, ...page2.facts].map((f) =>
        Buffer.from((f.fact as LiveCommitFactDto).message).toString('utf8'),
      );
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
        makeCommittedCompletion(b3.generationId, b3.scope, largeFixture.declaration, [r3], nowMs + 20),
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
        makeCommittedCompletion(bA.generationId, bA.scope, repoA.declaration, [rA], nowMs),
        tokA,
      );
      assert.equal(gA1.status, 'published');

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
        makeCommittedCompletion(bB.generationId, bB.scope, repoB.declaration, [rB], nowMs),
        tokB,
      );
      assert.equal(gB1.status, 'published');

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
        makeCommittedCompletion(bA2.generationId, bA2.scope, repoA.declaration, [rA2], nowMs),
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

  it('Finding 10 RED: independently measured canonical serialized response stays within limitBytes (including binary facts, cursor & metadata) and uses bounded chunked traversal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-f10-bounds-'));
    const path = join(dir, 'live-f10.db');
    const scope = { tenantId: 'tenant-f10', workspaceId: 'ws-f10' };
    const grant = grantFor({
      token: 'g-live-f10',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T07:30:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone } = makeDeclarationFixture(scope.tenantId, 'repo-f10');
    const view = committedViewName(clone.cloneId);

    const store = openLiveSqliteStore({ path, incarnation: 'live-f10-inc-1', cursorSecret: 's-f10', now: clock });
    try {
      store.declarations.register(scope, declaration);
      const { token } = await store.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });

      // 1. Publish 450 commits (3 index chunks of 200) containing non-UTF-8 binary Uint8Array messages!
      const rawBin = new Uint8Array(256);
      for (let b = 0; b < 256; b += 1) rawBin[b] = b;
      const facts = Array.from({ length: 450 }, (_, i) =>
        toCommitAndChangedFileFacts({
          cloneId: clone.cloneId,
          algorithm: 'sha1',
          oid: (i + 1).toString(16).padStart(40, '0'),
          tree: (i + 10001).toString(16).padStart(40, '0'),
          parents: [],
          author: { name: 'Carol', email: 'carol@example.com', unixSeconds: 1700000200 + i, offsetMinutes: 0 },
          committer: { name: 'Carol', email: 'carol@example.com', unixSeconds: 1700000200 + i, offsetMinutes: 0 },
          subject: `bin-${i}`,
          message: rawBin,
          parentDiffs: [],
          extractorVersion: 'git-stream/1',
          policyVersion: LIVE_POLICY_VERSION,
        }).commit,
      );

      // Deliver in 3 batches of 150
      const receipts: BatchDeliveryReceiptDto[] = [];
      for (let g = 0; g < 3; g += 1) {
        const batch = buildLiveFactBatch({
          scope: { tenant: scope.tenantId, clone: clone.cloneId },
          producerName: LIVE_PRODUCER_NAME,
          contractVersion: LIVE_CONTRACT_VERSION,
          policyVersion: LIVE_POLICY_VERSION,
          generationId: 'gen:0000004001',
          batchId: `batch:f10-${g + 1}`,
          facts: facts.slice(g * 150, (g + 1) * 150),
        });
        receipts.push(await store.adapter.deliverBatch(scope, grant, batch, token));
      }
      const pub = await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion('gen:0000004001', { tenant: scope.tenantId, clone: clone.cloneId }, declaration, receipts, nowMs),
        token,
      );
      assert.equal(pub.status, 'published');

      // 2. Verify chunked index metadata exists (bounded indexed traversal, NOT monolithic idx:manifest read!)
      const metaRaw = await store.adapter.readCurrentRecord(scope, grant, view, LIVE_INDEX_META_KEY);
      assert.ok(metaRaw !== null, 'published view must maintain chunked idx:meta for bounded traversal');

      // 3. Test tight boundary limitBytes (e.g., 4096 bytes) and independently measure ACTUAL serialized response!
      const tightLimitBytes = 4096;
      const page = await store.readers.readPage(scope, grant, {
        views: [view],
        limitFacts: 50,
        limitBytes: tightLimitBytes,
        ttlMs: 60_000,
      });
      assert.equal(page.outcome, 'page');
      assert.ok(page.facts.length >= 1, 'at least one fact fits in 4 KiB');
      assert.ok(page.cursor !== null, 'tight byte bound must paginate with cursor');

      // Independently serialize the ENTIRE returned page (including metadata, generations, cursor & binary facts)
      const independentBytes = canonicalEncodeValue(page).byteLength;
      assert.ok(
        independentBytes <= tightLimitBytes,
        `independently serialized response (${independentBytes} bytes) MUST NOT exceed limitBytes (${tightLimitBytes})`,
      );
      assert.equal(
        page.encodedBytes,
        independentBytes,
        'reported encodedBytes must match actual canonical serialized response size',
      );

      // Verify binary Uint8Array payload survived intact
      const firstCommit = page.facts[0]!.fact as LiveCommitFactDto;
      assert.ok(firstCommit.message instanceof Uint8Array);
      assert.deepEqual(Array.from(firstCommit.message), Array.from(rawBin));

      // 4. Verify bounded indexed traversal does NOT read later chunks (idx:chunk:000001 / 000002) or idx:manifest on page 1!
      const readKeys: string[] = [];
      const pSmall = await store.readers.readPage(scope, grant, {
        views: [view],
        limitFacts: 5,
        ttlMs: 60_000,
        onReadPinnedKey: (_v, key) => {
          readKeys.push(key);
        },
      });
      assert.equal(pSmall.outcome, 'page');
      assert.equal(pSmall.facts.length, 5);
      assert.ok(!readKeys.includes(LIVE_MANIFEST_RECORD_KEY), 'bounded reader must not materialize monolithic idx:manifest');
      assert.ok(readKeys.includes(LIVE_INDEX_META_KEY), 'bounded reader must consult idx:meta');
      assert.ok(readKeys.includes(`${LIVE_INDEX_CHUNK_PREFIX}000000`), 'page 1 reads chunk 0');
      assert.ok(!readKeys.includes(`${LIVE_INDEX_CHUNK_PREFIX}000001`), 'page 1 must not read chunk 1');
      assert.ok(!readKeys.includes(`${LIVE_INDEX_CHUNK_PREFIX}000002`), 'page 1 must not read chunk 2');
      if (pSmall.cursor) await store.readers.closeCursor(scope, grant, pSmall.cursor);

      await store.readers.closeCursor(scope, grant, page.cursor);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('Finding 15 RED: an empty page whose framing exceeds limitBytes is rejected, and every page reports its exact canonical fixed point', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-f15-bounds-'));
    const path = join(dir, 'live-f15.db');
    const scope = { tenantId: 'tenant-f15', workspaceId: 'ws-f15' };
    const grant = grantFor({
      token: 'g-live-f15',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T07:45:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone } = makeDeclarationFixture(scope.tenantId, 'repo-f15');
    const view = committedViewName(clone.cloneId);
    const refNames = ['refs/heads/main', 'refs/heads/next', 'refs/heads/release'];

    const store = openLiveSqliteStore({ path, incarnation: 'live-f15-inc-1', cursorSecret: 's-f15', now: clock });
    try {
      store.declarations.register(scope, declaration);
      const { token } = await store.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });

      // 1. Publish three tracked refs so the view has facts to paginate
      const bRefs = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000004101',
        batchId: 'batch:f15-refs',
        facts: refNames.map((refName, i) =>
          toTrackedRefFact(clone.cloneId, 'sha1', {
            refName,
            kind: 'local-branch',
            oid: `${i + 1}`.repeat(40),
            generation: 1,
            activity: null,
            deletedAt: null,
            lastObservedAt: nowMs,
          }),
        ),
      });
      const rRefs = await store.adapter.deliverBatch(scope, grant, bRefs, token, {
        observationFrontier: { domains: { refs: '1' } },
      });
      const pubRefs = await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion('gen:0000004101', bRefs.scope, declaration, [rRefs], nowMs),
        token,
      );
      assert.equal(pubRefs.status, 'published');

      // 2. Sweep byte bounds that cross the encodedBytes digit boundaries: every page MUST be an exact fixed point
      for (const limitBytes of [400, 480, 500, 560, 624, 700, 800, 999, 1000, 1001, 1024, 1536, 1999, 2000, 2048, 4096]) {
        try {
          const page = await store.readers.readPage(scope, grant, { views: [view], limitBytes, ttlMs: 60_000 });
          if (page.outcome !== 'page') continue;
          const measured = canonicalEncodeValue(page).byteLength;
          assert.equal(
            page.encodedBytes,
            measured,
            `reported encodedBytes must equal the canonical serialized page (limitBytes=${limitBytes})`,
          );
          assert.ok(measured <= limitBytes, `page (${measured} bytes) must stay within limitBytes=${limitBytes}`);
          if (page.cursor) await store.readers.closeCursor(scope, grant, page.cursor);
        } catch (error) {
          assert.ok(
            error instanceof StorageInvalidCommandError,
            `only invalid-command may reject a byte bound (limitBytes=${limitBytes})`,
          );
        }
      }

      // 3. Tombstone every ref so the current generation frames zero facts
      const bTombstones = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000004102',
        batchId: 'batch:f15-tombstones',
        facts: refNames.map((refName) =>
          toTrackedRefFact(clone.cloneId, 'sha1', {
            refName,
            kind: 'local-branch',
            oid: null,
            generation: 2,
            activity: null,
            deletedAt: nowMs + 1,
            lastObservedAt: nowMs + 1,
          }),
        ),
      });
      const rTombstones = await store.adapter.deliverBatch(scope, grant, bTombstones, token, {
        observationFrontier: { domains: { refs: '2' } },
      });
      const pubTombstones = await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion('gen:0000004102', bTombstones.scope, declaration, [rTombstones], nowMs + 1),
        token,
      );
      assert.equal(pubTombstones.status, 'published');
      const metaRaw = await store.adapter.readCurrentRecord(scope, grant, view, LIVE_INDEX_META_KEY);
      assert.equal(
        (JSON.parse(metaRaw ?? '{}') as { totalKeys?: number }).totalKeys,
        0,
        'the tombstone-only generation must index zero live facts',
      );

      // 4. An empty page whose framing alone exceeds limitBytes MUST be rejected, never returned over-limit
      await expectCode(
        () => store.readers.readPage(scope, grant, { views: [view], limitBytes: 64, ttlMs: 60_000 }),
        'invalid-command',
        'empty page framing above limitBytes must be rejected instead of returned over-limit',
      );
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
