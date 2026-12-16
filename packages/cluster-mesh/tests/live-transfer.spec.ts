// Row 20 (L3a-L2) — Committed-only remote publication transfer:
// excludes all private facts/views, enforces Q6 A email policy, binds transfer
// to exact declaration/binding revisions, invalidates pending work on rebind
// without redirecting it, stops on revocation, and completes only on verified
// destination receipt (SPEC_L3A §12.4; SPEC_LIVE §10; plan/09 L3a-L2).
// Plan/09 L3a-L2 named RED:
//   "only committed authorized facts are staged for transfer and a rebind invalidates pending work without redirecting it"

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'vitest';
import { toCommitAndChangedFileFacts } from '@sentropic/engram-live';
import {
  buildGenerationCompletionMessage,
  buildLiveFactBatch,
  createGenerationCorrelation,
  createInMemoryKeyProtectionPort,
  LIVE_CONTRACT_VERSION,
  LIVE_POLICY_VERSION,
  LIVE_PRODUCER_NAME,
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
  INITIAL_BINDING_REVISION,
  INITIAL_DECLARATION_REVISION,
  type WorkspaceDeclarationDto,
} from '../src/live-storage/registration.js';
import { grantFor } from './storage/authority-corpus.js';
import { expectCode } from './storage/atomic-corpus.js';

const makeBoundDeclarationFixture = (tenant: string, suffix: string) => {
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
    principal: 'principal-xfer',
    hostFingerprint: `ws:${suffix}`,
    identityUncertainty: [],
    declarationId: declId.declarationId,
    cloneId: declId.cloneId,
    worktreeId: declId.worktreeId,
    authorizedRoots: [`/repos/${suffix}`],
    liveCapability: EXPLICIT_LIVE_CAPABILITY,
    policyVersion: LIVE_POLICY_VERSION,
    declarationRevision: INITIAL_DECLARATION_REVISION,
    serverWorkspaceId: 'srv-ws-alpha',
    serverIssuer: 'https://product-a.sentropic.test',
    bindingRevision: INITIAL_BINDING_REVISION,
  };
  return { clone, worktree, declId, declaration };
};

