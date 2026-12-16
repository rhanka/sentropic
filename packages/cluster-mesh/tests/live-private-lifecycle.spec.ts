// Row 20 (L3a-L2) — Private lifecycle, latest-only local snapshot retention,
// protected payloads with no plaintext fallback, and unregister private purge
// preserving committed history (SPEC_L3A §§5.1, 10, 12.1; SPEC_LIVE §§4, 10).
// Plan/09 L3a-L2 named REDs:
//   "unregister purges private snapshots derived indexes and decryptability and keeps committed history"
//   "only the latest authorized local state is retained and a superseded payload is not readable"

import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import { toCommitAndChangedFileFacts } from '@sentropic/engram-live';
import {
  buildGenerationCompletionMessage,
  buildLiveFactBatch,
  committedViewName,
  createGenerationCorrelation,
  createInMemoryKeyProtectionPort,
  decodeStoredLiveFact,
  LIVE_CONTRACT_VERSION,
  LIVE_POLICY_VERSION,
  LIVE_PRODUCER_NAME,
  openLiveSqliteStore,
  privateViewName,
  storageKeyForLiveFact,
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
  type DeclarationRevocationDto,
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
    principal: 'principal-priv',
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
    author: { name: 'Dana', email: 'dana@example.com', unixSeconds: 1700002000, offsetMinutes: 0 },
    committer: { name: 'Dana', email: 'dana@example.com', unixSeconds: 1700002000, offsetMinutes: 0 },
    subject: message.slice(0, 80),
    message: new Uint8Array(Buffer.from(message, 'utf8')),
    parentDiffs: [],
    extractorVersion: 'git-stream/1',
    policyVersion: LIVE_POLICY_VERSION,
  }).commit;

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

const snapId = (hex: string) => `lsnap:${hex.padEnd(64, '0').slice(0, 64)}`;

const directoryContainsBytes = (dir: string, needle: string): string[] => {
  const hits: string[] = [];
  const target = Buffer.from(needle, 'utf8');
  for (const name of readdirSync(dir)) {
    try {
      const content = readFileSync(join(dir, name));
      if (content.includes(target)) hits.push(name);
    } catch {
      /* skip non-regular entries */
    }
  }
  return hits;
};

