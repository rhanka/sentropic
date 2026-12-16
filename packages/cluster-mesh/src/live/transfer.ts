// Row 20 (L3a-L2) — Committed-only remote publication transfer coordinator
// (SPEC_L3A §12.4; SPEC_LIVE §10 Q6 A; plan/09 L3a-L2).
//
// Guarantees:
// - Selects ONLY authorized committed facts from a pinned committed generation.
// - Strictly excludes private views, snapshots, diffs, derived symbols and fingerprints.
// - Applies Q6 A email handling (omit or tenant-scoped HMAC pseudonymization).
// - Binds transfer durably to source generation, declaration and binding revisions.
// - Rebind invalidates all pending transfers WITHOUT redirecting them to the new destination.
// - Revocation stops pending transfers.
// - Completes ONLY after verifying the destination publication receipt.

import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { ScopeGrant } from '../storage/authority.js';
import { backendScopeKey } from '../storage/backend.js';
import type { StorageScope } from '../storage/contracts.js';
import {
  StorageDeniedError,
  StorageInvalidCommandError,
} from '../storage/errors.js';
import { CanonicalOwnershipError } from '../storage/instance-ownership.js';
import type { SqliteKernel } from '../storage/sqlite/index.js';
import type {
  DeclarationIdentityDto,
  DeclarationRevocationDto,
  WorkspaceDeclarationDto,
} from '../live-storage/registration.js';
import {
  canonicalEncodeLiveValue,
  classifyLiveFactKind,
  classifyLiveFactPrivacy,
  decodeStoredLiveFact,
  encodeStoredLiveFact,
  LIVE_CONTRACT_VERSION,
  type LiveCommitFactDto,
  type LiveFactDto,
} from './codecs.js';
import type { LiveDeclarationRegistry } from './declarations.js';
import { committedViewName } from './descriptor.js';
import type { LivePinnedReader } from './readers.js';

export type LiveTransferEmailPolicy = 'omit' | 'pseudonymize';
export type LiveTransferStatus = 'staged' | 'dispatched' | 'completed' | 'invalidated' | 'revoked';

export interface StageCommittedTransferInput {
  readonly declaration: DeclarationIdentityDto;
  readonly emailPolicy: LiveTransferEmailPolicy;
  readonly pseudonymSecret?: string;
}

export interface DestinationPublicationReceipt {
  readonly transferId: string;
  readonly serverWorkspaceId: string;
  readonly serverIssuer: string;
  readonly bindingRevision: number;
  readonly sourceGenerationId: string;
  readonly payloadDigest: string;
  readonly destinationGenerationId: string;
  readonly destinationReceiptId: string;
}

export interface CompleteCommittedTransferInput {
  readonly transferId: string;
  readonly destinationReceipt: DestinationPublicationReceipt;
}

export interface LiveTransferRecord {
  readonly transferId: string;
  readonly declarationId: string;
  readonly cloneId: string;
  readonly worktreeId: string;
  readonly declarationRevision: number;
  readonly serverWorkspaceId: string;
  readonly serverIssuer: string;
  readonly bindingRevision: number;
  readonly policyVersion: string;
  readonly contractVersion: number;
  readonly sourceGenerationId: string;
  readonly sourceStoreIncarnation: string;
  readonly payloadDigest: string;
  readonly status: LiveTransferStatus;
  readonly facts: readonly LiveFactDto[];
  readonly destinationGenerationId: string | null;
  readonly destinationReceiptId: string | null;
  readonly updatedAt: string;
}

const isBusyError = (error: unknown): boolean => /busy|locked/i.test((error as Error)?.message ?? '');

const sanitizeCommitEmail = (
  tenantId: string,
  fact: LiveCommitFactDto,
  policy: LiveTransferEmailPolicy,
  secret?: string,
): LiveCommitFactDto => {
  const transform = (email: string): string => {
    if (policy === 'omit') return '';
    if (!secret || secret.length === 0) {
      throw new StorageInvalidCommandError('pseudonymize email policy requires a non-empty pseudonymSecret');
    }
    const digest = createHmac('sha256', secret).update(`${tenantId}\0${email.toLowerCase()}`, 'utf8').digest('hex');
    return `pseudo:${digest.slice(0, 32)}`;
  };
  const sanitized: LiveCommitFactDto = {
    kind: fact.kind,
    schemaVersion: fact.schemaVersion,
    cloneId: fact.cloneId,
    commit: fact.commit,
    tree: fact.tree,
    parents: fact.parents,
    author: Object.freeze({
      name: fact.author.name,
      email: transform(fact.author.email),
      unixSeconds: fact.author.unixSeconds,
      offsetMinutes: fact.author.offsetMinutes,
    }),
    committer: Object.freeze({
      name: fact.committer.name,
      email: transform(fact.committer.email),
      unixSeconds: fact.committer.unixSeconds,
      offsetMinutes: fact.committer.offsetMinutes,
    }),
    subject: fact.subject,
    message: fact.message,
    extractorVersion: fact.extractorVersion,
    policyVersion: fact.policyVersion,
  };
  return Object.freeze(sanitized);
};

