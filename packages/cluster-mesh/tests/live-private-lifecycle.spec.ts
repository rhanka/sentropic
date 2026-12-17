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

/**
 * Shared harness for same-capture re-delivery negatives: one private replacement target with its
 * durable op log, active keyRef row and derived index terms exposed for assertions.
 */
const privateReplaceHarness = (label: string) => {
  const dir = mkdtempSync(join(tmpdir(), `cm-live-${label}-`));
  const path = join(dir, `live-${label}.db`);
  const scope = { tenantId: `tenant-${label}`, workspaceId: `ws-${label}` };
  const grant = grantFor({
    token: `g-${label}`,
    moduleId: 'engram-live',
    scope,
    operations: ['read', 'write', 'publish', 'maintain'],
  });
  const clock = () => new Date(Date.parse('2026-12-16T09:50:00.000Z')).toISOString();
  const { declaration, clone, worktree } = makeDeclarationFixture(scope.tenantId, `repo-${label}`);
  const keyPort = createInMemoryKeyProtectionPort();
  const query = {
    cloneId: clone.cloneId,
    worktreeId: worktree.worktreeId,
    kind: 'working-tree' as const,
    diffKind: 'unstaged' as const,
  };
  const targetKey = `${worktree.worktreeId}:working-tree:unstaged`;
  const open = () =>
    openLiveSqliteStore({ path, incarnation: `live-${label}-inc-1`, cursorSecret: `s-${label}`, now: clock, protectionKeyPort: keyPort });
  type Store = ReturnType<typeof open>;
  type Token = Awaited<ReturnType<Store['issueFencingToken']>>['token'];
  return {
    scope,
    grant,
    declaration,
    clone,
    worktree,
    query,
    open,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
    issueToken: async (store: Store): Promise<Token> =>
      (
        await store.issueFencingToken({
          scope,
          declaration,
          view: 'private',
          ownerId: grant.principalId,
          ttlMs: 120_000,
        })
      ).token,
    replace: (
      store: Store,
      token: Token,
      snapshotId: string,
      payload: string,
      terms: readonly string[],
      frontierVersion: string,
      injectFailureAfterStep?:
        | 'pre-publish'
        | 'uncertain-publish'
        | 'after-publish-before-promotion'
        | 'publish',
    ) =>
      store.privateLifecycle.replaceLatestSnapshot(
        scope,
        grant,
        {
          declaration,
          cloneId: clone.cloneId,
          worktreeId: worktree.worktreeId,
          snapshotId,
          kind: 'working-tree',
          diffKind: 'unstaged',
          plaintextPayload: Buffer.from(payload, 'utf8'),
          derivedIndexTerms: terms,
          frontierVersion,
        },
        token,
        injectFailureAfterStep ? { injectFailureAfterStep } : undefined,
      ),
    opStates: (store: Store): readonly string[] =>
      (
        store.kernel.engine.db
          .prepare(`SELECT state FROM cm_live_private_ops WHERE op_kind = 'replace' ORDER BY rowid ASC`)
          .all() as unknown as readonly { state: string }[]
      ).map((row) => row.state),
    activeKeyRef: (store: Store): string | null => {
      const row = store.kernel.engine.db
        .prepare(
          `SELECT key_ref AS keyRef FROM cm_live_private_active_keys
           WHERE clone_id = ? AND worktree_id = ? AND target_key = ?`,
        )
        .get(clone.cloneId, worktree.worktreeId, targetKey) as { keyRef: string | null } | undefined;
      return row?.keyRef ?? null;
    },
  };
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

      // 3. Inject failure after the withdrawal commits during purge -> close & reopen -> recovery finishes key revocation, index wipe, and physical disposal!
      await assert.rejects(
        () =>
          store3.privateLifecycle.unregisterAndPurgePrivate(
            scope,
            fullGrant,
            revocation,
            { injectFailureAfterStep: 'withdraw-committed' } as unknown as Record<string, unknown>,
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

  it('Finding 12 RED: a replacement interrupted before publish is discarded without revoking keys, swapping the index, or disposing the current snapshot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-f12-pre-publish-'));
    const path = join(dir, 'live-f12-pre-publish.db');
    const incarnation = 'live-f12-inc-1';
    const scope = { tenantId: 'tenant-f12a', workspaceId: 'ws-f12a' };
    const grant = grantFor({
      token: 'g-live-f12a',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T09:00:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone, worktree } = makeDeclarationFixture(scope.tenantId, 'repo-f12a');
    const keyPort = createInMemoryKeyProtectionPort();
    const CURRENT_PAYLOAD = 'FINDING12-CURRENT-PUBLISHED-SNAPSHOT-424242';
    const ABANDONED_PAYLOAD = 'FINDING12-NEVER-PUBLISHED-SNAPSHOT-535353';
    const query = {
      cloneId: clone.cloneId,
      worktreeId: worktree.worktreeId,
      kind: 'working-tree' as const,
      diffKind: 'unstaged' as const,
    };
    let currentSealed!: NonNullable<
      Awaited<ReturnType<ReturnType<typeof openLiveSqliteStore>['privateLifecycle']['replaceLatestSnapshot']>>['sealedPayload']
    >;

    const store1 = openLiveSqliteStore({ path, incarnation, cursorSecret: 's-f12a', now: clock, protectionKeyPort: keyPort });
    try {
      store1.declarations.register(scope, declaration);
      const { token } = await store1.issueFencingToken({
        scope,
        declaration,
        view: 'private',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });
      const current = await store1.privateLifecycle.replaceLatestSnapshot(
        scope,
        grant,
        {
          declaration,
          cloneId: clone.cloneId,
          worktreeId: worktree.worktreeId,
          snapshotId: snapId('f12a01'),
          kind: 'working-tree',
          diffKind: 'unstaged',
          plaintextPayload: Buffer.from(CURRENT_PAYLOAD, 'utf8'),
          derivedIndexTerms: ['f12a_current_term'],
          frontierVersion: '1',
        },
        token,
      );
      assert.equal(current.sealedState, 'sealed');
      currentSealed = current.sealedPayload!;

      // Crash window of finding 12: the durable op is persisted, the publish never commits.
      await assert.rejects(
        () =>
          store1.privateLifecycle.replaceLatestSnapshot(
            scope,
            grant,
            {
              declaration,
              cloneId: clone.cloneId,
              worktreeId: worktree.worktreeId,
              snapshotId: snapId('f12a02'),
              kind: 'working-tree',
              diffKind: 'unstaged',
              plaintextPayload: Buffer.from(ABANDONED_PAYLOAD, 'utf8'),
              derivedIndexTerms: ['f12a_abandoned_term'],
              frontierVersion: '2',
            },
            token,
            { injectFailureAfterStep: 'pre-publish' },
          ),
        /injected/i,
      );
    } finally {
      store1.close();
    }

    const store2 = openLiveSqliteStore({ path, incarnation, cursorSecret: 's-f12a', now: clock, protectionKeyPort: keyPort });
    try {
      const recovered = await store2.privateLifecycle.recoverPendingOperations(scope, grant);
      assert.equal(recovered, 0, 'an interrupted pre-publish replacement MUST NOT be completed');
      const opRows = store2.kernel.engine.db
        .prepare('SELECT COUNT(*) AS total FROM cm_live_private_ops')
        .get() as { total: number };
      assert.equal(Number(opRows.total), 0, 'the pre-publish replacement op row must be discarded');

      // The still-current published snapshot MUST stay readable, decrypted, indexed, and untouched!
      const latest = await store2.privateLifecycle.readLatestSnapshot(scope, grant, query);
      assert.equal(latest.status, 'available');
      assert.equal(latest.snapshotId, snapId('f12a01'));
      assert.equal(Buffer.from(latest.plaintext!).toString('utf8'), CURRENT_PAYLOAD);
      const stillDecryptable = await store2.protectedPayloads.openSealed(currentSealed);
      assert.equal(
        Buffer.from(stillDecryptable).toString('utf8'),
        CURRENT_PAYLOAD,
        'the current published snapshot key MUST NOT be revoked by recovering an unpublished replacement',
      );
      assert.deepEqual(store2.privateLifecycle.listDerivedIndexTerms(scope, clone.cloneId, worktree.worktreeId), [
        'f12a_current_term',
      ]);
      assert.deepEqual(directoryContainsBytes(dir, ABANDONED_PAYLOAD), []);
    } finally {
      store2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('Finding 12 RED: the durable purge op commits with the declaration withdrawal so a crash right after it stays recoverable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-f12-purge-commit-'));
    const path = join(dir, 'live-f12-purge-commit.db');
    const incarnation = 'live-f12-inc-2';
    const scope = { tenantId: 'tenant-f12b', workspaceId: 'ws-f12b' };
    const grant = grantFor({
      token: 'g-live-f12b',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T09:20:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone, worktree } = makeDeclarationFixture(scope.tenantId, 'repo-f12b');
    const keyPort = createInMemoryKeyProtectionPort();
    const PRIVATE_SECRET = 'FINDING12-WITHDRAWN-PRIVATE-SECRET-676767';
    let sealed!: NonNullable<
      Awaited<ReturnType<ReturnType<typeof openLiveSqliteStore>['privateLifecycle']['replaceLatestSnapshot']>>['sealedPayload']
    >;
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

    const store1 = openLiveSqliteStore({ path, incarnation, cursorSecret: 's-f12b', now: clock, protectionKeyPort: keyPort });
    try {
      store1.declarations.register(scope, declaration);
      const { token } = await store1.issueFencingToken({
        scope,
        declaration,
        view: 'private',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });
      const snap = await store1.privateLifecycle.replaceLatestSnapshot(
        scope,
        grant,
        {
          declaration,
          cloneId: clone.cloneId,
          worktreeId: worktree.worktreeId,
          snapshotId: snapId('f12b01'),
          kind: 'working-tree',
          diffKind: 'unstaged',
          plaintextPayload: Buffer.from(PRIVATE_SECRET, 'utf8'),
          derivedIndexTerms: ['f12b_term'],
          frontierVersion: '1',
        },
        token,
      );
      assert.equal(snap.sealedState, 'sealed');
      sealed = snap.sealedPayload!;

      // Crash window of finding 12: the withdrawal commits, then the process dies before any cleanup.
      await assert.rejects(
        () =>
          store1.privateLifecycle.unregisterAndPurgePrivate(scope, grant, revocation, {
            injectFailureAfterStep: 'withdraw-committed',
          }),
        /injected/i,
      );
      assert.equal(
        store1.declarations.status(scope, {
          declarationId: declaration.declarationId,
          cloneId: clone.cloneId,
          worktreeId: worktree.worktreeId,
        }),
        'withdrawn',
        'the withdrawal itself must remain durable',
      );
    } finally {
      store1.close();
    }

    const store2 = openLiveSqliteStore({ path, incarnation, cursorSecret: 's-f12b', now: clock, protectionKeyPort: keyPort });
    try {
      const recovered = await store2.privateLifecycle.recoverPendingOperations(scope, grant);
      assert.ok(
        recovered >= 1,
        'a withdrawn private declaration MUST retain a durable purge op that recovery resumes',
      );
      await expectCode(
        () => store2.protectedPayloads.openSealed(sealed),
        'denied',
        'recovered purge must revoke decryptability of withdrawn private snapshots',
      );
      assert.deepEqual(store2.privateLifecycle.listDerivedIndexTerms(scope, clone.cloneId, worktree.worktreeId), []);
      assert.deepEqual(directoryContainsBytes(dir, PRIVATE_SECRET), []);
    } finally {
      store2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('Finding 12 residual: a replacement that published but crashed before promotion is completed by recovery, while an unpublished prepared op is discarded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-f12r-pub-crash-'));
    const path = join(dir, 'live-f12r.db');
    const incarnation = 'live-f12r-inc-1';
    const scope = { tenantId: 'tenant-f12r', workspaceId: 'ws-f12r' };
    const grant = grantFor({
      token: 'g-live-f12r',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T09:40:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone, worktree } = makeDeclarationFixture(scope.tenantId, 'repo-f12r');
    const keyPort = createInMemoryKeyProtectionPort();
    const V1 = 'FINDING12R-SUPERSEDED-SECRET-111';
    const V2 = 'FINDING12R-PUBLISHED-SUCCESSOR-222';
    const V3 = 'FINDING12R-UNPUBLISHED-SUCCESSOR-333';
    const query = {
      cloneId: clone.cloneId,
      worktreeId: worktree.worktreeId,
      kind: 'working-tree' as const,
      diffKind: 'unstaged' as const,
    };
    type Store = ReturnType<typeof openLiveSqliteStore>;
    type Token = Awaited<ReturnType<Store['issueFencingToken']>>['token'];
    const replace = (
      store: Store,
      token: Token,
      snapshotId: string,
      payload: string,
      terms: readonly string[],
      frontierVersion: string,
      injectFailureAfterStep?: 'pre-publish' | 'after-publish-before-promotion',
    ) =>
      store.privateLifecycle.replaceLatestSnapshot(
        scope,
        grant,
        {
          declaration,
          cloneId: clone.cloneId,
          worktreeId: worktree.worktreeId,
          snapshotId,
          kind: 'working-tree',
          diffKind: 'unstaged',
          plaintextPayload: Buffer.from(payload, 'utf8'),
          derivedIndexTerms: terms,
          frontierVersion,
        },
        token,
        injectFailureAfterStep ? { injectFailureAfterStep } : undefined,
      );
    const opStates = (store: Store): readonly string[] =>
      (
        store.kernel.engine.db
          .prepare(`SELECT state FROM cm_live_private_ops WHERE op_kind = 'replace' ORDER BY rowid ASC`)
          .all() as unknown as readonly { state: string }[]
      ).map((row) => row.state);
    let v1Sealed!: NonNullable<
      Awaited<ReturnType<Store['privateLifecycle']['replaceLatestSnapshot']>>['sealedPayload']
    >;

    // Side A: v2 PUBLISHES (becomes current) but the process crashes before the op is promoted
    // to 'published', leaving it 'prepared'. Recovery must recognize the successor is current
    // and still complete the revocation, disposal and index swap.
    const store1 = openLiveSqliteStore({ path, incarnation, cursorSecret: 's-f12r', now: clock, protectionKeyPort: keyPort });
    try {
      store1.declarations.register(scope, declaration);
      const { token: tok1 } = await store1.issueFencingToken({
        scope,
        declaration,
        view: 'private',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });
      v1Sealed = (await replace(store1, tok1, snapId('f12c01'), V1, ['f12r_v1_term'], '1')).sealedPayload!;
      await assert.rejects(
        () => replace(store1, tok1, snapId('f12c02'), V2, ['f12r_v2_term'], '2', 'after-publish-before-promotion'),
        /injected/i,
      );
      assert.deepEqual(opStates(store1), ['prepared'], 'the crash window must leave the replace op prepared');
    } finally {
      store1.close();
    }

    const store2 = openLiveSqliteStore({ path, incarnation, cursorSecret: 's-f12r', now: clock, protectionKeyPort: keyPort });
    try {
      const beforeRecovery = await store2.privateLifecycle.readLatestSnapshot(scope, grant, query);
      assert.equal(beforeRecovery.snapshotId, snapId('f12c02'), 'the successor DID become current before the crash');
      const recovered = await store2.privateLifecycle.recoverPendingOperations(scope, grant);
      assert.equal(recovered, 1, 'recovery must complete a prepared op whose successor is current');
      assert.deepEqual(opStates(store2), [], 'the completed prepared op row must be gone');
      await expectCode(
        () => store2.protectedPayloads.openSealed(v1Sealed),
        'denied',
        'recovery of a published successor must revoke the superseded key',
      );
      const latest = await store2.privateLifecycle.readLatestSnapshot(scope, grant, query);
      assert.equal(latest.status, 'available');
      assert.equal(Buffer.from(latest.plaintext!).toString('utf8'), V2);
      assert.deepEqual(store2.privateLifecycle.listDerivedIndexTerms(scope, clone.cloneId, worktree.worktreeId), [
        'f12r_v2_term',
      ]);
      assert.deepEqual(directoryContainsBytes(dir, V1), [], 'recovery must dispose the superseded payload');

      // Side B: v3 crashes BEFORE publish, so the successor never became current. Recovery must
      // discard the prepared op without touching the still-current v2 snapshot.
      const { token: tok2 } = await store2.issueFencingToken({
        scope,
        declaration,
        view: 'private',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });
      await assert.rejects(() => replace(store2, tok2, snapId('f12c03'), V3, ['f12r_v3_term'], '3', 'pre-publish'), /injected/i);
    } finally {
      store2.close();
    }

    const store3 = openLiveSqliteStore({ path, incarnation, cursorSecret: 's-f12r', now: clock, protectionKeyPort: keyPort });
    try {
      const recovered = await store3.privateLifecycle.recoverPendingOperations(scope, grant);
      assert.equal(recovered, 0, 'an unpublished prepared op MUST be discarded, not completed');
      assert.deepEqual(opStates(store3), [], 'the discarded prepared op row must be gone');
      const latest = await store3.privateLifecycle.readLatestSnapshot(scope, grant, query);
      assert.equal(latest.status, 'available');
      assert.equal(latest.snapshotId, snapId('f12c02'));
      assert.equal(Buffer.from(latest.plaintext!).toString('utf8'), V2);
      assert.deepEqual(store3.privateLifecycle.listDerivedIndexTerms(scope, clone.cloneId, worktree.worktreeId), [
        'f12r_v2_term',
      ]);
      assert.deepEqual(directoryContainsBytes(dir, V3), []);
    } finally {
      store3.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('Finding 12 residual MAJOR: a re-delivered capture whose own publish never happened is discarded without revoking the published key', async () => {
    const h = privateReplaceHarness('f12rd-abandoned');
    const V1 = 'FINDING12RD-ABANDONED-REDELIVERY-KEEP-111';
    const S1 = snapId('f12c11');
    let publishedKeyRef: string | null = null;
    const store1 = h.open();
    try {
      store1.declarations.register(h.scope, h.declaration);
      const tok = await h.issueToken(store1);
      const v1 = await h.replace(store1, tok, S1, V1, ['f12rd_v1_term'], '1');
      publishedKeyRef = v1.keyRef;
      assert.equal(h.activeKeyRef(store1), publishedKeyRef);

      // The SAME staged capture is re-delivered (same snapshot id, fresh seal) and this attempt's
      // publish never happens: its op carries a keyRef no record will ever hold.
      await assert.rejects(
        () => h.replace(store1, tok, S1, V1, ['f12rd_stale_term'], '1', 'pre-publish'),
        /injected/i,
      );
      assert.deepEqual(h.opStates(store1), ['prepared'], 'the abandoned attempt must leave a prepared op');
    } finally {
      store1.close();
    }

    const store2 = h.open();
    try {
      const recovered = await store2.privateLifecycle.recoverPendingOperations(h.scope, h.grant);
      const latest = await store2.privateLifecycle.readLatestSnapshot(h.scope, h.grant, h.query);
      assert.equal(latest.status, 'available', 'recovery MUST NOT revoke the key of the currently published snapshot');
      assert.equal(latest.snapshotId, S1);
      assert.equal(Buffer.from(latest.plaintext!).toString('utf8'), V1);
      assert.equal(recovered, 0, 'a prepared op whose own publish never happened MUST be discarded, not completed');
      assert.deepEqual(h.opStates(store2), [], 'the discarded prepared op row must be gone');
      assert.equal(
        h.activeKeyRef(store2),
        publishedKeyRef,
        'discarding must not point the active keyRef at a keyRef that was never published',
      );
      assert.deepEqual(store2.privateLifecycle.listDerivedIndexTerms(h.scope, h.clone.cloneId, h.worktree.worktreeId), [
        'f12rd_v1_term',
      ]);
    } finally {
      store2.close();
      h.cleanup();
    }
  }, 60_000);

  it('Finding 12 residual MAJOR: a stale prepared op of the same capture is discarded after a retry published it', async () => {
    const h = privateReplaceHarness('f12rd-retried');
    const V1 = 'FINDING12RD-RETRY-PUBLISHED-222';
    const S1 = snapId('f12c12');
    let retryKeyRef: string | null = null;
    let retrySealed!: NonNullable<
      Awaited<ReturnType<ReturnType<typeof h.open>['privateLifecycle']['replaceLatestSnapshot']>>['sealedPayload']
    >;
    const store1 = h.open();
    try {
      store1.declarations.register(h.scope, h.declaration);
      const tok = await h.issueToken(store1);
      await h.replace(store1, tok, S1, V1, ['f12rd_first_term'], '1');
      // Stale attempt at the same capture whose publish never happened.
      await assert.rejects(
        () => h.replace(store1, tok, S1, V1, ['f12rd_stale_term'], '1', 'pre-publish'),
        /injected/i,
      );
      // Retry of the same capture publishes and is promoted, so the STALE op's snapshot id still
      // matches the current record while its own publish never happened.
      const retry = await h.replace(store1, tok, S1, V1, ['f12rd_retry_term'], '2');
      retryKeyRef = retry.keyRef;
      retrySealed = retry.sealedPayload!;
      assert.equal(h.activeKeyRef(store1), retryKeyRef);
      assert.deepEqual(h.opStates(store1), ['prepared'], 'the stale prepared op must survive the retry');
    } finally {
      store1.close();
    }

    const store2 = h.open();
    try {
      const recovered = await store2.privateLifecycle.recoverPendingOperations(h.scope, h.grant);
      assert.equal(recovered, 0, 'only the attempt that published the current generation may complete its op');
      assert.deepEqual(h.opStates(store2), [], 'the stale prepared op row must be gone');
      assert.equal(h.activeKeyRef(store2), retryKeyRef, 'the phantom keyRef of the stale attempt must never be tracked');
      assert.deepEqual(store2.privateLifecycle.listDerivedIndexTerms(h.scope, h.clone.cloneId, h.worktree.worktreeId), [
        'f12rd_retry_term',
      ]);
      // The harm of the phantom keyRef: the next replacement revokes the key it finds tracked, so a
      // phantom row leaves the real superseded key decryptable forever.
      const tok = await h.issueToken(store2);
      await h.replace(store2, tok, snapId('f12c13'), 'FINDING12RD-SUCCESSOR-333', ['f12rd_v3_term'], '3');
      await expectCode(
        () => store2.protectedPayloads.openSealed(retrySealed),
        'denied',
        'the superseded key of the retried capture must be revoked by the next replacement',
      );
    } finally {
      store2.close();
      h.cleanup();
    }
  }, 60_000);

  it('round-5 MAJOR: crash inside the uncertain-publish window (after storage commit, before session save) recovers from the publish-transaction witness', async () => {
    const h = privateReplaceHarness('f12up-uncertain');
    const V1 = 'F12UP-V1-BEFORE-UNCERTAIN-111';
    const V2 = 'F12UP-V2-UNCERTAIN-PUBLISH-222';
    const recordKey = `priv-snap:${h.worktree.worktreeId}:working-tree:unstaged`;
    const currentSealed = async (store: ReturnType<typeof h.open>) => {
      const raw = await store.adapter.readCurrentRecord(
        h.scope,
        h.grant,
        privateViewName(h.clone.cloneId, h.worktree.worktreeId),
        recordKey,
      );
      const dto = decodeStoredLiveFact<LiveLocalSnapshotFactDto>(raw!);
      return dto.sealed.state === 'sealed' ? dto.sealed : null;
    };
    let v1Sealed!: NonNullable<Awaited<ReturnType<ReturnType<typeof h.open>['privateLifecycle']['replaceLatestSnapshot']>>['sealedPayload']>;
    let k1: string | null = null;
    const store1 = h.open();
    try {
      store1.declarations.register(h.scope, h.declaration);
      const tok = await h.issueToken(store1);
      const v1 = await h.replace(store1, tok, snapId('f12c21'), V1, ['f12up_v1_term'], '1');
      v1Sealed = v1.sealedPayload!;
      k1 = v1.keyRef;
      assert.equal(h.activeKeyRef(store1), k1);
      // The adapter commits the publish in SQLite, then throws BEFORE #saveSession records the
      // published outcome: the generation is current, the op is still 'prepared', the tracked
      // key still points at the superseded snapshot.
      await assert.rejects(
        () => h.replace(store1, tok, snapId('f12c22'), V2, ['f12up_v2_term'], '2', 'uncertain-publish'),
        /uncertain/i,
      );
      assert.deepEqual(h.opStates(store1), ['prepared'], 'the crash must leave the replace op prepared');
      assert.equal(h.activeKeyRef(store1), k1, 'promotion never ran, so the tracked key is still the superseded one');
      const atCrash = await store1.privateLifecycle.readLatestSnapshot(h.scope, h.grant, h.query);
      assert.equal(atCrash.snapshotId, snapId('f12c22'), 'the successor DID commit before the crash');
    } finally {
      store1.close();
    }

    const store2 = h.open();
    try {
      const recovered = await store2.privateLifecycle.recoverPendingOperations(h.scope, h.grant);
      assert.equal(recovered, 1, 'recovery must complete an op whose publish committed in the uncertain window');
      assert.deepEqual(h.opStates(store2), [], 'the recovered op row must be gone');
      const v2Sealed = await currentSealed(store2);
      assert.ok(v2Sealed, 'the current record must carry a sealed keyRef');
      assert.equal(h.activeKeyRef(store2), v2Sealed.keyRef, 'exactly one live key: the tracked ref is the published record ref');
      assert.notEqual(h.activeKeyRef(store2), k1, 'the superseded key must no longer be tracked');
      await expectCode(() => store2.protectedPayloads.openSealed(v1Sealed), 'denied', 'recovery must revoke the superseded key');
      const latest = await store2.privateLifecycle.readLatestSnapshot(h.scope, h.grant, h.query);
      assert.equal(latest.status, 'available');
      assert.equal(Buffer.from(latest.plaintext!).toString('utf8'), V2);
      assert.deepEqual(store2.privateLifecycle.listDerivedIndexTerms(h.scope, h.clone.cloneId, h.worktree.worktreeId), ['f12up_v2_term']);
      // No phantom: the next replacement must revoke the recovered successor key, not a stale ref.
      const tok2 = await h.issueToken(store2);
      await h.replace(store2, tok2, snapId('f12c23'), 'F12UP-V3-AFTER-333', ['f12up_v3_term'], '3');
      await expectCode(() => store2.protectedPayloads.openSealed(v2Sealed), 'denied', 'the next replacement must revoke the recovered successor key');
    } finally {
      store2.close();
      h.cleanup();
    }
  }, 60_000);

  it('round-5 crash-point matrix: every publish window recovers to exactly one live key with no phantom ref', async () => {
    const h = privateReplaceHarness('f12mx-matrix');
    const V1 = 'MX-V1-111';
    const V2 = 'MX-V2-222';
    const V3 = 'MX-V3-SAME-CAPTURE-333';
    const recordKey = `priv-snap:${h.worktree.worktreeId}:working-tree:unstaged`;
    const currentSealed = async (store: ReturnType<typeof h.open>) => {
      const raw = await store.adapter.readCurrentRecord(h.scope, h.grant, privateViewName(h.clone.cloneId, h.worktree.worktreeId), recordKey);
      const dto = decodeStoredLiveFact<LiveLocalSnapshotFactDto>(raw!);
      return dto.sealed.state === 'sealed' ? dto.sealed : null;
    };
    const terms = (store: ReturnType<typeof h.open>) => store.privateLifecycle.listDerivedIndexTerms(h.scope, h.clone.cloneId, h.worktree.worktreeId);
    const latestText = async (store: ReturnType<typeof h.open>) => {
      const latest = await store.privateLifecycle.readLatestSnapshot(h.scope, h.grant, h.query);
      assert.equal(latest.status, 'available');
      return Buffer.from(latest.plaintext!).toString('utf8');
    };
    let store = h.open();
    try {
      store.declarations.register(h.scope, h.declaration);
      const tok = await h.issueToken(store);
      await h.replace(store, tok, snapId('f12c31'), V1, ['mx_v1_term'], '1');
      // Window 1: crash BEFORE publish — the attempt never became current, recovery discards it.
      await assert.rejects(() => h.replace(store, tok, snapId('f12c32'), 'MX-NEVER-999', ['mx_never_term'], '2', 'pre-publish'), /injected/i);
      assert.deepEqual(h.opStates(store), ['prepared']);
    } finally {
      store.close();
    }
    store = h.open();
    try {
      assert.equal(await store.privateLifecycle.recoverPendingOperations(h.scope, h.grant), 0, 'before-publish op must be discarded');
      assert.equal(h.activeKeyRef(store), (await currentSealed(store))?.keyRef, 'the live key is still the V1 record key');
      assert.equal(await latestText(store), V1);
      assert.deepEqual(terms(store), ['mx_v1_term']);
      // Window 2: crash INSIDE the uncertain-publish window (committed, session not saved).
      const tok = await h.issueToken(store);
      await assert.rejects(() => h.replace(store, tok, snapId('f12c33'), V2, ['mx_v2_term'], '3', 'uncertain-publish'), /uncertain/i);
      assert.deepEqual(h.opStates(store), ['prepared']);
    } finally {
      store.close();
    }
    store = h.open();
    let v2Sealed!: NonNullable<Awaited<ReturnType<typeof currentSealed>>>;
    let k3: string | null = null;
    try {
      assert.equal(await store.privateLifecycle.recoverPendingOperations(h.scope, h.grant), 1, 'uncertain-publish op must complete');
      v2Sealed = (await currentSealed(store))!;
      assert.equal(h.activeKeyRef(store), v2Sealed.keyRef, 'tracked ref is the published V2 record ref, no phantom');
      assert.equal(await latestText(store), V2);
      assert.deepEqual(terms(store), ['mx_v2_term']);
      // Window 3: crash AFTER the session save but BEFORE promotion to 'published'.
      const tok = await h.issueToken(store);
      await assert.rejects(() => h.replace(store, tok, snapId('f12c34'), V3, ['mx_v3_term'], '4', 'after-publish-before-promotion'), /injected/i);
      assert.deepEqual(h.opStates(store), ['prepared']);
    } finally {
      store.close();
    }
    store = h.open();
    try {
      assert.equal(await store.privateLifecycle.recoverPendingOperations(h.scope, h.grant), 1, 'published-before-promotion op must complete');
      k3 = (await currentSealed(store))?.keyRef ?? null;
      assert.equal(h.activeKeyRef(store), k3);
      await expectCode(() => store.protectedPayloads.openSealed(v2Sealed), 'denied', 'recovery must revoke the V2 key');
      assert.equal(await latestText(store), V3);
      assert.deepEqual(terms(store), ['mx_v3_term']);
      // Window 4a: same-capture re-delivery ABANDONED before publish — discarded, V3 key untouched.
      const tok = await h.issueToken(store);
      await assert.rejects(() => h.replace(store, tok, snapId('f12c34'), V3, ['mx_stale_term'], '5', 'pre-publish'), /injected/i);
      assert.deepEqual(h.opStates(store), ['prepared']);
    } finally {
      store.close();
    }
    store = h.open();
    try {
      assert.equal(await store.privateLifecycle.recoverPendingOperations(h.scope, h.grant), 0, 'abandoned re-delivery must be discarded');
      assert.equal(h.activeKeyRef(store), k3, 'the published V3 key must remain the only tracked key');
      assert.equal(await latestText(store), V3);
      assert.deepEqual(terms(store), ['mx_v3_term']);
      // Window 4b: same-capture stale op left behind, then a RETRY of the capture publishes.
      const tok = await h.issueToken(store);
      await assert.rejects(() => h.replace(store, tok, snapId('f12c34'), V3, ['mx_stale_term'], '6', 'pre-publish'), /injected/i);
      const retry = await h.replace(store, tok, snapId('f12c34'), V3, ['mx_retry_term'], '7');
      assert.equal(h.activeKeyRef(store), retry.keyRef);
      assert.deepEqual(h.opStates(store), ['prepared'], 'the stale op survives the successful retry');
    } finally {
      store.close();
    }
    store = h.open();
    try {
      assert.equal(await store.privateLifecycle.recoverPendingOperations(h.scope, h.grant), 0, 'stale same-capture op must be discarded after retry');
      assert.deepEqual(h.opStates(store), []);
      const retrySealedNow = (await currentSealed(store))!;
      assert.equal(h.activeKeyRef(store), retrySealedNow.keyRef, 'no phantom ref from the stale attempt');
      assert.equal(await latestText(store), V3);
      assert.deepEqual(terms(store), ['mx_retry_term']);
      // No phantom: the next replacement revokes the retry key (the one live key), nothing else.
      const tok = await h.issueToken(store);
      await h.replace(store, tok, snapId('f12c35'), 'MX-V4-444', ['mx_v4_term'], '8');
      await expectCode(() => store.protectedPayloads.openSealed(retrySealedNow), 'denied', 'next replacement must revoke the retry key');
    } finally {
      store.close();
      h.cleanup();
    }
  }, 60_000);

  it('Finding 12 recovery authority: recovery requires read up front and is denied before any durable op is processed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-f12-auth-'));
    const path = join(dir, 'live-f12-auth.db');
    const scope = { tenantId: 'tenant-f12auth', workspaceId: 'ws-f12auth' };
    const grant = grantFor({
      token: 'g-live-f12auth',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const maintainOnly = grantFor({
      token: 'g-live-f12auth-maint',
      moduleId: 'engram-live',
      scope,
      operations: ['maintain'],
    });
    const clock = () => new Date(Date.parse('2026-12-16T10:10:00.000Z')).toISOString();
    const purgeTarget = makeDeclarationFixture(scope.tenantId, 'repo-f12a');
    const replaceTarget = makeDeclarationFixture(scope.tenantId, 'repo-f12b');
    const keyPort = createInMemoryKeyProtectionPort();
    const opStates = (store: ReturnType<typeof openLiveSqliteStore>): readonly string[] =>
      (
        store.kernel.engine.db
          .prepare('SELECT op_kind AS opKind, state FROM cm_live_private_ops ORDER BY rowid ASC')
          .all() as unknown as readonly { opKind: string; state: string }[]
      ).map((row) => `${row.opKind}:${row.state}`);
    const replaceAt = async (
      store: ReturnType<typeof openLiveSqliteStore>,
      fixture: typeof purgeTarget,
      token: Awaited<ReturnType<ReturnType<typeof openLiveSqliteStore>['issueFencingToken']>>['token'],
      payload: string,
      injectFailureAfterStep?: 'publish',
    ) =>
      store.privateLifecycle.replaceLatestSnapshot(
        scope,
        grant,
        {
          declaration: fixture.declaration,
          cloneId: fixture.clone.cloneId,
          worktreeId: fixture.worktree.worktreeId,
          snapshotId: snapId('f12a01'),
          kind: 'working-tree',
          diffKind: 'unstaged',
          plaintextPayload: Buffer.from(payload, 'utf8'),
          derivedIndexTerms: ['f12auth_term'],
          frontierVersion: '1',
        },
        token,
        injectFailureAfterStep ? { injectFailureAfterStep } : undefined,
      );

    let purgeSealed!: NonNullable<Awaited<ReturnType<typeof replaceAt>>['sealedPayload']>;
    const store1 = openLiveSqliteStore({ path, incarnation: 'live-f12auth-inc-1', cursorSecret: 's-f12auth', now: clock, protectionKeyPort: keyPort });
    try {
      store1.declarations.register(scope, purgeTarget.declaration);
      store1.declarations.register(scope, replaceTarget.declaration);
      const purgeTok = (
        await store1.issueFencingToken({ scope, declaration: purgeTarget.declaration, view: 'private', ownerId: grant.principalId, ttlMs: 120_000 })
      ).token;
      const replaceTok = (
        await store1.issueFencingToken({ scope, declaration: replaceTarget.declaration, view: 'private', ownerId: grant.principalId, ttlMs: 120_000 })
      ).token;
      purgeSealed = (await replaceAt(store1, purgeTarget, purgeTok, 'F12AUTH-PURGE-TARGET-111')).sealedPayload!;
      await replaceAt(store1, replaceTarget, replaceTok, 'F12AUTH-REPLACE-BASE-222');
      // A published-but-unpromoted replacement ranks BEFORE the purge op staged with the withdrawal.
      await assert.rejects(
        () => replaceAt(store1, replaceTarget, replaceTok, 'F12AUTH-REPLACE-SUCCESSOR-333', 'publish'),
        /injected/i,
      );
      await assert.rejects(
        () =>
          store1.privateLifecycle.unregisterAndPurgePrivate(scope, grant, {
            declarationId: purgeTarget.declaration.declarationId,
            tenant: scope.tenantId,
            cloneId: purgeTarget.clone.cloneId,
            worktreeId: purgeTarget.worktree.worktreeId,
            declarationRevision: purgeTarget.declaration.declarationRevision,
            reason: 'workspace-remove',
            requestPrivatePurge: {
              purgePrivateSnapshots: true,
              purgeDerivedIndexes: true,
              revokeDecryptability: true,
              preserveCommittedHistory: true,
            },
          }, { injectFailureAfterStep: 'withdraw-committed' }),
        /injected/i,
      );
      assert.deepEqual(opStates(store1), ['replace:published', 'purge:pending']);
    } finally {
      store1.close();
    }

    const store2 = openLiveSqliteStore({ path, incarnation: 'live-f12auth-inc-1', cursorSecret: 's-f12auth', now: clock, protectionKeyPort: keyPort });
    try {
      await expectCode(
        () => store2.privateLifecycle.recoverPendingOperations(scope, maintainOnly),
        'denied',
        'recovery reads the publish witness, so a maintain-only grant must be denied before any op is processed',
      );
      assert.deepEqual(
        opStates(store2),
        ['replace:published', 'purge:pending'],
        'a denied recovery pass must leave every durable op untouched',
      );
      assert.ok(
        (await store2.protectedPayloads.openSealed(purgeSealed)).byteLength > 0,
        'a denied recovery pass must not revoke the withdrawn declaration key',
      );
      assert.equal(await store2.privateLifecycle.recoverPendingOperations(scope, grant), 2);
      assert.deepEqual(opStates(store2), []);
      await expectCode(
        () => store2.protectedPayloads.openSealed(purgeSealed),
        'denied',
        'the authorized recovery pass must still purge the withdrawn declaration',
      );
    } finally {
      store2.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  /**
   * Round-6 MAJOR regression matrix: a replacement that dies inside its publish window and a
   * withdrawal that dies right after its commit, on the SAME worktree. The withdrawal commits the
   * private visibility barrier together with its purge op, so the replace op written first is now
   * covered by a barrier: recovery must purge the withdrawn view instead of replaying the
   * superseded replacement, whose publish-witness pointer read is denied on that view.
   */
  const replaceThenWithdrawRecovery = async (
    label: string,
    injectFailureAfterStep: 'pre-publish' | 'uncertain-publish',
  ): Promise<void> => {
    const h = privateReplaceHarness(label);
    const privView = privateViewName(h.clone.cloneId, h.worktree.worktreeId);
    const recordKey = `priv-snap:${h.worktree.worktreeId}:working-tree:unstaged`;
    type Store = ReturnType<typeof h.open>;
    const opLog = (store: Store): readonly string[] =>
      (
        store.kernel.engine.db
          .prepare('SELECT op_kind AS opKind, state FROM cm_live_private_ops ORDER BY rowid ASC')
          .all() as unknown as readonly { opKind: string; state: string }[]
      ).map((row) => `${row.opKind}:${row.state}`);
    const viewRows = (store: Store): number =>
      Number(
        (
          store.kernel.engine.db
            .prepare('SELECT COUNT(*) AS c FROM cm_gen_views WHERE view_name = ?')
            .get(privView) as { c: number }
        ).c,
      );
    const revocation: DeclarationRevocationDto = {
      declarationId: h.declaration.declarationId,
      tenant: h.scope.tenantId,
      cloneId: h.clone.cloneId,
      worktreeId: h.worktree.worktreeId,
      declarationRevision: h.declaration.declarationRevision,
      reason: 'workspace-remove',
      requestPrivatePurge: {
        purgePrivateSnapshots: true,
        purgeDerivedIndexes: true,
        revokeDecryptability: true,
        preserveCommittedHistory: true,
      },
    };
    let baseSealed: Parameters<Store['protectedPayloads']['openSealed']>[0] | null = null;
    const store1 = h.open();
    try {
      store1.declarations.register(h.scope, h.declaration);
      const tok = await h.issueToken(store1);
      baseSealed = (await h.replace(store1, tok, snapId('f12r61'), `${label}-BASE-111`, [`${label}_base_term`], '1')).sealedPayload;
      assert.ok(baseSealed, 'the base replacement must seal its payload');
      // The successor attempt dies inside its publish window, leaving its durable op on this worktree.
      await assert.rejects(
        () => h.replace(store1, tok, snapId('f12r62'), `${label}-NEXT-222`, [`${label}_next_term`], '2', injectFailureAfterStep),
        /injected|uncertain/i,
      );
      assert.deepEqual(opLog(store1), ['replace:prepared'], 'the crashed replacement must leave its op durable');
      // The declaration is then withdrawn on the SAME worktree: barrier and purge op commit together,
      // the purge body never runs.
      await assert.rejects(
        () =>
          store1.privateLifecycle.unregisterAndPurgePrivate(h.scope, h.grant, revocation, {
            injectFailureAfterStep: 'withdraw-committed',
          }),
        /injected/i,
      );
      assert.deepEqual(opLog(store1), ['replace:prepared', 'purge:pending'], 'the purge op ranks after the replace op');
    } finally {
      store1.close();
    }

    const store2 = h.open();
    try {
      // RED before the fix: the replace op is replayed first and its publish witness is read through
      // a barrier-checked pointer, which the committed withdrawal denies, so the purge never runs.
      assert.equal(
        await store2.privateLifecycle.recoverPendingOperations(h.scope, h.grant),
        1,
        'recovery must purge the withdrawn worktree instead of wedging on its superseded replacement',
      );
      assert.deepEqual(opLog(store2), [], 'the purge must discard the replace op of the same worktree');
      assert.equal(viewRows(store2), 0, 'the withdrawn private view must be physically purged');
      assert.equal(
        await store2.adapter.readCurrentRecord(h.scope, h.grant, privView, recordKey),
        null,
        'the purged private view must expose no record',
      );
      assert.deepEqual(
        store2.privateLifecycle.listDerivedIndexTerms(h.scope, h.clone.cloneId, h.worktree.worktreeId),
        [],
        'the purge must empty the derived index of the withdrawn worktree',
      );
      assert.equal(h.activeKeyRef(store2), null, 'the purge must drop every active key row of the withdrawn worktree');
      await expectCode(
        () => store2.protectedPayloads.openSealed(baseSealed!),
        'denied',
        'the purge must revoke every key of the withdrawn worktree',
      );
      assert.equal(
        await store2.privateLifecycle.recoverPendingOperations(h.scope, h.grant),
        0,
        'a second recovery pass must be a no-op, never a wedge',
      );
    } finally {
      store2.close();
      h.cleanup();
    }
  };

  it('round-6 MAJOR: a pre-publish replacement op precedes the purge of its withdrawn worktree', async () => {
    await replaceThenWithdrawRecovery('f12r6-pre', 'pre-publish');
  }, 60_000);

  it('round-6 MAJOR: an uncertain-publish replacement op precedes the purge of its withdrawn worktree', async () => {
    await replaceThenWithdrawRecovery('f12r6-unc', 'uncertain-publish');
  }, 60_000);

  /**
   * Round-7 MAJOR regression matrix: the FIRST replacement of a target (no prior active key row for
   * it) dies inside its publish window, then the same worktree is withdrawn before that successor is
   * promoted. `cm_live_private_active_keys` therefore holds no row for the target when the purge
   * runs, so the discarded replace op is the only remaining record of the keyRefs it minted: unless
   * the purge revokes them from the op payload, the committed sealed envelope stays decryptable
   * while the purge reports `decryptabilityRevoked: true`.
   */
  const firstReplaceThenWithdrawRecovery = async (
    label: string,
    injectFailureAfterStep: 'uncertain-publish' | 'after-publish-before-promotion' | 'publish',
  ): Promise<void> => {
    const h = privateReplaceHarness(label);
    const privView = privateViewName(h.clone.cloneId, h.worktree.worktreeId);
    const recordKey = `priv-snap:${h.worktree.worktreeId}:working-tree:unstaged`;
    type Store = ReturnType<typeof h.open>;
    const opLog = (store: Store): readonly string[] =>
      (
        store.kernel.engine.db
          .prepare('SELECT op_kind AS opKind, state FROM cm_live_private_ops ORDER BY rowid ASC')
          .all() as unknown as readonly { opKind: string; state: string }[]
      ).map((row) => `${row.opKind}:${row.state}`);
    const viewRows = (store: Store): number =>
      Number(
        (
          store.kernel.engine.db
            .prepare('SELECT COUNT(*) AS c FROM cm_gen_views WHERE view_name = ?')
            .get(privView) as { c: number }
        ).c,
      );
    const crashedOpState = injectFailureAfterStep === 'publish' ? 'replace:published' : 'replace:prepared';
    const revocation: DeclarationRevocationDto = {
      declarationId: h.declaration.declarationId,
      tenant: h.scope.tenantId,
      cloneId: h.clone.cloneId,
      worktreeId: h.worktree.worktreeId,
      declarationRevision: h.declaration.declarationRevision,
      reason: 'workspace-remove',
      requestPrivatePurge: {
        purgePrivateSnapshots: true,
        purgeDerivedIndexes: true,
        revokeDecryptability: true,
        preserveCommittedHistory: true,
      },
    };
    let firstSealed!: Parameters<Store['protectedPayloads']['openSealed']>[0];
    const store1 = h.open();
    try {
      store1.declarations.register(h.scope, h.declaration);
      const tok = await h.issueToken(store1);
      // FIRST replacement of this target: no prior active key row exists for it.
      await assert.rejects(
        () => h.replace(store1, tok, snapId('f12r71'), `${label}-FIRST-111`, [`${label}_first_term`], '1', injectFailureAfterStep),
        /injected|uncertain/i,
      );
      assert.deepEqual(opLog(store1), [crashedOpState], 'the crashed first replacement must leave its op durable');
      assert.equal(h.activeKeyRef(store1), null, 'a first replacement promotes no active key row for its target');
      // The committed envelope is decryptable right up to the withdrawal: that is the key the purge owes.
      const committed = await store1.privateLifecycle.readLatestSnapshot(h.scope, h.grant, h.query);
      assert.equal(committed.status, 'available', 'the committed sealed envelope must be decryptable before the withdrawal');
      const raw = await store1.adapter.readCurrentRecord(h.scope, h.grant, privView, recordKey);
      assert.ok(raw, 'the crashed first replacement must have committed its sealed payload');
      const dto = decodeStoredLiveFact<LiveLocalSnapshotFactDto>(raw);
      if (dto.sealed.state !== 'sealed') assert.fail('the first replacement must seal its payload');
      firstSealed = dto.sealed;
      // The declaration is then withdrawn on the SAME worktree: barrier and purge op commit together,
      // the purge body never runs.
      await assert.rejects(
        () =>
          store1.privateLifecycle.unregisterAndPurgePrivate(h.scope, h.grant, revocation, {
            injectFailureAfterStep: 'withdraw-committed',
          }),
        /injected/i,
      );
      assert.deepEqual(opLog(store1), [crashedOpState, 'purge:pending'], 'the purge op ranks after the replace op');
    } finally {
      store1.close();
    }

    const store2 = h.open();
    try {
      assert.equal(
        await store2.privateLifecycle.recoverPendingOperations(h.scope, h.grant),
        1,
        'recovery must purge the withdrawn worktree instead of replaying its first replacement',
      );
      assert.deepEqual(opLog(store2), [], 'the purge must discard the replace op of the same worktree');
      assert.equal(viewRows(store2), 0, 'the withdrawn private view must be physically purged');
      assert.deepEqual(
        store2.privateLifecycle.listDerivedIndexTerms(h.scope, h.clone.cloneId, h.worktree.worktreeId),
        [],
        'the purge must leave no derived index term',
      );
      assert.equal(h.activeKeyRef(store2), null, 'the purge must leave no active key row');
      // RED before the fix: no active key row ever existed for this target, so only the discarded op
      // payload named the minted keyRefs and the purge left them live.
      await expectCode(
        () => store2.protectedPayloads.openSealed(firstSealed),
        'denied',
        'the purge must revoke the key of a discarded first replacement, whatever its op state',
      );
      assert.equal(
        await store2.privateLifecycle.recoverPendingOperations(h.scope, h.grant),
        0,
        'a second recovery pass must be a no-op, never a wedge',
      );
    } finally {
      store2.close();
      h.cleanup();
    }
  };

  it('round-7 MAJOR: a discarded first uncertain-publish replacement still loses its key on purge', async () => {
    await firstReplaceThenWithdrawRecovery('f12r7-unc', 'uncertain-publish');
  }, 60_000);

  it('round-7 MAJOR: a discarded first after-publish replacement still loses its key on purge', async () => {
    await firstReplaceThenWithdrawRecovery('f12r7-post', 'after-publish-before-promotion');
  }, 60_000);

  it('round-7 MAJOR: a discarded first published replacement still loses its key on purge', async () => {
    await firstReplaceThenWithdrawRecovery('f12r7-pub', 'publish');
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
            injectFailureAfterStep: 'withdraw-committed',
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