describe('L3a-L2 private lifecycle and protected payloads', () => {
  // Plan/09 L3a-L2 named RED 1
  it('unregister purges private snapshots derived indexes and decryptability and keeps committed history', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-priv-unreg-'));
    const path = join(dir, 'live-priv-unreg.db');
    const scope = { tenantId: 'tenant-p1', workspaceId: 'ws-p1' };
    const grant = grantFor({
      token: 'g-live-p1',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T08:00:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone, worktree } = makeDeclarationFixture(scope.tenantId, 'repo-p1');

    const keyPort = createInMemoryKeyProtectionPort();
    const store = openLiveSqliteStore({
      path,
      incarnation: 'live-p1-inc-1',
      cursorSecret: 's-p1',
      now: clock,
      protectionKeyPort: keyPort,
    });

    const PRIVATE_PLAINTEXT = 'UNCOMMITTED-LOCAL-HUNK-SECRET-DO-NOT-RETAIN-999111';
    const DERIVED_SYMBOL_SENTINEL = 'privateDerivedSymbolToken_AlphaBetaGamma_777';

    try {
      store.declarations.register(scope, declaration);
      const { token: commitTok } = await store.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });
      const { token: privTok } = await store.issueFencingToken({
        scope,
        declaration,
        view: 'private',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });

      // 1. Publish committed history on the clone
      const committedFact = makeCommitFact(clone.cloneId, 'c901', 'committed history stays forever');
      const bCommit = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000004001',
        batchId: 'batch:0000004001',
        facts: [committedFact],
      });
      const rCommit = await store.adapter.deliverBatch(scope, grant, bCommit, commitTok);
      await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(bCommit.generationId, bCommit.scope, declaration, [rCommit], nowMs),
        commitTok,
      );

      // 2. Store encrypted private snapshot + derived local index on the worktree
      const snapRes = await store.privateLifecycle.replaceLatestSnapshot(
        scope,
        grant,
        {
          declaration,
          cloneId: clone.cloneId,
          worktreeId: worktree.worktreeId,
          snapshotId: snapId('a1'),
          kind: 'working-tree',
          diffKind: 'unstaged',
          plaintextPayload: Buffer.from(PRIVATE_PLAINTEXT, 'utf8'),
          derivedIndexTerms: [DERIVED_SYMBOL_SENTINEL],
          frontierVersion: '1',
        },
        privTok,
      );
      assert.equal(snapRes.sealedState, 'sealed');
      assert.ok(snapRes.keyRef !== null);

      // Plaintext MUST NEVER appear anywhere on disk (DB or WAL) even before purge!
      assert.deepEqual(directoryContainsBytes(dir, PRIVATE_PLAINTEXT), []);

      // While registered, authorized read decrypts the latest snapshot and sees derived index
      const openedBefore = await store.privateLifecycle.readLatestSnapshot(scope, grant, {
        cloneId: clone.cloneId,
        worktreeId: worktree.worktreeId,
        kind: 'working-tree',
        diffKind: 'unstaged',
      });
      assert.equal(openedBefore.status, 'available');
      assert.equal(Buffer.from(openedBefore.plaintext!).toString('utf8'), PRIVATE_PLAINTEXT);
      assert.ok(
        store.privateLifecycle
          .listDerivedIndexTerms(scope, clone.cloneId, worktree.worktreeId)
          .includes(DERIVED_SYMBOL_SENTINEL),
      );

      // 3. Unregister + purge private state!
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
      const purgeOutcome = await store.privateLifecycle.unregisterAndPurgePrivate(scope, grant, revocation);
      assert.equal(purgeOutcome.withdrawn, true);
      assert.equal(purgeOutcome.purgeJobState, 'complete');
      assert.equal(purgeOutcome.payloadDisposition, 'erased');
      assert.equal(purgeOutcome.decryptabilityRevoked, true);
      assert.equal(purgeOutcome.derivedIndexesPurged, true);

      // Private view reads are denied/empty, derived index is empty, and old ciphertext can NO LONGER be decrypted!
      const privView = privateViewName(clone.cloneId, worktree.worktreeId);
      assert.equal(await store.adapter.readCurrentRecord(scope, grant, privView, snapRes.recordKey), null);
      assert.equal(store.privateLifecycle.listDerivedIndexTerms(scope, clone.cloneId, worktree.worktreeId).length, 0);
      assert.deepEqual(directoryContainsBytes(dir, PRIVATE_PLAINTEXT), []);
      assert.deepEqual(directoryContainsBytes(dir, DERIVED_SYMBOL_SENTINEL), []);
      await expectCode(
        () => store.protectedPayloads.openSealed(snapRes.sealedPayload!),
        'denied',
        'revoked key denies decryption of previously captured ciphertext',
      );

      // Committed history MUST remain completely intact and readable!
      const committedView = committedViewName(clone.cloneId);
      const committedRead = await store.adapter.readCurrentRecord(
        scope,
        grant,
        committedView,
        storageKeyForLiveFact(committedFact),
      );
      assert.ok(committedRead !== null);
      assert.equal(Buffer.from(decodeStoredLiveFact<LiveCommitFactDto>(committedRead).message).toString('utf8'), 'committed history stays forever');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  // Plan/09 L3a-L2 named RED 2
  it('only the latest authorized local state is retained and a superseded payload is not readable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-priv-latest-'));
    const path = join(dir, 'live-priv-latest.db');
    const scope = { tenantId: 'tenant-p2', workspaceId: 'ws-p2' };
    const grant = grantFor({
      token: 'g-live-p2',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T08:10:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone, worktree } = makeDeclarationFixture(scope.tenantId, 'repo-p2');

    const keyPort = createInMemoryKeyProtectionPort();
    const store = openLiveSqliteStore({
      path,
      incarnation: 'live-p2-inc-1',
      cursorSecret: 's-p2',
      now: clock,
      protectionKeyPort: keyPort,
    });

    const PAYLOAD_V1 = 'SUPERSEDED-LOCAL-DRAFT-V1-MUST-BE-ERASED';
    const PAYLOAD_V2 = 'LATEST-AUTHORIZED-LOCAL-DRAFT-V2';
    const STAGED_PAYLOAD = 'DISTINCT-STAGED-INDEX-STATE';

    try {
      store.declarations.register(scope, declaration);
      const { token: privTok } = await store.issueFencingToken({
        scope,
        declaration,
        view: 'private',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });

      // 1. Write snapshot v1 (working-tree / unstaged)
      const v1 = await store.privateLifecycle.replaceLatestSnapshot(
        scope,
        grant,
        {
          declaration,
          cloneId: clone.cloneId,
          worktreeId: worktree.worktreeId,
          snapshotId: snapId('b1'),
          kind: 'working-tree',
          diffKind: 'unstaged',
          plaintextPayload: Buffer.from(PAYLOAD_V1, 'utf8'),
          derivedIndexTerms: ['old_term_v1'],
          frontierVersion: '1',
        },
        privTok,
      );
      assert.equal(v1.sealedState, 'sealed');

      // Also write a distinct staged snapshot (L4b-2: staged & unstaged targets are distinct!)
      const stagedRes = await store.privateLifecycle.replaceLatestSnapshot(
        scope,
        grant,
        {
          declaration,
          cloneId: clone.cloneId,
          worktreeId: worktree.worktreeId,
          snapshotId: snapId('c1'),
          kind: 'index',
          diffKind: 'staged',
          plaintextPayload: Buffer.from(STAGED_PAYLOAD, 'utf8'),
          derivedIndexTerms: ['staged_term'],
          frontierVersion: '2',
        },
        privTok,
      );
      assert.equal(stagedRes.sealedState, 'sealed');

      // 2. Replace unstaged snapshot with v2 -> MUST retire v1, revoke v1 decryptability, and dispose v1 payload!
      const v2 = await store.privateLifecycle.replaceLatestSnapshot(
        scope,
        grant,
        {
          declaration,
          cloneId: clone.cloneId,
          worktreeId: worktree.worktreeId,
          snapshotId: snapId('b2'),
          kind: 'working-tree',
          diffKind: 'unstaged',
          plaintextPayload: Buffer.from(PAYLOAD_V2, 'utf8'),
          derivedIndexTerms: ['new_term_v2'],
          frontierVersion: '3',
        },
        privTok,
      );
      assert.equal(v2.retiredSuperseded, true);
      assert.equal(v2.revokedDecryptability, true);

      // Reading latest returns ONLY v2 (never v1); staged target stays distinct & intact
      const latestUnstaged = await store.privateLifecycle.readLatestSnapshot(scope, grant, {
        cloneId: clone.cloneId,
        worktreeId: worktree.worktreeId,
        kind: 'working-tree',
        diffKind: 'unstaged',
      });
      assert.equal(latestUnstaged.status, 'available');
      assert.equal(latestUnstaged.snapshotId, snapId('b2'));
      assert.equal(Buffer.from(latestUnstaged.plaintext!).toString('utf8'), PAYLOAD_V2);

      const latestStaged = await store.privateLifecycle.readLatestSnapshot(scope, grant, {
        cloneId: clone.cloneId,
        worktreeId: worktree.worktreeId,
        kind: 'index',
        diffKind: 'staged',
      });
      assert.equal(latestStaged.status, 'available');
      assert.equal(Buffer.from(latestStaged.plaintext!).toString('utf8'), STAGED_PAYLOAD);

      // Superseded v1 payload is NOT readable and its key is revoked!
      await expectCode(
        () => store.protectedPayloads.openSealed(v1.sealedPayload!),
        'denied',
        'superseded v1 payload decryptability is revoked',
      );
      assert.ok(
        !store.privateLifecycle
          .listDerivedIndexTerms(scope, clone.cloneId, worktree.worktreeId)
          .includes('old_term_v1'),
      );
      assert.deepEqual(directoryContainsBytes(dir, PAYLOAD_V1), []);

      // 3. No plaintext fallback when protection key is unavailable -> metadata-only + content_unavailable
      keyPort.setAvailable(false);
      const NO_PLAINTEXT_SENTINEL = 'MUST-NEVER-FALLBACK-TO-PLAINTEXT-444555';
      const metaOnly = await store.privateLifecycle.replaceLatestSnapshot(
        scope,
        grant,
        {
          declaration,
          cloneId: clone.cloneId,
          worktreeId: worktree.worktreeId,
          snapshotId: snapId('b3'),
          kind: 'working-tree',
          diffKind: 'unstaged',
          plaintextPayload: Buffer.from(NO_PLAINTEXT_SENTINEL, 'utf8'),
          derivedIndexTerms: [],
          frontierVersion: '4',
        },
        privTok,
      );
      assert.equal(metaOnly.sealedState, 'metadata-only');
      assert.deepEqual(directoryContainsBytes(dir, NO_PLAINTEXT_SENTINEL), []);

      const readUnavailable = await store.privateLifecycle.readLatestSnapshot(scope, grant, {
        cloneId: clone.cloneId,
        worktreeId: worktree.worktreeId,
        kind: 'working-tree',
        diffKind: 'unstaged',
      });
      assert.equal(readUnavailable.status, 'content_unavailable');
      assert.equal(readUnavailable.plaintext, null);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
