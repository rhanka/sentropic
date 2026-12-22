// Row 21 (L4b-S) — Content protection on real SQLite:
// DB, WAL, search, temp, logs and backups contain no fixture plaintext,
// pre-persistence secret/path exclusion withholds before sealing, capture instability
// stays visible, and purge revokes decryptability (including pre-purge backups)
// while committed history survives (SPEC_LIVE §§8, 10; plan/09 L4b-S).
//
// Plan/09 L4b-S named RED:
//   "real SQLite DB WAL search temp logs and backups contain no fixture plaintext and purge revokes decryptability"

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import { toCommitAndChangedFileFacts } from '@sentropic/engram-live';
import {
  buildGenerationCompletionMessage,
  buildLiveFactBatch,
  committedViewName,
  containsSecretText,
  createGenerationCorrelation,
  createInMemoryKeyProtectionPort,
  decodeStoredLiveFact,
  evaluatePrePersistencePolicy,
  isProtectedLocalPath,
  LIVE_CONTRACT_VERSION,
  LIVE_POLICY_VERSION,
  LIVE_PRODUCER_NAME,
  openLiveSqliteStore,
  sanitizeLiveDiagnostic,
  storageKeyForLiveFact,
  type BatchDeliveryReceiptDto,
  type ContentProtectionKeyPort,
  type LiveCommitFactDto,
  type LiveScope,
  type LiveSealedPayloadEnvelope,
  type LiveStorageDiagnosticEvent,
} from '../src/live/index.js';
import { maskSecretText } from '../src/live/protected-payload.js';
import { createInMemoryPrivateKeyProvider } from '../src/storage/sqlite/index.js';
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
    principal: 'principal-l4bs',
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
    author: { name: 'Alice', email: 'alice@example.com', unixSeconds: 1700003000, offsetMinutes: 0 },
    committer: { name: 'Alice', email: 'alice@example.com', unixSeconds: 1700003000, offsetMinutes: 0 },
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

const scanTreeForNeedles = (rootDir: string, needles: readonly string[]): { file: string; needle: string }[] => {
  const hits: { file: string; needle: string }[] = [];
  const encoded = needles.map((n) => ({ needle: n, buf: Buffer.from(n, 'utf8') }));
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        const bytes = readFileSync(full);
        for (const item of encoded) {
          if (bytes.includes(item.buf)) {
            hits.push({ file: full, needle: item.needle });
          }
        }
      }
    }
  };
  walk(rootDir);
  return hits;
};

const createSpyKeyPort = () => {
  const inner = createInMemoryKeyProtectionPort();
  let sealCalls = 0;
  let openCalls = 0;
  const port: ContentProtectionKeyPort & {
    setAvailable(next: boolean): void;
    sealCallCount(): number;
    openCallCount(): number;
    activeKeyCount(): number;
  } = {
    isAvailable: () => inner.isAvailable(),
    setAvailable: (next) => inner.setAvailable(next),
    sealCallCount: () => sealCalls,
    openCallCount: () => openCalls,
    activeKeyCount: () => inner.activeKeyCount(),
    async seal(targetKey, plaintext) {
      sealCalls += 1;
      return inner.seal(targetKey, plaintext);
    },
    async open(envelope) {
      openCalls += 1;
      return inner.open(envelope);
    },
    openSync: inner.openSync ? (envelope) => inner.openSync!(envelope) : undefined,
    revokeKeyRef: (keyRef) => inner.revokeKeyRef(keyRef),
    revokeTarget: (targetKey) => inner.revokeTarget(targetKey),
    disposableFingerprint: (viewKey, data) => inner.disposableFingerprint(viewKey, data),
    revokeViewKey: (viewKey) => inner.revokeViewKey(viewKey),
    privateKeyProvider: inner.privateKeyProvider,
  };
  return port;
};