export class LiveTransferCoordinator {
  constructor(
    private readonly kernel: SqliteKernel,
    private readonly declarations: LiveDeclarationRegistry,
    private readonly readers: LivePinnedReader,
    private readonly clock: () => string = () => new Date().toISOString(),
  ) {
    this.#ensureSchema();

    // Invalidate pending transfers on rebind inside the SAME SQLite transaction (never redirect!)
    this.declarations.onRebind((scope: StorageScope, updated: WorkspaceDeclarationDto) => {
      const scopeKey = backendScopeKey(scope);
      const nowIso = this.clock();
      this.kernel.engine.db
        .prepare(
          `UPDATE cm_live_transfers
           SET status = 'invalidated', updated_at = ?
           WHERE scope_key = ? AND declaration_id = ? AND clone_id = ? AND worktree_id = ?
             AND status IN ('staged', 'dispatched')
             AND binding_revision < ?`,
        )
        .run(
          nowIso,
          scopeKey,
          updated.declarationId,
          updated.cloneId,
          updated.worktreeId,
          updated.bindingRevision ?? Number.MAX_SAFE_INTEGER,
        );
    });

    // Stop pending transfers on declaration revocation inside the SAME SQLite transaction
    this.declarations.onRevocation((scope: StorageScope, revocation: DeclarationRevocationDto) => {
      const scopeKey = backendScopeKey(scope);
      const nowIso = this.clock();
      this.kernel.engine.db
        .prepare(
          `UPDATE cm_live_transfers
           SET status = 'revoked', updated_at = ?
           WHERE scope_key = ? AND declaration_id = ? AND clone_id = ? AND worktree_id = ?
             AND status IN ('staged', 'dispatched')`,
        )
        .run(nowIso, scopeKey, revocation.declarationId, revocation.cloneId, revocation.worktreeId);
    });
  }