const makeCommitWithEmail = (cloneId: string, hexSeed: string, message: string, email: string): LiveCommitFactDto =>
  toCommitAndChangedFileFacts({
    cloneId,
    algorithm: 'sha1',
    oid: hexSeed.padEnd(40, 'a').slice(0, 40),
    tree: (`f${hexSeed}`).padEnd(40, 'b').slice(0, 40),
    parents: [],
    author: { name: 'Eve', email, unixSeconds: 1700003000, offsetMinutes: 0 },
    committer: { name: 'Eve', email, unixSeconds: 1700003000, offsetMinutes: 0 },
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

describe('L3a-L2 committed-only remote publication transfer', () => {
  // Plan/09 L3a-L2 named RED
  it('only committed authorized facts are staged for transfer and a rebind invalidates pending work without redirecting it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-transfer-'));
    const path = join(dir, 'live-transfer.db');
    const scope = { tenantId: 'tenant-x1', workspaceId: 'ws-x1' };
    const grant = grantFor({
      token: 'g-live-x1',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T09:00:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone, worktree, declId } = makeBoundDeclarationFixture(scope.tenantId, 'repo-x1');

    const keyPort = createInMemoryKeyProtectionPort();
    const store = openLiveSqliteStore({
      path,
      incarnation: 'live-x1-inc-1',
      cursorSecret: 's-x1',
      now: clock,
      protectionKeyPort: keyPort,
    });

    const RAW_EMAIL = 'eve.private@secret-corp.example';
    const PRIVATE_HUNK = 'UNCOMMITTED-PRIVATE-CONTENT-NEVER-TRANSFERRED';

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

      // 1. Publish BOTH committed facts (with raw email) AND private local snapshot on the same clone/worktree
      const commitFact = makeCommitWithEmail(clone.cloneId, '1a01', 'committed feature', RAW_EMAIL);
      const bCommit = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000005001',
        batchId: 'batch:0000005001',
        facts: [commitFact],
      });
      const rCommit = await store.adapter.deliverBatch(scope, grant, bCommit, commitTok);
      await store.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(bCommit.generationId, bCommit.scope, declaration, [rCommit], nowMs),
        commitTok,
      );

      await store.privateLifecycle.replaceLatestSnapshot(
        scope,
        grant,
        {
          declaration,
          cloneId: clone.cloneId,
          worktreeId: worktree.worktreeId,
          snapshotId: `lsnap:${'d1'.padEnd(64, '0')}`,
          kind: 'working-tree',
          diffKind: 'unstaged',
          plaintextPayload: Buffer.from(PRIVATE_HUNK, 'utf8'),
          derivedIndexTerms: ['private_local_symbol'],
          frontierVersion: '1',
        },
        privTok,
      );

      // 2. Stage transfer -> MUST contain ONLY committed facts, ZERO private facts/snapshots,
      //    and apply Q6 A email policy (raw email omitted or tenant-pseudonymized)!
      const staged = await store.transfer.stageCommittedTransfer(scope, grant, {
        declaration: declId,
        emailPolicy: 'pseudonymize',
        pseudonymSecret: 'tenant-x1-hmac-key',
      });
      assert.equal(staged.status, 'staged');
      assert.equal(staged.serverWorkspaceId, 'srv-ws-alpha');
      assert.equal(staged.serverIssuer, 'https://product-a.sentropic.test');
      assert.equal(staged.bindingRevision, 1);
      assert.equal(staged.facts.length, 1);
      assert.equal(staged.facts[0]!.kind, 'commit');

      const serializedTransfer = JSON.stringify(staged.facts);
      assert.ok(!serializedTransfer.includes(PRIVATE_HUNK), 'private local content never enters transfer');
      assert.ok(!serializedTransfer.includes('private_local_symbol'), 'private derived symbols never enter transfer');
      assert.ok(!serializedTransfer.includes(RAW_EMAIL), 'raw author/committer email never leaks in transfer');
      const transferredCommit = staged.facts[0] as LiveCommitFactDto;
      assert.ok(transferredCommit.author.email.startsWith('pseudo:'));

      // 3. Rebind declaration to a NEW destination (srv-ws-beta / bindingRevision 2):
      //    pending transfer bound to bindingRevision 1 MUST be invalidated, NEVER redirected!
      store.declarations.rebind(scope, {
        declarationId: declaration.declarationId,
        cloneId: declaration.cloneId,
        worktreeId: declaration.worktreeId,
        serverWorkspaceId: 'srv-ws-beta',
        serverIssuer: 'https://product-b.sentropic.test',
        bindingRevision: 2,
      });

      const inspectedAfterRebind = store.transfer.inspectTransfer(scope, staged.transferId);
      assert.ok(inspectedAfterRebind);
      assert.equal(inspectedAfterRebind.status, 'invalidated');
      assert.equal(inspectedAfterRebind.serverWorkspaceId, 'srv-ws-alpha', 'destination MUST NOT be redirected to srv-ws-beta');

      // Attempting to complete the invalidated transfer (either to old OR new destination) MUST be denied!
      await expectCode(
        () =>
          store.transfer.completeTransfer(scope, grant, {
            transferId: staged.transferId,
            destinationReceipt: {
              transferId: staged.transferId,
              serverWorkspaceId: 'srv-ws-beta',
              serverIssuer: 'https://product-b.sentropic.test',
              bindingRevision: 2,
              sourceGenerationId: staged.sourceGenerationId,
              payloadDigest: staged.payloadDigest,
              destinationGenerationId: 'dest-gen-1',
              destinationReceiptId: 'dest-rcpt-1',
            },
          }),
        'denied',
        'invalidated transfer cannot complete or redirect after rebind',
      );

      // 4. A fresh transfer staged AFTER rebind binds to srv-ws-beta / bindingRevision 2
      //    and completes ONLY on matching verified destination receipt!
      const freshTransfer = await store.transfer.stageCommittedTransfer(scope, grant, {
        declaration: declId,
        emailPolicy: 'omit',
      });
      assert.equal(freshTransfer.serverWorkspaceId, 'srv-ws-beta');
      assert.equal(freshTransfer.bindingRevision, 2);
      assert.equal((freshTransfer.facts[0] as LiveCommitFactDto).author.email, '');

      // Mismatched destination receipt digest is refused
      await expectCode(
        () =>
          store.transfer.completeTransfer(scope, grant, {
            transferId: freshTransfer.transferId,
            destinationReceipt: {
              transferId: freshTransfer.transferId,
              serverWorkspaceId: 'srv-ws-beta',
              serverIssuer: 'https://product-b.sentropic.test',
              bindingRevision: 2,
              sourceGenerationId: freshTransfer.sourceGenerationId,
              payloadDigest: '0'.repeat(64),
              destinationGenerationId: 'dest-gen-2',
              destinationReceiptId: 'dest-rcpt-2',
            },
          }),
        'invalid-command',
        'mismatched destination payloadDigest refused',
      );

      const completed = await store.transfer.completeTransfer(scope, grant, {
        transferId: freshTransfer.transferId,
        destinationReceipt: {
          transferId: freshTransfer.transferId,
          serverWorkspaceId: 'srv-ws-beta',
          serverIssuer: 'https://product-b.sentropic.test',
          bindingRevision: 2,
          sourceGenerationId: freshTransfer.sourceGenerationId,
          payloadDigest: freshTransfer.payloadDigest,
          destinationGenerationId: 'dest-gen-2',
          destinationReceiptId: 'dest-rcpt-2',
        },
      });
      assert.equal(completed.status, 'completed');
      assert.equal(completed.destinationReceiptId, 'dest-rcpt-2');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it('Finding 11 RED: transfer preserves binary Uint8Array DTOs across restart and durably commits invalidation on declarationRevision change', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cm-live-f11-transfer-'));
    const path = join(dir, 'live-f11.db');
    const incarnation = 'live-f11-inc-1';
    const scope = { tenantId: 'tenant-f11', workspaceId: 'ws-f11' };
    const grant = grantFor({
      token: 'g-live-f11',
      moduleId: 'engram-live',
      scope,
      operations: ['read', 'write', 'publish', 'maintain'],
    });
    const nowMs = Date.parse('2026-12-16T09:10:00.000Z');
    const clock = () => new Date(nowMs).toISOString();
    const { declaration, clone, declId } = makeBoundDeclarationFixture(scope.tenantId, 'repo-f11');
    const rawBinaryMessage = new Uint8Array([0x54, 0x72, 0x61, 0x6e, 0x00, 0xff, 0xfe, 0x80]);

    let stagedId = '';
    let stagedSourceGen = '';
    let stagedDigest = '';

    const store1 = openLiveSqliteStore({ path, incarnation, cursorSecret: 's-f11', now: clock });
    try {
      store1.declarations.register(scope, declaration);
      const { token } = await store1.issueFencingToken({
        scope,
        declaration,
        view: 'committed',
        ownerId: grant.principalId,
        ttlMs: 120_000,
      });

      const { commit, changedFiles } = toCommitAndChangedFileFacts({
        cloneId: clone.cloneId,
        algorithm: 'sha1',
        oid: '11'.repeat(20),
        tree: '22'.repeat(20),
        parents: [],
        author: { name: 'Eve', email: 'eve@example.com', unixSeconds: 1700000400, offsetMinutes: 0 },
        committer: { name: 'Eve', email: 'eve@example.com', unixSeconds: 1700000400, offsetMinutes: 0 },
        subject: 'binary transfer commit',
        message: rawBinaryMessage,
        parentDiffs: [
          {
            parentIndex: -1,
            files: [
              {
                path: new Uint8Array([0x73, 0x72, 0x63, 0x2f, 0xfe, 0x2e, 0x74, 0x73]),
                previousPath: null,
                status: 'A',
                statusScore: null,
                oldMode: '000000',
                newMode: '100644',
                oldOid: '0'.repeat(40),
                newOid: '33'.repeat(20),
                added: 1,
                deleted: 0,
              },
            ],
          },
        ],
        extractorVersion: 'git-stream/1',
        policyVersion: LIVE_POLICY_VERSION,
      });
      const b = buildLiveFactBatch({
        scope: { tenant: scope.tenantId, clone: clone.cloneId },
        producerName: LIVE_PRODUCER_NAME,
        contractVersion: LIVE_CONTRACT_VERSION,
        policyVersion: LIVE_POLICY_VERSION,
        generationId: 'gen:0000005011',
        batchId: 'batch:f11-1',
        facts: [commit, ...changedFiles],
      });
      const r = await store1.adapter.deliverBatch(scope, grant, b, token);
      await store1.adapter.completeGeneration(
        scope,
        grant,
        makeCommittedCompletion(b.generationId, b.scope, declaration, [r], nowMs),
        token,
      );

      const staged = await store1.transfer.stageCommittedTransfer(scope, grant, {
        declaration: declId,
        emailPolicy: 'omit',
      });
      stagedId = staged.transferId;
      stagedSourceGen = staged.sourceGenerationId;
      stagedDigest = staged.payloadDigest;
    } finally {
      store1.close();
    }

    // Reopen SQLite from disk: binary Uint8Array fields MUST reconstruct faithfully via canonical decoding!
    const store2 = openLiveSqliteStore({ path, incarnation, cursorSecret: 's-f11', now: clock });
    try {
      const reloaded = store2.transfer.inspectTransfer(scope, stagedId);
      assert.ok(reloaded !== null);
      const reloadedCommit = reloaded.facts.find((f) => 'kind' in f && f.kind === 'commit') as LiveCommitFactDto | undefined;
      assert.ok(reloadedCommit, 'commit fact must be present after restart');
      assert.ok(reloadedCommit.message instanceof Uint8Array, 'commit.message must be reconstructed as Uint8Array after restart');
      assert.deepEqual(Array.from(reloadedCommit.message), Array.from(rawBinaryMessage));

      // Revise declaration (declarationRevision 1 -> 2, SAME bindingRevision 1 / serverWorkspaceId / serverIssuer!)
      store2.declarations.revise(scope, {
        ...declaration,
        declarationRevision: 2,
      });

      // Completing transfer bound to declarationRevision 1 MUST fail with denied AND durably commit status = 'invalidated'!
      await expectCode(
        () =>
          store2.transfer.completeTransfer(scope, grant, {
            transferId: stagedId,
            destinationReceipt: {
              transferId: stagedId,
              serverWorkspaceId: declaration.serverWorkspaceId!,
              serverIssuer: declaration.serverIssuer!,
              bindingRevision: declaration.bindingRevision!,
              sourceGenerationId: stagedSourceGen,
              payloadDigest: stagedDigest,
              destinationGenerationId: 'dest-gen-f11',
              destinationReceiptId: 'dest-rcpt-f11',
            },
          }),
        'denied',
        'declarationRevision advance must refuse transfer completion',
      );
      assert.equal(
        store2.transfer.inspectTransfer(scope, stagedId)?.status,
        'invalidated',
        'invalidation must be committed durably, not rolled back by throwing inside tx',
      );
    } finally {
      store2.close();
    }

    // Reopen store3 to prove invalidation persisted durably to disk!
    const store3 = openLiveSqliteStore({ path, incarnation, cursorSecret: 's-f11', now: clock });
    try {
      assert.equal(store3.transfer.inspectTransfer(scope, stagedId)?.status, 'invalidated');
    } finally {
      store3.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
