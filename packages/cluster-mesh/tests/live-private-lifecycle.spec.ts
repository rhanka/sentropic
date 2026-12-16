// Row 20 (L3a-L2) — Private lifecycle, latest-only local snapshot retention,
// protected payloads with no plaintext fallback, and unregister private purge
// preserving committed history (SPEC_L3A §§5.1, 10, 12.1; SPEC_LIVE §§4, 10).
// Plan/09 L3a-L2 named REDs:
//   "unregister purges private snapshots derived indexes and decryptability and keeps committed history"
//   "only the latest authorized local state is retained and a superseded payload is not readable"

import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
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

  it('Finding 7 RED: restart-safe durable producer IDs, pre-mutation maintenance authorization, and crash-recoverable replacement and purge transitions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-f7-restart-'));
    const path = join(dir, 'live-f7.db');
    const incarnation = 'live-f7-inc-1';
    const scope = { tenantId: 'tenant-f7', workspaceId: 'ws-f7' };
    const fullGrant = grantFor({
      token: 'g-live-f7-full',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const noMaintainGrant = grantFor({
      token: 'g-live-f7-nomaint',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish'],
    });
    const nowMs = Date.parse('2026-12-16T08:30:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone, worktree } = makeDeclarationFixture(scope.tenantId, 'repo-f7');
    const keyPort = createInMemoryKeyProtectionPort();

    let v1Payload!: NonNullable<Awaited<ReturnType<ReturnType<typeof openLiveSqliteStore>['privateLifecycle']['replaceLatestSnapshot']>>['sealedPayload']>;
    let v2Payload!: NonNullable<Awaited<ReturnType<ReturnType<typeof openLiveSqliteStore>['privateLifecycle']['replaceLatestSnapshot']>>['sealedPayload']>;
    const SECRET_V1 = 'FINDING7-SUPERSEDED-SECRET-V1-888';
    const SECRET_V2 = 'FINDING7-SUPERSEDED-SECRET-V2-999';
    const SECRET_V3 = 'FINDING7-LATEST-SECRET-V3-000';

    // 1. Open store1, write v1, close store1 -> reopen store2 and write v2 (durable producer ID MUST NOT collide!)
    const store1 = openLiveSqliteStore({ path, incarnation, cursorSecret: 's-f7', now: clock, protectionKeyPort: keyPort });
    try {
      store1.declarations.register(scope, declaration);
      const { token: tok1 } = await store1.issueFencingToken({
        scope,
        declaration,
        view: 'private',
        ownerId: fullGrant.principalId,
        ttlMs: 120_000,
      });
      const r1 = await store1.privateLifecycle.replaceLatestSnapshot(
        scope,
        fullGrant,
        {
          declaration,
          cloneId: clone.cloneId,
          worktreeId: worktree.worktreeId,
          snapshotId: snapId('f701'),
          kind: 'working-tree',
          diffKind: 'unstaged',
          plaintextPayload: Buffer.from(SECRET_V1, 'utf8'),
          derivedIndexTerms: ['f7_term_v1'],
          frontierVersion: '1',
        },
        tok1,
      );
      v1Payload = r1.sealedPayload!;
    } finally {
      store1.close();
    }

    // Reopen SQLite: producer sequence MUST be durable (no collision with gen:0000100001)!
    const store2 = openLiveSqliteStore({ path, incarnation, cursorSecret: 's-f7', now: clock, protectionKeyPort: keyPort });
    try {
      const { token: tok2 } = await store2.issueFencingToken({
        scope,
        declaration,
        view: 'private',
        ownerId: fullGrant.principalId,
        ttlMs: 120_000,
      });

      // 2. Inject failure right after publishing v2 (before key revocation / disposal) -> close & reopen -> recovery MUST finish swapping index, revoking v1 key, and erasing v1 bytes!
      await assert.rejects(
        () =>
          store2.privateLifecycle.replaceLatestSnapshot(
            scope,
            fullGrant,
            {
              declaration,
              cloneId: clone.cloneId,
              worktreeId: worktree.worktreeId,
              snapshotId: snapId('f702'),
              kind: 'working-tree',
              diffKind: 'unstaged',
              plaintextPayload: Buffer.from(SECRET_V2, 'utf8'),
              derivedIndexTerms: ['f7_term_v2'],
              frontierVersion: '2',
            },
            tok2,
            { injectFailureAfterStep: 'publish' } as unknown as Record<string, unknown>,
          ),
        /injected/i,
      );
    } finally {
      store2.close();
    }

    // Reopen store3 and recover pending private replacement operation -> v1 MUST become undecryptable & erased!
    const store3 = openLiveSqliteStore({ path, incarnation, cursorSecret: 's-f7', now: clock, protectionKeyPort: keyPort });
    try {
      const lifecycleAny = store3.privateLifecycle as unknown as {
        recoverPendingOperations?: (s: typeof scope, g: typeof fullGrant) => Promise<number>;
      };
      assert.equal(typeof lifecycleAny.recoverPendingOperations, 'function', 'privateLifecycle must expose recoverPendingOperations');
      const recoveredCount = await lifecycleAny.recoverPendingOperations!(scope, fullGrant);
      assert.ok(recoveredCount >= 1);

      await expectCode(
        () => store3.protectedPayloads.openSealed(v1Payload),
        'denied',
        'recovered replacement must revoke superseded v1 key',
      );
      assert.deepEqual(store3.privateLifecycle.listDerivedIndexTerms(scope, clone.cloneId, worktree.worktreeId), ['f7_term_v2']);
      assert.deepEqual(directoryContainsBytes(dir, SECRET_V1), []);

      // Write v3 cleanly and test unauthorized unregisterAndPurgePrivate (lacking 'maintain'):
      // MUST fail with denied BEFORE withdrawing declaration, revoking keys, or deleting derived indexes!
      const { token: tok3 } = await store3.issueFencingToken({
        scope,
        declaration,
        view: 'private',
        ownerId: fullGrant.principalId,
        ttlMs: 120_000,
      });
      const r3 = await store3.privateLifecycle.replaceLatestSnapshot(
        scope,
        fullGrant,
        {
          declaration,
          cloneId: clone.cloneId,
          worktreeId: worktree.worktreeId,
          snapshotId: snapId('f703'),
          kind: 'working-tree',
          diffKind: 'unstaged',
          plaintextPayload: Buffer.from(SECRET_V3, 'utf8'),
          derivedIndexTerms: ['f7_term_v3'],
          frontierVersion: '3',
        },
        tok3,
      );
      v2Payload = r3.sealedPayload!;

      const revocation: DeclarationRevocationDto = {
        declarationId: declaration.declarationId,
        tenant: scope.tenantId,
        cloneId: clone.cloneId,
        worktreeId: worktree.worktreeId,
        declarationRevision: declaration.declarationRevision,
        reason: 'owner-request',
        requestPrivatePurge: {
          purgePrivateSnapshots: true,
          purgeDerivedIndexes: true,
          revokeDecryptability: true,
          preserveCommittedHistory: true,
        },
      };

      await expectCode(
        () => store3.privateLifecycle.unregisterAndPurgePrivate(scope, noMaintainGrant, revocation),
        'denied',
        'unregisterAndPurgePrivate without maintain must be denied before any destructive work',
      );
      // Declaration, derived index, and v3 decryptability MUST ALL remain completely intact!
      assert.equal(
        store3.declarations.status(scope, {
          declarationId: declaration.declarationId,
          cloneId: clone.cloneId,
          worktreeId: worktree.worktreeId,
        }),
        'declared',
      );
      assert.deepEqual(store3.privateLifecycle.listDerivedIndexTerms(scope, clone.cloneId, worktree.worktreeId), ['f7_term_v3']);
      const stillOpen = await store3.protectedPayloads.openSealed(v2Payload);
      assert.equal(Buffer.from(stillOpen).toString('utf8'), SECRET_V3);

      // 3. Inject failure after unregister during purge -> close & reopen -> recovery finishes key revocation, index wipe, and physical disposal!
      await assert.rejects(
        () =>
          store3.privateLifecycle.unregisterAndPurgePrivate(
            scope,
            fullGrant,
            revocation,
            { injectFailureAfterStep: 'unregister' } as unknown as Record<string, unknown>,
          ),
        /injected/i,
      );
    } finally {
      store3.close();
    }

    const store4 = openLiveSqliteStore({ path, incarnation, cursorSecret: 's-f7', now: clock, protectionKeyPort: keyPort });
    try {
      const lifecycleAny = store4.privateLifecycle as unknown as {
        recoverPendingOperations: (s: typeof scope, g: typeof fullGrant) => Promise<number>;
      };
      const recoveredPurges = await lifecycleAny.recoverPendingOperations(scope, fullGrant);
      assert.ok(recoveredPurges >= 1);
      await expectCode(
        () => store4.protectedPayloads.openSealed(v2Payload),
        'denied',
        'recovered purge must revoke decryptability',
      );
      assert.deepEqual(store4.privateLifecycle.listDerivedIndexTerms(scope, clone.cloneId, worktree.worktreeId), []);
      assert.deepEqual(directoryContainsBytes(dir, SECRET_V3), []);
    } finally {
      store4.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  // GL4-FIX1 F3: a GL3-shaped database upgrades forward; plaintext terms are purged, new writes succeed.
  it('migrates the legacy GL3 derived-index shape and purges plaintext terms', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-priv-f3-'));
    const path = join(dir, 'live-priv-f3.db');
    const scope = { tenantId: 'tenant-f3', workspaceId: 'ws-f3' };
    const grant = grantFor({
      token: 'g-live-f3',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T09:00:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, worktree } = makeDeclarationFixture(scope.tenantId, 'repo-f3');
    const legacyMarker = 'legacyPlaintextTermMarkerF3';

    const seed = new DatabaseSync(path);
    try {
      seed.exec(`
        CREATE TABLE cm_live_private_active_keys (
          scope_key TEXT NOT NULL, clone_id TEXT NOT NULL, worktree_id TEXT NOT NULL,
          target_key TEXT NOT NULL, snapshot_id TEXT NOT NULL, key_ref TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (scope_key, clone_id, worktree_id, target_key)
        );
        CREATE TABLE cm_live_private_derived_index (
          scope_key TEXT NOT NULL, clone_id TEXT NOT NULL, worktree_id TEXT NOT NULL,
          target_key TEXT NOT NULL, term TEXT NOT NULL, updated_at TEXT NOT NULL,
          PRIMARY KEY (scope_key, clone_id, worktree_id, target_key, term)
        );
      `);
      seed
        .prepare('INSERT INTO cm_live_private_derived_index VALUES(?, ?, ?, ?, ?, ?)')
        .run('legacy-scope', 'legacy-clone', 'legacy-wt', 'legacy-target', legacyMarker, '2026-12-16T00:00:00.000Z');
    } finally {
      seed.close();
    }

    const keyPort = createInMemoryKeyProtectionPort();
    const store = openLiveSqliteStore({
      path,
      incarnation: 'live-f3-inc-1',
      cursorSecret: 's-f3',
      now: clock,
      protectionKeyPort: keyPort,
    });
    try {
      const columnsOf = (table: string): string[] =>
        (store.kernel.engine.db.prepare(`PRAGMA table_info(${table})`).all() as unknown as readonly { name: string }[]).map(
          (c) => c.name,
        );
      assert.deepEqual(
        columnsOf('cm_live_private_derived_index').filter((c) => ['snapshot_id', 'term_token', 'sealed_term'].includes(c)),
        ['snapshot_id', 'term_token', 'sealed_term'],
        'derived index must carry the blind-index columns after upgrade',
      );
      assert.equal(columnsOf('cm_live_private_derived_index').includes('term'), false, 'plaintext term column must be gone');
      assert.ok(columnsOf('cm_live_private_active_keys').includes('term_key_refs'), 'active keys must gain term_key_refs');

      store.declarations.register(scope, declaration);
      const { token: privTok } = await store.issueFencingToken({
        scope,
        declaration,
        view: 'private',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });
      const snapRes = await store.privateLifecycle.replaceLatestSnapshot(
        scope,
        grant,
        {
          declaration,
          cloneId: declaration.cloneId,
          worktreeId: worktree.worktreeId,
          snapshotId: snapId('f3'),
          kind: 'working-tree',
          diffKind: 'unstaged',
          plaintextPayload: Buffer.from('F3-PRIVATE-PAYLOAD', 'utf8'),
          derivedIndexTerms: ['f3DerivedTerm'],
          frontierVersion: '1',
        },
        privTok,
      );
      assert.equal(snapRes.sealedState, 'sealed', 'blind-indexed write must succeed on the migrated schema');
      // GL4-FIX2 F1: the upgrade scrubs the WAL and the database file itself, so no
      // plaintext term bytes remain while the migrated store is still open.
      assert.deepEqual(
        directoryContainsBytes(dir, legacyMarker),
        [],
        'legacy plaintext term bytes must not survive the upgrade while the store stays open',
      );
    } finally {
      store.close();
    }
    assert.deepEqual(directoryContainsBytes(dir, legacyMarker), [], 'legacy plaintext term bytes must not survive the upgrade');
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  // GL4-FIX2 F3: GL3 wrote pending purge key rows as {targetKey, keyRef} without
  // termKeyRefs; recovery from such a database must converge instead of throwing.
  it('recovers a GL3-era pending purge operation whose key rows predate termKeyRefs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-priv-gl3purge-'));
    const path = join(dir, 'live-priv-gl3purge.db');
    const incarnation = 'live-gl3purge-inc-1';
    const scope = { tenantId: 'tenant-gl3purge', workspaceId: 'ws-gl3purge' };
    const grant = grantFor({
      token: 'g-live-gl3purge',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T10:00:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone, worktree } = makeDeclarationFixture(scope.tenantId, 'repo-gl3purge');
    const keyPort = createInMemoryKeyProtectionPort();
    const SECRET = 'GL3-PENDING-PURGE-SECRET-4242';

    let sealedPayload!: NonNullable<
      Awaited<ReturnType<ReturnType<typeof openLiveSqliteStore>['privateLifecycle']['replaceLatestSnapshot']>>['sealedPayload']
    >;
    const store1 = openLiveSqliteStore({ path, incarnation, cursorSecret: 's-gl3purge', now: clock, protectionKeyPort: keyPort });
    try {
      store1.declarations.register(scope, declaration);
      const { token: privTok } = await store1.issueFencingToken({
        scope,
        declaration,
        view: 'private',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });
      const written = await store1.privateLifecycle.replaceLatestSnapshot(
        scope,
        grant,
        {
          declaration,
          cloneId: clone.cloneId,
          worktreeId: worktree.worktreeId,
          snapshotId: snapId('gl3purge1'),
          kind: 'working-tree',
          diffKind: 'unstaged',
          plaintextPayload: Buffer.from(SECRET, 'utf8'),
          derivedIndexTerms: ['gl3purge_term'],
          frontierVersion: '1',
        },
        privTok,
      );
      sealedPayload = written.sealedPayload!;
      const revocation: DeclarationRevocationDto = {
        declarationId: declaration.declarationId,
        tenant: scope.tenantId,
        cloneId: clone.cloneId,
        worktreeId: worktree.worktreeId,
        declarationRevision: declaration.declarationRevision,
        reason: 'owner-request',
        requestPrivatePurge: {
          purgePrivateSnapshots: true,
          purgeDerivedIndexes: true,
          revokeDecryptability: true,
          preserveCommittedHistory: true,
        },
      };
      await assert.rejects(
        () =>
          store1.privateLifecycle.unregisterAndPurgePrivate(scope, grant, revocation, {
            injectFailureAfterStep: 'unregister',
          } as unknown as Record<string, unknown>),
        /injected/i,
      );
    } finally {
      store1.close();
    }

    // Rewrite the durable payload to the GL3 shape: key rows carry no termKeyRefs field.
    const seed = new DatabaseSync(path);
    try {
      const rows = seed
        .prepare("SELECT op_id AS opId, payload_json AS payloadJson FROM cm_live_private_ops WHERE op_kind = 'purge' AND state = 'pending'")
        .all() as unknown as readonly { opId: string; payloadJson: string }[];
      assert.equal(rows.length, 1, 'the interrupted purge must stay durably pending across restart');
      const gl3Payload = JSON.parse(rows[0]!.payloadJson) as {
        keyRows: readonly { targetKey: string; keyRef: string | null }[];
      };
      assert.ok(gl3Payload.keyRows.length >= 1, 'pending purge payload must record the active key rows');
      const legacyPayload = {
        ...gl3Payload,
        keyRows: gl3Payload.keyRows.map((row) => ({ targetKey: row.targetKey, keyRef: row.keyRef })),
      };
      assert.equal(JSON.stringify(legacyPayload).includes('termKeyRefs'), false, 'GL3 payload carries no termKeyRefs');
      seed
        .prepare('UPDATE cm_live_private_ops SET payload_json = ? WHERE op_id = ?')
        .run(JSON.stringify(legacyPayload), rows[0]!.opId);
    } finally {
      seed.close();
    }

    const store2 = openLiveSqliteStore({ path, incarnation, cursorSecret: 's-gl3purge', now: clock, protectionKeyPort: keyPort });
    try {
      const lifecycleAny = store2.privateLifecycle as unknown as {
        recoverPendingOperations: (s: typeof scope, g: typeof grant) => Promise<number>;
      };
      const recovered = await lifecycleAny.recoverPendingOperations(scope, grant);
      assert.equal(recovered, 1, 'a GL3-era pending purge must be recovered, not abandoned');
      assert.deepEqual(store2.privateLifecycle.listDerivedIndexTerms(scope, clone.cloneId, worktree.worktreeId), []);
      await expectCode(
        () => store2.protectedPayloads.openSealed(sealedPayload),
        'denied',
        'recovered GL3-era purge must revoke decryptability',
      );
      assert.deepEqual(directoryContainsBytes(dir, SECRET), []);
    } finally {
      store2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