  #ensureSchema(): void {
    this.kernel.engine.db.exec(`
      CREATE TABLE IF NOT EXISTS cm_live_transfers (
        scope_key TEXT NOT NULL,
        transfer_id TEXT NOT NULL,
        declaration_id TEXT NOT NULL,
        clone_id TEXT NOT NULL,
        worktree_id TEXT NOT NULL,
        declaration_revision INTEGER NOT NULL,
        server_workspace_id TEXT NOT NULL,
        server_issuer TEXT NOT NULL,
        binding_revision INTEGER NOT NULL,
        policy_version TEXT NOT NULL,
        contract_version INTEGER NOT NULL,
        source_generation_id TEXT NOT NULL,
        source_incarnation TEXT NOT NULL,
        payload_digest TEXT NOT NULL,
        status TEXT NOT NULL,
        facts_json TEXT NOT NULL,
        destination_generation_id TEXT,
        destination_receipt_id TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (scope_key, transfer_id)
      );
      CREATE INDEX IF NOT EXISTS idx_cm_live_transfers_decl
        ON cm_live_transfers(scope_key, declaration_id, clone_id, worktree_id, status);
    `);
  }

  #withImmediateTx<T>(operation: () => T): T {
    const db = this.kernel.engine.db;
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (!isBusyError(error)) throw error;
      throw new CanonicalOwnershipError('instance-busy', `SQLite transfer tx could not start: ${(error as Error).message}`);
    }
    try {
      this.kernel.engine.assertOwnership();
      const result = operation();
      this.kernel.engine.assertOwnership();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* already rolled back */
      }
      throw error;
    }
  }

  async stageCommittedTransfer(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    input: StageCommittedTransferInput,
  ): Promise<LiveTransferRecord> {
    const reg = this.declarations.find(scope, input.declaration);
    if (!reg || reg.status !== 'declared') {
      throw new StorageDeniedError('cannot stage transfer for an unknown or withdrawn declaration');
    }
    const decl = reg.declaration;
    if (
      !decl.serverWorkspaceId ||
      !decl.serverIssuer ||
      decl.bindingRevision === undefined
    ) {
      throw new StorageDeniedError('transfer requires a complete product binding triplet (serverWorkspaceId, serverIssuer, bindingRevision)');
    }

    const view = committedViewName(decl.cloneId);
    const collected: LiveFactDto[] = [];
    let sourceGenerationId: string | null = null;
    let cursor = undefined;

    for (;;) {
      const page = await this.readers.readPage(scope, grant, {
        views: [view],
        ...(cursor ? { cursor } : {}),
        allowReopen: true,
      });
      if (page.outcome !== 'page') {
        throw new StorageDeniedError(`cannot stage transfer: committed boundary ${page.reason}`);
      }
      if (sourceGenerationId === null) {
        sourceGenerationId = page.generations[view] ?? null;
      }
      for (const entry of page.facts) {
        // Strictly committed facts only — private facts never cross transfer!
        if (classifyLiveFactPrivacy(entry.fact) !== 'committed') continue;
        if (classifyLiveFactKind(entry.fact) === 'commit') {
          collected.push(
            sanitizeCommitEmail(scope.tenantId, entry.fact as LiveCommitFactDto, input.emailPolicy, input.pseudonymSecret),
          );
        } else {
          collected.push(entry.fact);
        }
      }
      if (page.cursor === null) break;
      cursor = page.cursor;
    }

    if (sourceGenerationId === null) {
      throw new StorageInvalidCommandError('no published committed generation available to transfer');
    }

    const canonicalPayload = canonicalEncodeLiveValue(collected);
    const payloadDigest = createHash('sha256')
      .update('engram-live/transfer/v1\0', 'utf8')
      .update(canonicalPayload, 'utf8')
      .digest('hex');

    // Encode each fact canonically using @sentropic/engram-live's batch codec so binary Uint8Array fields
    // reconstruct losslessly across SQLite close/reopen without JSON.parse corruption.
    const factScope = { tenant: scope.tenantId, clone: decl.cloneId };
    const encodedFactsEnvelope = JSON.stringify({
      codec: 'engram-live-stored-facts/1',
      items: collected.map((fact) => encodeStoredLiveFact(factScope, fact)),
    });

    const transferId = `xfer-${randomUUID()}`;
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();

    return this.#withImmediateTx(() => {
      // Re-verify active declaration & binding revision inside commit transaction
      const latest = this.declarations.find(scope, input.declaration);
      if (
        !latest ||
        latest.status !== 'declared' ||
        latest.declaration.declarationRevision !== decl.declarationRevision ||
        latest.declaration.bindingRevision !== decl.bindingRevision
      ) {
        throw new StorageDeniedError('declaration or binding changed while staging transfer');
      }
      this.kernel.engine.db
        .prepare(
          `INSERT INTO cm_live_transfers(
             scope_key, transfer_id, declaration_id, clone_id, worktree_id,
             declaration_revision, server_workspace_id, server_issuer, binding_revision,
             policy_version, contract_version, source_generation_id, source_incarnation,
             payload_digest, status, facts_json, destination_generation_id, destination_receipt_id, updated_at
           ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'staged', ?, NULL, NULL, ?)`,
        )
        .run(
          scopeKey,
          transferId,
          decl.declarationId,
          decl.cloneId,
          decl.worktreeId,
          decl.declarationRevision,
          decl.serverWorkspaceId!,
          decl.serverIssuer!,
          decl.bindingRevision!,
          decl.policyVersion,
          LIVE_CONTRACT_VERSION,
          sourceGenerationId,
          this.kernel.incarnation,
          payloadDigest,
          encodedFactsEnvelope,
          nowIso,
        );
      return Object.freeze({
        transferId,
        declarationId: decl.declarationId,
        cloneId: decl.cloneId,
        worktreeId: decl.worktreeId,
        declarationRevision: decl.declarationRevision,
        serverWorkspaceId: decl.serverWorkspaceId!,
        serverIssuer: decl.serverIssuer!,
        bindingRevision: decl.bindingRevision!,
        policyVersion: decl.policyVersion,
        contractVersion: LIVE_CONTRACT_VERSION,
        sourceGenerationId,
        sourceStoreIncarnation: this.kernel.incarnation,
        payloadDigest,
        status: 'staged',
        facts: Object.freeze(collected),
        destinationGenerationId: null,
        destinationReceiptId: null,
        updatedAt: nowIso,
      });
    });
  }

  inspectTransfer(scope: StorageScope, transferId: string): LiveTransferRecord | null {
    this.kernel.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const row = this.kernel.engine.db
      .prepare(
        `SELECT transfer_id AS transferId, declaration_id AS declarationId, clone_id AS cloneId,
                worktree_id AS worktreeId, declaration_revision AS declarationRevision,
                server_workspace_id AS serverWorkspaceId, server_issuer AS serverIssuer,
                binding_revision AS bindingRevision, policy_version AS policyVersion,
                contract_version AS contractVersion, source_generation_id AS sourceGenerationId,
                source_incarnation AS sourceStoreIncarnation, payload_digest AS payloadDigest,
                status, facts_json AS factsJson, destination_generation_id AS destinationGenerationId,
                destination_receipt_id AS destinationReceiptId, updated_at AS updatedAt
         FROM cm_live_transfers
         WHERE scope_key = ? AND transfer_id = ?`,
      )
      .get(scopeKey, transferId) as
      | (Omit<LiveTransferRecord, 'facts'> & { readonly factsJson: string })
      | undefined;
    if (!row) return null;
    const { factsJson, ...rest } = row;
    const parsedEnvelope = JSON.parse(factsJson) as unknown;
    let decodedFacts: readonly LiveFactDto[];
    if (
      typeof parsedEnvelope === 'object' &&
      parsedEnvelope !== null &&
      !Array.isArray(parsedEnvelope) &&
      (parsedEnvelope as { codec?: unknown }).codec === 'engram-live-stored-facts/1' &&
      Array.isArray((parsedEnvelope as { items?: unknown }).items)
    ) {
      const items = (parsedEnvelope as { readonly items: readonly string[] }).items;
      decodedFacts = items.map((item) => decodeStoredLiveFact<LiveFactDto>(item));
    } else {
      decodedFacts = parsedEnvelope as readonly LiveFactDto[];
    }
    return Object.freeze({
      ...rest,
      declarationRevision: Number(rest.declarationRevision),
      bindingRevision: Number(rest.bindingRevision),
      contractVersion: Number(rest.contractVersion),
      facts: Object.freeze(decodedFacts),
    });
  }

  async completeTransfer(
    scope: StorageScope,
    grant: ScopeGrant<unknown>,
    input: CompleteCommittedTransferInput,
  ): Promise<LiveTransferRecord> {
    const bound = this.kernel.bindNew(grant) as unknown as { requireOperation(op: string): void };
    bound.requireOperation('publish');

    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();

    // Commit durable invalidation inside the transaction BEFORE throwing denied
    // (throwing inside #withImmediateTx would roll back the invalidation UPDATE!).
    const outcome = this.#withImmediateTx(():
      | { readonly kind: 'ok'; readonly record: LiveTransferRecord }
      | { readonly kind: 'denied'; readonly message: string } => {
      const existing = this.inspectTransfer(scope, input.transferId);
      if (!existing) {
        throw new StorageInvalidCommandError(`unknown transfer ${input.transferId}`);
      }
      if (existing.status === 'invalidated' || existing.status === 'revoked') {
        return {
          kind: 'denied',
          message: `transfer ${input.transferId} is ${existing.status} and cannot complete or redirect`,
        };
      }
      if (existing.status === 'completed') {
        return { kind: 'ok', record: existing };
      }

      // Re-check complete original publication binding (declaration status, declarationRevision,
      // binding triplet, and policyVersion — no stale completion or redirection!)
      const active = this.declarations.find(scope, {
        declarationId: existing.declarationId,
        cloneId: existing.cloneId,
        worktreeId: existing.worktreeId,
      });
      if (
        !active ||
        active.status !== 'declared' ||
        active.declaration.declarationRevision !== existing.declarationRevision ||
        active.declaration.serverWorkspaceId !== existing.serverWorkspaceId ||
        active.declaration.serverIssuer !== existing.serverIssuer ||
        active.declaration.bindingRevision !== existing.bindingRevision ||
        active.declaration.policyVersion !== existing.policyVersion
      ) {
        this.kernel.engine.db
          .prepare("UPDATE cm_live_transfers SET status = 'invalidated', updated_at = ? WHERE scope_key = ? AND transfer_id = ?")
          .run(nowIso, scopeKey, existing.transferId);
        return { kind: 'denied', message: 'transfer publication binding or declaration revision is no longer current' };
      }

      // Verify destination publication receipt strictly matches staged transfer
      const rcpt = input.destinationReceipt;
      if (
        rcpt.transferId !== existing.transferId ||
        rcpt.serverWorkspaceId !== existing.serverWorkspaceId ||
        rcpt.serverIssuer !== existing.serverIssuer ||
        rcpt.bindingRevision !== existing.bindingRevision ||
        rcpt.sourceGenerationId !== existing.sourceGenerationId ||
        rcpt.payloadDigest !== existing.payloadDigest ||
        !rcpt.destinationGenerationId ||
        !rcpt.destinationReceiptId
      ) {
        throw new StorageInvalidCommandError('destination publication receipt does not match staged transfer');
      }

      this.kernel.engine.db
        .prepare(
          `UPDATE cm_live_transfers
           SET status = 'completed', destination_generation_id = ?, destination_receipt_id = ?, updated_at = ?
           WHERE scope_key = ? AND transfer_id = ?`,
        )
        .run(rcpt.destinationGenerationId, rcpt.destinationReceiptId, nowIso, scopeKey, existing.transferId);

      return { kind: 'ok', record: this.inspectTransfer(scope, existing.transferId)! };
    });

    if (outcome.kind === 'denied') {
      throw new StorageDeniedError(outcome.message);
    }
    return outcome.record;
  }
}