describe('Row 21 (L4b-S) — Content protection on real SQLite', () => {
  // Plan/09 L4b-S named RED
  it('real SQLite DB WAL search temp logs and backups contain no fixture plaintext and purge revokes decryptability', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-l4bs-protection-'));
    const dbPath = join(dir, 'live-protected.db');
    const backupDir = join(dir, 'backups');
    const backupPath = join(dir, 'backups-pre-purge.db');
    const tempScratchPath = join(dir, 'temp-capture-scratch.tmp');
    const scope = { tenantId: 'tenant-l4bs', workspaceId: 'ws-l4bs' };
    const grant = grantFor({
      token: 'g-l4bs-1',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T09:00:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone, worktree } = makeDeclarationFixture(scope.tenantId, 'repo-l4bs');

    // Synthetic fixture sentinels (never real secrets)
    const LOCAL_HUNK_PLAINTEXT = 'FIXTURE-UNCOMMITTED-HUNK-PLAINTEXT-ALPHA-948271';
    const DERIVED_SEARCH_TERM_1 = 'fixturePrivateSymbolIdentifierOmega771';
    const DERIVED_SEARCH_TERM_2 = 'fixturePrivateCitationTokenSigma882';
    const SUPERSEDED_HUNK_PLAINTEXT = 'FIXTURE-SUPERSEDED-DRAFT-BETA-552109';
    const SUPERSEDED_TERM = 'fixtureSupersededSymbolZeta331';
    const SYNTHETIC_SECRET_TOKEN = 'ghp_SyntheticFixtureToken0123456789ABCDEFGH';
    const PROTECTED_ENV_PLAINTEXT = 'DATABASE_URL=postgres://fixture:fixture@localhost/db';
    const UNSTABLE_PLAINTEXT = 'FIXTURE-UNSTABLE-CAPTURE-BODY-MUST-NOT-PERSIST-661';

    const ALL_FORBIDDEN_NEEDLES = [
      LOCAL_HUNK_PLAINTEXT,
      DERIVED_SEARCH_TERM_1,
      DERIVED_SEARCH_TERM_2,
      SUPERSEDED_HUNK_PLAINTEXT,
      SUPERSEDED_TERM,
      SYNTHETIC_SECRET_TOKEN,
      PROTECTED_ENV_PLAINTEXT,
      UNSTABLE_PLAINTEXT,
    ] as const;

    const diagnosticLog: LiveStorageDiagnosticEvent[] = [];
    const keyPort = createSpyKeyPort();
    const privateKeyProvider = createInMemoryPrivateKeyProvider();
    const store = openLiveSqliteStore({
      path: dbPath,
      incarnation: 'l4bs-inc-1',
      cursorSecret: 's-l4bs',
      now: clock,
      protectionKeyPort: keyPort,
      privateKeyProvider,
      onDiagnostic: (evt) => diagnosticLog.push(evt),
    });

    let capturedPrePurgeEnvelope: LiveSealedPayloadEnvelope | null = null;
    let committedFactKey = '';

    try {
      // Confirm SQLite temp_store is MEMORY and no plaintext FTS table exists over private data
      const tempStoreRow = store.kernel.engine.db.prepare('PRAGMA temp_store').get() as { temp_store?: number };
      assert.equal(Number(tempStoreRow.temp_store), 2, 'SQLite temp_store must be MEMORY (2)');
      const ftsTables = store.kernel.engine.db
        .prepare("SELECT name FROM sqlite_master WHERE sql LIKE '%fts%' AND name LIKE '%private%'")
        .all();
      assert.equal(ftsTables.length, 0, 'no plaintext FTS table may exist over private state');
      const keyStoreTables = store.kernel.engine.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cm_gen_private_keys'")
        .all();
      assert.equal(keyStoreTables.length, 0, 'no key store table may exist inside SQLite (keys belong to L4b-H outside DB)');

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

      // 1. Publish committed history (must survive private purge)
      const committedFact = makeCommitFact(clone.cloneId, 'c4b1', 'committed baseline survives private purge');
      committedFactKey = storageKeyForLiveFact(committedFact);
      const bCommit = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000005001',
        batchId: 'batch:0000005001',
        facts: [committedFact],
      });
      const rCommit = await store.adapter.deliverBatch(scope, grant, bCommit, commitTok);
      await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(bCommit.generationId, bCommit.scope, declaration, [rCommit], nowMs),
        commitTok,
      );

      // 2. Store superseded local snapshot v1, then replace with v2 (latest-only + encrypted derived search)
      const v1 = await store.privateLifecycle.replaceLatestSnapshot(
        scope,
        grant,
        {
          declaration,
          cloneId: clone.cloneId,
          worktreeId: worktree.worktreeId,
          snapshotId: snapId('4b01'),
          kind: 'working-tree',
          diffKind: 'unstaged',
          path: 'src/auth.ts',
          plaintextPayload: Buffer.from(SUPERSEDED_HUNK_PLAINTEXT, 'utf8'),
          derivedIndexTerms: [SUPERSEDED_TERM],
          frontierVersion: '1',
        },
        privTok,
      );
      assert.equal(v1.sealedState, 'sealed');
      assert.equal(v1.coverageState, 'current');

      const v2 = await store.privateLifecycle.replaceLatestSnapshot(
        scope,
        grant,
        {
          declaration,
          cloneId: clone.cloneId,
          worktreeId: worktree.worktreeId,
          snapshotId: snapId('4b02'),
          kind: 'working-tree',
          diffKind: 'unstaged',
          path: 'src/auth.ts',
          plaintextPayload: Buffer.from(LOCAL_HUNK_PLAINTEXT, 'utf8'),
          derivedIndexTerms: [DERIVED_SEARCH_TERM_1, DERIVED_SEARCH_TERM_2],
          frontierVersion: '2',
        },
        privTok,
      );
      assert.equal(v2.sealedState, 'sealed');
      assert.equal(v2.retiredSuperseded, true);
      assert.equal(v2.revokedDecryptability, true);
      capturedPrePurgeEnvelope = v2.sealedPayload;
      assert.ok(capturedPrePurgeEnvelope !== null);

      // Superseded v1 payload is immediately undecryptable
      await expectCode(
        () => store.protectedPayloads.openSealed(v1.sealedPayload!),
        'denied',
        'superseded snapshot keyRef must be revoked',
      );

      // Protected blind-index search works while key is active, WITHOUT storing plaintext terms in SQLite
      const hits1 = await store.privateLifecycle.searchDerivedIndex(
        scope,
        clone.cloneId,
        worktree.worktreeId,
        DERIVED_SEARCH_TERM_1,
      );
      assert.equal(hits1.length, 1);
      assert.equal(hits1[0]!.snapshotId, snapId('4b02'));
      const staleHits = await store.privateLifecycle.searchDerivedIndex(
        scope,
        clone.cloneId,
        worktree.worktreeId,
        SUPERSEDED_TERM,
      );
      assert.equal(staleHits.length, 0);

      // 3. Pre-persistence secret detection & protected path exclusion -> 0 seal calls, metadata-only
      const sealsBeforeSecret = keyPort.sealCallCount();
      const secretRes = await store.privateLifecycle.replaceLatestSnapshot(
        scope,
        grant,
        {
          declaration,
          cloneId: clone.cloneId,
          worktreeId: worktree.worktreeId,
          snapshotId: snapId('4b03'),
          kind: 'index',
          diffKind: 'staged',
          path: 'src/config.ts',
          plaintextPayload: Buffer.from(`const token = "${SYNTHETIC_SECRET_TOKEN}";`, 'utf8'),
          derivedIndexTerms: [SYNTHETIC_SECRET_TOKEN],
          frontierVersion: '3',
        },
        privTok,
      );
      assert.equal(secretRes.sealedState, 'metadata-only');
      assert.equal(secretRes.coverageState, 'unavailable');
      assert.equal(secretRes.coverageReason, 'policy-withheld');
      assert.ok(secretRes.policyRule);
      assert.equal(
        keyPort.sealCallCount(),
        sealsBeforeSecret,
        'detected secret must be excluded BEFORE calling keyPort.seal',
      );

      const envRes = await store.privateLifecycle.replaceLatestSnapshot(
        scope,
        grant,
        {
          declaration,
          cloneId: clone.cloneId,
          worktreeId: worktree.worktreeId,
          snapshotId: snapId('4b04'),
          kind: 'index',
          diffKind: 'conflict',
          path: '.env.local',
          plaintextPayload: Buffer.from(PROTECTED_ENV_PLAINTEXT, 'utf8'),
          derivedIndexTerms: ['DATABASE_URL'],
          frontierVersion: '4',
        },
        privTok,
      );
      assert.equal(envRes.sealedState, 'metadata-only');
      assert.equal(envRes.coverageState, 'unavailable');
      assert.equal(envRes.coverageReason, 'policy-withheld');
      assert.equal(
        keyPort.sealCallCount(),
        sealsBeforeSecret,
        'protected .env path must be excluded BEFORE calling keyPort.seal',
      );

      // 4. Unstable capture is explicitly visible without leaking plaintext
      const unstableRes = await store.privateLifecycle.replaceLatestSnapshot(
        scope,
        grant,
        {
          declaration,
          cloneId: clone.cloneId,
          worktreeId: worktree.worktreeId,
          snapshotId: snapId('4b05'),
          kind: 'index',
          diffKind: 'conflict',
          path: 'src/volatile.ts',
          plaintextPayload: Buffer.from(UNSTABLE_PLAINTEXT, 'utf8'),
          derivedIndexTerms: ['volatileSymbol'],
          frontierVersion: '5',
          captureStable: false,
          unstableReason: 'unstable-capture',
        },
        privTok,
      );
      assert.equal(unstableRes.sealedState, 'metadata-only');
      assert.equal(unstableRes.coverageState, 'unstable');
      assert.equal(unstableRes.coverageReason, 'unstable-capture');
      assert.equal(keyPort.sealCallCount(), sealsBeforeSecret);

      // 5. Register a scratch temp file (must be scrubbed and unlinked on purge)
      writeFileSync(tempScratchPath, Buffer.from(LOCAL_HUNK_PLAINTEXT, 'utf8'));
      store.kernel.purge!.registerTempFile(scope, tempScratchPath);

      // 6. Create a real SQLite backup BEFORE purge (keys stay strictly outside the backup)
      const backupReceipt = store.createBackup(backupPath);
      assert.equal(backupReceipt.backupPath, backupPath);
      assert.equal(backupReceipt.keysIncluded, false);
      assert.equal(existsSync(backupPath), true);

      // Scan DB, WAL, SHM, search tables, and backup BEFORE purge:
      // ZERO fixture plaintext anywhere except the explicitly staged tempScratchPath!
      const rawDbAndWalHits = scanTreeForNeedles(dir, ALL_FORBIDDEN_NEEDLES).filter(
        (h) => h.file !== tempScratchPath,
      );
      assert.deepEqual(
        rawDbAndWalHits,
        [],
        `DB, WAL, search or backup leaked fixture plaintext before purge: ${JSON.stringify(rawDbAndWalHits)}`,
      );

      // Scan structured diagnostic logs: ZERO fixture plaintext
      const serializedLogs = JSON.stringify(diagnosticLog);
      for (const needle of ALL_FORBIDDEN_NEEDLES) {
        assert.equal(
          serializedLogs.includes(needle),
          false,
          `diagnostic logs must not contain fixture plaintext: ${needle}`,
        );
      }
      assert.ok(diagnosticLog.length > 0, 'sanitized diagnostics must be emitted');

      // 7. Execute unregister + private purge -> revokes decryptability & scrubs temp/DB/WAL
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
      assert.equal(purgeOutcome.committedHistoryPreserved, true);

      // Post-purge: temp file is gone, entire directory (DB, WAL, temp, backup) has ZERO fixture plaintext!
      assert.equal(existsSync(tempScratchPath), false, 'registered temp file must be scrubbed and deleted on purge');
      const postPurgeHits = scanTreeForNeedles(dir, ALL_FORBIDDEN_NEEDLES);
      assert.deepEqual(
        postPurgeHits,
        [],
        `post-purge scan found plaintext across DB/WAL/temp/backup: ${JSON.stringify(postPurgeHits)}`,
      );

      // Search & derived listing return empty after purge
      const postPurgeSearch = await store.privateLifecycle.searchDerivedIndex(
        scope,
        clone.cloneId,
        worktree.worktreeId,
        DERIVED_SEARCH_TERM_1,
      );
      assert.equal(postPurgeSearch.length, 0);
      assert.equal(store.privateLifecycle.listDerivedIndexTerms(scope, clone.cloneId, worktree.worktreeId).length, 0);

      // Decryptability is revoked for previously captured ciphertext AND for the pre-purge backup!
      await expectCode(
        () => store.protectedPayloads.openSealed(capturedPrePurgeEnvelope!),
        'denied',
        'purge must revoke decryptability of previously sealed ciphertext',
      );

      // Committed history survives purge completely intact on the live store
      const committedView = committedViewName(clone.cloneId);
      const liveCommitted = await store.adapter.readCurrentRecord(scope, grant, committedView, committedFactKey);
      assert.ok(liveCommitted !== null);
      assert.equal(
        Buffer.from(decodeStoredLiveFact<LiveCommitFactDto>(liveCommitted).message).toString('utf8'),
        'committed baseline survives private purge',
      );
      assert.equal(privateKeyProvider.keyCount(), 0, 'external disposable view key must be destroyed on purge');

      // Re-scan logs after purge too
      const postPurgeLogs = JSON.stringify(diagnosticLog);
      for (const needle of ALL_FORBIDDEN_NEEDLES) {
        assert.equal(postPurgeLogs.includes(needle), false);
      }
    } finally {
      store.close();
    }

    // 8. Open the pre-purge SQLite backup with the SAME key provider (after revocation):
    //    - Backup contains committed history intact
    //    - Backup's pre-purge private ciphertext CANNOT be decrypted (cryptographic erasure!)
    const backupStore = openLiveSqliteStore({
      path: backupPath,
      incarnation: 'l4bs-inc-1',
      cursorSecret: 's-l4bs',
      now: clock,
      protectionKeyPort: keyPort,
      privateKeyProvider,
    });
    try {
      const backupKeyTables = backupStore.kernel.engine.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'cm_gen_private_keys'")
        .all();
      assert.equal(backupKeyTables.length, 0, 'backup SQLite DB must contain zero key store tables');

      const committedView = committedViewName(clone.cloneId);
      const backupCommitted = await backupStore.adapter.readCurrentRecord(scope, grant, committedView, committedFactKey);
      assert.ok(backupCommitted !== null);
      assert.equal(
        Buffer.from(decodeStoredLiveFact<LiveCommitFactDto>(backupCommitted).message).toString('utf8'),
        'committed baseline survives private purge',
      );

      // Layer 1 cryptographic erasure: external disposable view key was destroyed on purge,
      // so the pre-purge backup cannot even unseal the private view pointer/metadata!
      await expectCode(
        () =>
          backupStore.privateLifecycle.readLatestSnapshot(scope, grant, {
            cloneId: clone.cloneId,
            worktreeId: worktree.worktreeId,
            kind: 'working-tree',
            diffKind: 'unstaged',
          }),
        'unavailable',
        'pre-purge backup private view must refuse to unseal after external disposable key destruction',
      );
      // Layer 2 cryptographic erasure: even with the raw sealed payload envelope extracted from the backup,
      // payload keyRef revocation denies decryption!
      await expectCode(
        () => backupStore.protectedPayloads.openSealed(capturedPrePurgeEnvelope!),
        'denied',
        'pre-purge backup sealed payload must be undecryptable after purge key revocation',
      );
      assert.equal(
        backupStore.privateLifecycle.listDerivedIndexTerms(scope, clone.cloneId, worktree.worktreeId).length,
        0,
        'pre-purge backup derived terms must not decrypt after key revocation',
      );
    } finally {
      backupStore.close();
      rmSync(backupDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('pre-persistence policy recognizes protected paths and secret patterns deterministically without relying on gitignore', () => {
    assert.equal(isProtectedLocalPath('.env').protected, true);
    assert.equal(isProtectedLocalPath('apps/api/.env.production').protected, true);
    assert.equal(isProtectedLocalPath('certs/server.pem').protected, true);
    assert.equal(isProtectedLocalPath('ssh/id_ed25519').protected, true);
    assert.equal(isProtectedLocalPath('src/index.ts').protected, false);

    assert.equal(containsSecretText('-----BEGIN RSA PRIVATE KEY-----\nMIIE...'), true);
    assert.equal(containsSecretText('AKIAIOSFODNN7EXAMPLE'), true);
    assert.equal(containsSecretText('ghp_0123456789abcdefghijklmnopqrstuvwxyz'), true);
    assert.equal(containsSecretText('export const sum = (a: number, b: number) => a + b;'), false);

    const prevPathMatch = evaluatePrePersistencePolicy({
      path: 'src/renamed.ts',
      previousPath: '.env.local',
      plaintext: Buffer.from('export const x = 1;', 'utf8'),
    });
    assert.equal(prevPathMatch.excluded, true);
    assert.equal(prevPathMatch.surface, 'path');
  });

  it('masks every match of the secret rules, not only the first one', () => {
    const github = 'ghp_0123456789abcdefghijklmnopqrstuvwxyz';
    const aws = 'AKIAIOSFODNN7EXAMPLE';
    const two = maskSecretText(`first ${github}, then ${github} and ${aws}.`);
    assert.deepEqual(two, { text: 'first [masked], then [masked] and [masked].', masked: 3, privateKey: false });
    assert.equal(containsSecretText(two.text), false);

    // A token inside an assignment is one passage, and no part of the value stays.
    const nested = maskSecretText(`access_token=abc.def/${github} done`);
    assert.deepEqual(nested, { text: '[masked] done', masked: 1, privateKey: false });

    assert.equal(maskSecretText('-----BEGIN OPENSSH PRIVATE KEY-----\nabc').privateKey, true);
    assert.deepEqual(maskSecretText('nothing here'), { text: 'nothing here', masked: 0, privateKey: false });
  });

  it('unavailable key provider downgrades to metadata-only and content_unavailable with zero plaintext fallback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-l4bs-nokey-'));
    const dbPath = join(dir, 'live-nokey.db');
    const scope = { tenantId: 'tenant-nokey', workspaceId: 'ws-nokey' };
    const grant = grantFor({
      token: 'g-nokey',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T09:30:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone, worktree } = makeDeclarationFixture(scope.tenantId, 'repo-nokey');
    const keyPort = createSpyKeyPort();
    keyPort.setAvailable(false);

    const PLAINTEXT = 'MUST-NOT-FALLBACK-WHEN-KEY-UNAVAILABLE-88412';
    const TERM = 'unavailableKeyPrivateTerm991';

    const store = openLiveSqliteStore({
      path: dbPath,
      incarnation: 'l4bs-nokey-1',
      cursorSecret: 's-nokey',
      now: clock,
      protectionKeyPort: keyPort,
    });
    try {
      store.declarations.register(scope, declaration);
      const { token: privTok } = await store.issueFencingToken({
        scope,
        declaration,
        view: 'private',
        ownerId: grant.principalId,
        ttlMs: 60_000,
      });

      const res = await store.privateLifecycle.replaceLatestSnapshot(
        scope,
        grant,
        {
          declaration,
          cloneId: clone.cloneId,
          worktreeId: worktree.worktreeId,
          snapshotId: snapId('4b06'),
          kind: 'working-tree',
          diffKind: 'unstaged',
          path: 'src/app.ts',
          plaintextPayload: Buffer.from(PLAINTEXT, 'utf8'),
          derivedIndexTerms: [TERM],
          frontierVersion: '1',
        },
        privTok,
      );
      assert.equal(res.sealedState, 'metadata-only');
      assert.equal(res.coverageState, 'unavailable');
      assert.equal(res.coverageReason, 'key-unavailable');

      const read = await store.privateLifecycle.readLatestSnapshot(scope, grant, {
        cloneId: clone.cloneId,
        worktreeId: worktree.worktreeId,
        kind: 'working-tree',
        diffKind: 'unstaged',
      });
      assert.equal(read.status, 'content_unavailable');
      assert.equal(read.plaintext, null);

      const hits = scanTreeForNeedles(dir, [PLAINTEXT, TERM]);
      assert.deepEqual(hits, [], 'unavailable key must never leak payload or derived terms to disk');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  // GL4-FIX1 F6: diagnostics accept closed codes only; caller free text never reaches the log sink.
  it('restricts diagnostics to closed event/state/reason codes and drops free text', () => {
    const base: LiveStorageDiagnosticEvent = {
      event: 'private-snapshot-unstable',
      timestamp: '2026-12-16T00:00:00.000Z',
      scopeKey: 'store',
      state: 'unstable',
    };
    const clean = sanitizeLiveDiagnostic({ ...base, reason: 'unstable: src/auth.ts changed mid-read' });
    assert.equal(clean.event, 'private-snapshot-unstable');
    assert.equal(clean.state, 'unstable');
    assert.equal(clean.reason, undefined, 'free-text reason with a protected path must be dropped, not logged verbatim');

    const coded = sanitizeLiveDiagnostic({ ...base, reason: 'policy-withheld', rule: 'secret:aws-access-key' });
    assert.equal(coded.reason, 'policy-withheld', 'closed reason codes pass through');
    assert.equal(coded.rule, 'secret:aws-access-key', 'closed rule codes pass through');

    const unknown = sanitizeLiveDiagnostic({ ...base, event: 'some caller-invented event with spaces', state: 'free text state' });
    assert.equal(unknown.event, 'unknown', 'events outside the closed set collapse to unknown');
    assert.equal(unknown.state, undefined, 'states outside the closed set are dropped');
  });
});
