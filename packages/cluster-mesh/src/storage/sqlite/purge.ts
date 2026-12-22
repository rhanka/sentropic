// Row 17 (S3) — Durable SQLite physical disposal (secure_delete + WAL truncate +
// VACUUM + temp-file scrubbing) and L6b m12 terminal progress compaction with
// retained durable idempotence receipts (SPEC_L3A §§10.3-10.4, 14.1, 16.1).

import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, openSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { backendScopeKey, forkBackendScope, lockBackendScope, type BackendChainRecord, type BackendScopeState } from '../backend.js';
import { IndexedHistory } from '../indexed-history.js';
import type { AtomicUnit } from '../atomic.js';
import type { QualifiedAuthorityCommitContext, StorageScope } from '../contracts.js';
import { StorageIdempotencyConflictError, StorageInvalidCommandError, StorageUnavailableError } from '../errors.js';
import { CanonicalOwnershipError } from '../instance-ownership.js';
import type { SqliteStateBackend } from './backend.js';
import type { SqliteBarrierStore } from './barriers.js';
import type { SqliteEngine } from './engine.js';
import type { SqliteGenerationBackend } from './generations.js';
import type { SqliteJournalStore } from './journal.js';
import type { SqliteWriterScheduler } from './scheduler.js';

export type SqlitePurgeJobState = 'pending' | 'held' | 'complete' | 'failed';
export type SqlitePayloadDisposition = 'pending' | 'erased' | 'held' | 'failed';
export type SqlitePurgePhase = 'pending' | 'erasing_data' | 'scrubbing_temp' | 'compacting_wal' | 'complete';

export interface SqlitePurgeJobRow {
  readonly intentId: string;
  readonly target: string;
  readonly privacy: 'committed' | 'private';
  readonly state: SqlitePurgeJobState;
  readonly phase?: SqlitePurgePhase;
  readonly outcomeId: string | null;
  readonly payloadDisposition: SqlitePayloadDisposition;
  readonly authorizedBy?: string | null;
  readonly createdAt: string;
  readonly completedAt: string | null;
}

export interface SqlitePurgePlan {
  readonly targetViews?: readonly string[];
  readonly targetChains?: readonly string[];
  readonly mandatoryOnly?: boolean;
  readonly authorizedBy?: string | null;
}

export interface ExecutePhysicalDisposalInput {
  readonly scope: StorageScope;
  readonly intentId: string;
  readonly moduleId: string;
  readonly storeIncarnation: string;
  readonly targetViews: readonly string[];
  readonly targetChains: readonly string[];
  readonly privacy: 'committed' | 'private';
  readonly mandatoryOnly?: boolean;
  readonly generations?: SqliteGenerationBackend;
  readonly backend: SqliteStateBackend;
  readonly ctx: QualifiedAuthorityCommitContext;
}

export interface DurableIdempotenceReceipt {
  readonly operationKey: string;
  readonly inputDigest: string;
  readonly resultReceipt: string;
  readonly recordedAt: string;
}

export interface RecordProgressInput {
  readonly operationKey: string;
  readonly status: 'pending' | 'in_progress' | 'terminal';
  readonly cursor: string;
  readonly idempotencyReceipt?: {
    readonly operationKey: string;
    readonly inputDigest: string;
    readonly resultReceipt: string;
  };
}

export interface DurableProgressEntry {
  readonly operationKey: string;
  readonly seq: number;
  readonly status: 'pending' | 'in_progress' | 'terminal';
  readonly cursor: string;
  readonly updatedAt: string;
}

export interface CompactionResult {
  readonly removedTerminal: number;
  readonly retainedTerminal: number;
  readonly retainedActive: number;
  readonly retainedReceipts: number;
}

const isBusyError = (error: unknown): boolean => /busy|locked/i.test((error as Error)?.message ?? '');

const checkName = (value: string, what: string): void => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) {
    throw new StorageInvalidCommandError(`invalid ${what}`);
  }
};

const scrubAndUnlink = (filePath: string): void => {
  if (!existsSync(filePath)) return;
  const stat = statSync(filePath);
  if (stat.isFile() && stat.size > 0) {
    const fd = openSync(filePath, 'r+');
    try {
      const chunk = Buffer.alloc(Math.min(stat.size, 65_536), 0);
      let remaining = stat.size;
      let position = 0;
      while (remaining > 0) {
        const toWrite = Math.min(remaining, chunk.length);
        writeSync(fd, chunk, 0, toWrite, position);
        position += toWrite;
        remaining -= toWrite;
      }
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }
  unlinkSync(filePath);
  if (existsSync(filePath)) {
    throw new StorageUnavailableError(`temp file still exists after unlink: ${filePath}`);
  }
};

const normalizeTargets = (items: readonly string[]): readonly string[] => [...new Set(items)].sort();

const planDigest = (
  privacy: 'committed' | 'private',
  targetViews: readonly string[],
  targetChains: readonly string[],
  mandatoryOnly: boolean,
): string =>
  createHash('sha256')
    .update(JSON.stringify([privacy, normalizeTargets(targetViews), normalizeTargets(targetChains), mandatoryOnly]), 'utf8')
    .digest('hex');

/** Sealed-at-creation marker for jobs created without an explicit plan: the
 * plan is derived from the intent alone (its single target, in either
 * dimension), so no later caller can widen it before first execution. */
const intentPlanDigest = (row: { readonly privacy: 'committed' | 'private'; readonly target: string; readonly mandatoryOnly: number }): string =>
  // mandatoryOnly is an execution mode, not part of the intent-derived plan:
  // first execution may seal either mode, later executions must match it.
  `digest:${planDigest(row.privacy, [row.target], [row.target], false)}`;

interface PurgeJobDbRow {
  intentId: string;
  target: string;
  privacy: 'committed' | 'private';
  state: SqlitePurgeJobState;
  outcomeId: string | null;
  payloadDisposition: SqlitePayloadDisposition;
  authorizedBy: string | null;
  targetViewsJson: string;
  targetChainsJson: string;
  mandatoryOnly: number;
  planSealed: number;
  phase: SqlitePurgePhase;
  erasedEvidenceJson: string;
  createdAt: string;
  completedAt: string | null;
}

const PURGED_INPUT = 'purged';

/** A commit made with an idempotency key keeps its whole input, to recognise a
 * replay. Where that input wrote to a purged target it holds the payload too:
 * forget it, with the module result. A replay then conflicts, so it neither
 * runs again nor answers. An input that cannot be read cannot be proven free
 * of the payload: refuse. Returns whether anything was forgotten. */
const forgetPurgedInputs = (state: BackendScopeState, targets: ReadonlySet<string>): boolean => {
  const holdsTarget = (input: string): boolean => {
    try {
      return (JSON.parse(input) as readonly AtomicUnit[]).some((unit) =>
        unit.appends.some(({ chainId }) => targets.has(chainId)) || unit.records.some((record) => targets.has(record.key)));
    } catch {
      throw Object.assign(new StorageUnavailableError('a stored commit input is unreadable'), { condition: 'corruption' });
    }
  };
  let forgotten = false;
  for (const [key, commit] of [...state.commits]) {
    if (commit.unitHash === PURGED_INPUT || !holdsTarget(commit.unitHash)) continue;
    const { moduleResult: _erased, ...receipt } = commit.receipt;
    state.commits.set(key, { receipt, unitHash: PURGED_INPUT });
    forgotten = true;
  }
  return forgotten;
};

export class SqlitePurgeStore {
  private journal?: SqliteJournalStore;
  private phaseHook?: (phase: SqlitePurgePhase) => void;

  constructor(
    private readonly engine: SqliteEngine,
    private readonly barriers: SqliteBarrierStore,
    private readonly clock: () => string = () => new Date().toISOString(),
    private readonly scheduler?: SqliteWriterScheduler,
  ) {}

  setJournalStore(journal: SqliteJournalStore | undefined): void {
    this.journal = journal;
  }

  setPhaseHook(hook: ((phase: SqlitePurgePhase) => void) | undefined): void {
    this.phaseHook = hook;
  }

  #withImmediateTx<T>(operation: () => T, inTx = false): T {
    if (inTx) {
      this.engine.assertOwnership();
      const result = operation();
      this.engine.assertOwnership();
      return result;
    }
    const db = this.engine.db;
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (!isBusyError(error)) throw error;
      throw new CanonicalOwnershipError('instance-busy', `SQLite purge tx could not start: ${(error as Error).message}`);
    }
    try {
      this.engine.assertOwnership();
      const result = operation();
      this.engine.assertOwnership();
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

  #isHeld(scope: StorageScope, target: string): boolean {
    const scopeKey = backendScopeKey(scope);
    const ancestors = this.barriers.ancestryOf(scope, target);
    const check = this.engine.db.prepare('SELECT 1 AS held FROM cm_purge_holds WHERE scope_key = ? AND target = ?');
    for (const candidate of ancestors) {
      if (check.get(scopeKey, candidate) !== undefined) return true;
    }
    return false;
  }

  setHold(scope: StorageScope, target: string, reason: string | null): void {
    checkName(target, 'hold target');
    if (reason !== null) checkName(reason, 'hold reason');
    const scopeKey = backendScopeKey(scope);
    this.#withImmediateTx(() => {
      if (reason === null) {
        this.engine.db.prepare('DELETE FROM cm_purge_holds WHERE scope_key = ? AND target = ?').run(scopeKey, target);
      } else {
        this.engine.db
          .prepare(
            `INSERT INTO cm_purge_holds(scope_key, target, reason)
             VALUES(?, ?, ?)
             ON CONFLICT(scope_key, target) DO UPDATE SET reason = excluded.reason`,
          )
          .run(scopeKey, target, reason);
      }
    });
  }

  registerTempFile(scope: StorageScope, filePath: string): void {
    checkName(filePath, 'temp file path');
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();
    this.#withImmediateTx(() => {
      this.engine.db
        .prepare(
          `INSERT INTO cm_purge_temp_files(scope_key, file_path, registered_at)
           VALUES(?, ?, ?)
           ON CONFLICT(scope_key, file_path) DO UPDATE SET registered_at = excluded.registered_at`,
        )
        .run(scopeKey, filePath, nowIso);
    });
  }

  #readJobRow(scope: StorageScope, intentId: string): PurgeJobDbRow | null {
    const scopeKey = backendScopeKey(scope);
    const row = this.engine.db
      .prepare(
        `SELECT intent_id AS intentId, target, privacy, state, outcome_id AS outcomeId,
                payload_disposition AS payloadDisposition, authorized_by AS authorizedBy,
                target_views_json AS targetViewsJson, target_chains_json AS targetChainsJson,
                mandatory_only AS mandatoryOnly, plan_sealed AS planSealed, phase,
                erased_evidence_json AS erasedEvidenceJson,
                created_at AS createdAt, completed_at AS completedAt
         FROM cm_purge_jobs
         WHERE scope_key = ? AND intent_id = ?`,
      )
      .get(scopeKey, intentId) as PurgeJobDbRow | undefined;
    return row ?? null;
  }

  createPurgeJob(
    scope: StorageScope,
    intentId: string,
    target: string,
    privacy: 'committed' | 'private',
    authorizedBy: string | null = null,
    inTx = false,
    plan?: SqlitePurgePlan,
  ): SqlitePurgeJobRow {
    checkName(intentId, 'purge intentId');
    checkName(target, 'purge target');
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();
    const hasExplicitPlan = plan !== undefined && (plan.targetViews !== undefined || plan.targetChains !== undefined);
    const targetViews = hasExplicitPlan ? normalizeTargets(plan?.targetViews ?? []) : [];
    const targetChains = hasExplicitPlan ? normalizeTargets(plan?.targetChains ?? []) : [];
    const mandatoryOnly = plan?.mandatoryOnly ? 1 : 0;
    const effAuth = plan?.authorizedBy ?? authorizedBy;
    if (hasExplicitPlan && targetViews.length === 0 && targetChains.length === 0) {
      throw new StorageInvalidCommandError('disposal plan requires at least one target');
    }
    // Seal the plan at creation: an explicit plan verbatim, otherwise the
    // intent-derived single-target plan (see intentPlanDigest).
    const storedTargetViews = hasExplicitPlan ? JSON.stringify(targetViews) : intentPlanDigest({ privacy, target, mandatoryOnly });
    const storedTargetChains = hasExplicitPlan ? JSON.stringify(targetChains) : '[]';
    return this.#withImmediateTx(() => {
      const existing = this.#readJobRow(scope, intentId);
      if (existing) {
        if (
          existing.target !== target ||
          existing.privacy !== privacy ||
          (effAuth !== null && existing.authorizedBy !== null && existing.authorizedBy !== undefined && existing.authorizedBy !== effAuth)
        ) {
          throw new StorageIdempotencyConflictError(`purge intent conflict for ${intentId}`);
        }
        if (hasExplicitPlan && Number(existing.planSealed) === 1) {
          if (existing.targetViewsJson === intentPlanDigest(existing)) {
            // The intent-derived plan is already sealed: an explicit plan is
            // accepted only as the exact intent plan (the job target in both
            // dimensions, same execution mode). Anything else — including a
            // related subset such as a sibling or a single-dimension target —
            // conflicts instead of being silently discarded; widening must
            // be recorded as an explicit plan at creation.
            const exactIntent =
              JSON.stringify(targetViews) === JSON.stringify([existing.target]) &&
              JSON.stringify(targetChains) === JSON.stringify([existing.target]) &&
              mandatoryOnly === Number(existing.mandatoryOnly);
            if (!exactIntent) {
              throw new StorageIdempotencyConflictError(`purge disposal plan conflict for ${intentId}`);
            }
          } else if (existing.targetViewsJson.startsWith('digest:')) {
            if (
              existing.targetViewsJson !== `digest:${planDigest(privacy, targetViews, targetChains, mandatoryOnly === 1)}` ||
              Number(existing.mandatoryOnly) !== mandatoryOnly
            ) {
              throw new StorageIdempotencyConflictError(`purge disposal plan conflict for ${intentId}`);
            }
          } else if (
            existing.targetViewsJson !== JSON.stringify(targetViews) ||
            existing.targetChainsJson !== JSON.stringify(targetChains) ||
            Number(existing.mandatoryOnly) !== mandatoryOnly
          ) {
            throw new StorageIdempotencyConflictError(`purge disposal plan conflict for ${intentId}`);
          }
        }
        return Object.freeze({
          intentId: existing.intentId,
          target: existing.target,
          privacy: existing.privacy,
          state: existing.state,
          phase: existing.phase,
          outcomeId: existing.outcomeId,
          payloadDisposition: existing.payloadDisposition,
          authorizedBy: existing.authorizedBy,
          createdAt: existing.createdAt,
          completedAt: existing.completedAt,
        });
      }
      this.engine.db
        .prepare(
          `INSERT INTO cm_purge_jobs(
             scope_key, intent_id, target, privacy, state, outcome_id,
             payload_disposition, authorized_by, target_views_json, target_chains_json,
             mandatory_only, plan_sealed, phase, erased_evidence_json, created_at, completed_at
           ) VALUES(?, ?, ?, ?, 'pending', NULL, 'pending', ?, ?, ?, ?, ?, 'pending', '[]', ?, NULL)`,
        )
        .run(
          scopeKey,
          intentId,
          target,
          privacy,
          effAuth,
          storedTargetViews,
          storedTargetChains,
          mandatoryOnly,
          1,
          nowIso,
        );
      return Object.freeze({
        intentId,
        target,
        privacy,
        state: 'pending',
        phase: 'pending',
        outcomeId: null,
        payloadDisposition: 'pending',
        authorizedBy: effAuth,
        createdAt: nowIso,
        completedAt: null,
      });
    }, inTx);
  }

  inspectPurgeJob(scope: StorageScope, intentId: string): SqlitePurgeJobRow | null {
    this.engine.assertOwnership();
    const row = this.#readJobRow(scope, intentId);
    if (!row) return null;
    return Object.freeze({
      intentId: row.intentId,
      target: row.target,
      privacy: row.privacy,
      state: row.state,
      phase: row.phase,
      outcomeId: row.outcomeId,
      payloadDisposition: row.payloadDisposition,
      authorizedBy: row.authorizedBy,
      createdAt: row.createdAt,
      completedAt: row.completedAt,
    });
  }

  /** Executes physical disposal for a durable purge job with an immutable disposal
   * plan, resumable phases, verified filesystem & WAL compaction, and rechecked
   * authority/holds at execution and completion. */
  async executePhysicalDisposal(input: ExecutePhysicalDisposalInput): Promise<SqlitePurgeJobRow> {
    const run = async (): Promise<SqlitePurgeJobRow> => this.#executePhysicalDisposalInternal(input);
    return this.scheduler ? this.scheduler.schedule('hot', run) : run();
  }

  #assertWalTruncated(): void {
    const row = this.engine.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() as
      | { busy: number; log: number; checkpointed: number }
      | undefined;
    if (row && Number(row.busy) !== 0) {
      throw new StorageUnavailableError('WAL checkpoint could not truncate all frames');
    }
  }

  /** An intent-derived sealed plan covers the job target alone: every
   * supplied target must be the job target itself. Ancestors, descendants
   * and covered siblings are not in the creation-time intent and conflict;
   * covering them requires an explicit plan recorded at creation. */
  #isIntentTarget(jobTarget: string, supplied: string): boolean {
    return supplied === jobTarget;
  }

  #targetMatchesJob(scope: StorageScope, jobTarget: string, views: readonly string[], chains: readonly string[]): boolean {
    if (jobTarget === 'private-purged') return true;
    if (views.includes(jobTarget) || chains.includes(jobTarget)) return true;
    for (const v of views) {
      if (this.barriers.ancestryOf(scope, v).includes(jobTarget)) return true;
    }
    for (const c of chains) {
      if (this.barriers.ancestryOf(scope, c).includes(jobTarget)) return true;
    }
    return false;
  }

  async #executePhysicalDisposalInternal(input: ExecutePhysicalDisposalInput): Promise<SqlitePurgeJobRow> {
    this.engine.assertOwnership();
    await input.ctx.assertCommitAuthority();

    const normViews = normalizeTargets(input.targetViews);
    const normChains = normalizeTargets(input.targetChains);
    const mandatoryOnly = Boolean(input.mandatoryOnly);
    if (normViews.length === 0 && normChains.length === 0) {
      throw new StorageInvalidCommandError('disposal plan requires at least one target');
    }
    if (normViews.length > 0 && !input.generations) {
      throw new StorageInvalidCommandError('view disposal requires generation backend');
    }

    const scopeKey = backendScopeKey(input.scope);
    const reqPlanDigest = planDigest(input.privacy, normViews, normChains, mandatoryOnly);

    const job = this.#withImmediateTx(() => {
      const existing = this.#readJobRow(input.scope, input.intentId);
      if (!existing) throw new StorageInvalidCommandError(`unknown purge intent: ${input.intentId}`);
      if (existing.privacy !== input.privacy) {
        throw new StorageIdempotencyConflictError(`purge disposal privacy mismatch for ${input.intentId}`);
      }
      if (Number(existing.planSealed) === 1) {
        if (existing.targetViewsJson === intentPlanDigest(existing)) {
          // Intent-derived plan sealed at creation, bound to the creation-time
          // intent: every supplied target must be the job target itself, at
          // first execution and on every resume. Any other target (ancestor,
          // descendant or covered sibling) conflicts before erasure. The
          // intent digest stays in target_views_json as evidence of what the
          // intent covered; only the execution mode is sealed here, and once
          // erasure has started (phase beyond pending) it must match.
          if (
            ![...normViews, ...normChains].every((t) => this.#isIntentTarget(existing.target, t)) ||
            !this.#targetMatchesJob(input.scope, existing.target, normViews, normChains)
          ) {
            throw new StorageIdempotencyConflictError(`purge disposal plan mismatch for ${input.intentId}`);
          }
          if (existing.phase !== 'pending' && Number(existing.mandatoryOnly) !== (mandatoryOnly ? 1 : 0)) {
            throw new StorageIdempotencyConflictError(`purge disposal plan mismatch for ${input.intentId}`);
          }
          this.engine.db
            .prepare('UPDATE cm_purge_jobs SET mandatory_only = ?, plan_sealed = 1 WHERE scope_key = ? AND intent_id = ?')
            .run(mandatoryOnly ? 1 : 0, scopeKey, input.intentId);
        } else if (existing.targetViewsJson.startsWith('digest:')) {
          if (existing.targetViewsJson !== `digest:${reqPlanDigest}`) {
            throw new StorageIdempotencyConflictError(`purge disposal plan mismatch for ${input.intentId}`);
          }
        } else if (
          existing.targetViewsJson !== JSON.stringify(normViews) ||
          existing.targetChainsJson !== JSON.stringify(normChains) ||
          Number(existing.mandatoryOnly) !== (mandatoryOnly ? 1 : 0)
        ) {
          throw new StorageIdempotencyConflictError(`purge disposal plan mismatch for ${input.intentId}`);
        }
      } else {
        if (!this.#targetMatchesJob(input.scope, existing.target, normViews, normChains)) {
          throw new StorageIdempotencyConflictError(`disposal targets do not cover job target ${existing.target}`);
        }
        this.engine.db
          .prepare(
            `UPDATE cm_purge_jobs
             SET target_views_json = ?, target_chains_json = ?, mandatory_only = ?, plan_sealed = 1
             WHERE scope_key = ? AND intent_id = ?`,
          )
          .run(JSON.stringify(normViews), JSON.stringify(normChains), mandatoryOnly ? 1 : 0, scopeKey, input.intentId);
      }
      return this.#readJobRow(input.scope, input.intentId)!;
    });

    if (job.state === 'complete') {
      return this.inspectPurgeJob(input.scope, input.intentId)!;
    }

    const checkHeld = (): boolean =>
      this.#isHeld(input.scope, job.target) ||
      normViews.some((v) => this.#isHeld(input.scope, v)) ||
      normChains.some((c) => this.#isHeld(input.scope, c));

    if (checkHeld()) {
      this.#withImmediateTx(() => {
        this.engine.db
          .prepare("UPDATE cm_purge_jobs SET state = 'held', payload_disposition = 'held' WHERE scope_key = ? AND intent_id = ?")
          .run(scopeKey, input.intentId);
      });
      return this.inspectPurgeJob(input.scope, input.intentId)!;
    }

    let phase: SqlitePurgePhase = job.phase;
    let evidence: string[] = [];
    try {
      evidence = JSON.parse(job.erasedEvidenceJson) as string[];
    } catch {
      evidence = [];
    }

    // 1. Enable secure_delete so freed pages are zeroed immediately on DELETE
    this.engine.db.exec('PRAGMA secure_delete = ON');

    // Erasure evidence is persisted incrementally (never only at phase end):
    // a crash during erasing_data resumes from the durable phase, presence
    // snapshot and per-target entries instead of discovering that payloads
    // are gone while the job still looks untouched.
    const erasedEntriesOf = (entries: readonly string[]): string[] => entries.filter((e) => !e.startsWith('present:'));
    const persistEvidence = (entries: readonly string[]): void => {
      this.#withImmediateTx(() => {
        this.engine.db
          .prepare("UPDATE cm_purge_jobs SET state = 'pending', phase = 'erasing_data', erased_evidence_json = ? WHERE scope_key = ? AND intent_id = ?")
          .run(JSON.stringify(entries), scopeKey, input.intentId);
      });
    };
    const pushEvidence = (entry: string): void => {
      if (!evidence.includes(entry)) evidence.push(entry);
    };
    const viewPresent = (view: string): boolean =>
      this.engine.db
        .prepare('SELECT 1 FROM cm_gen_views WHERE scope_key = ? AND view_name = ? LIMIT 1')
        .get(JSON.stringify([input.moduleId, input.storeIncarnation, input.scope.tenantId, input.scope.workspaceId]), view) !== undefined ||
      this.engine.db
        .prepare('SELECT 1 FROM cm_gen_view_registry WHERE scope_key = ? AND view_name = ? LIMIT 1')
        .get(JSON.stringify([input.moduleId, input.storeIncarnation, input.scope.tenantId, input.scope.workspaceId]), view) !== undefined;
    const chainPresent = (chainId: string): boolean => {
      const state = input.backend.scopeState(input.scope);
      return state.chains.has(chainId) || state.records.has(chainId);
    };

    const publishScope = (state: BackendScopeState): void => {
      const previous = input.backend.snapshotScope(input.scope);
      try {
        input.backend.scopes.set(scopeKey, lockBackendScope(state));
        input.backend.flushScope(input.scope);
      } catch (error) {
        input.backend.restoreScope(input.scope, previous);
        throw error;
      }
    };

    // Phase 1: erasing_data (runs on first attempt and on resume)
    if (phase === 'pending' || phase === 'erasing_data') {
      if (!evidence.some((e) => e.startsWith('present:'))) {
        for (const view of normViews) {
          if (viewPresent(view)) pushEvidence(`present:view:${view}`);
        }
        for (const chainId of normChains) {
          if (chainPresent(chainId)) pushEvidence(`present:chain:${chainId}`);
        }
        persistEvidence(evidence);
      }
      if (input.generations && normViews.length > 0) {
        const preViewExists = new Map<string, boolean>(normViews.map((view) => [view, viewPresent(view)]));

        let holdTriggeredMidExec = false;
        await input.generations.runPrivilegedDisposal(async () => {
          for (const view of normViews) {
            await input.ctx.assertCommitAuthority();
            if (checkHeld()) {
              holdTriggeredMidExec = true;
              return;
            }
            if (mandatoryOnly) {
              const disposed = await input.generations!.disposeGenerationsMandatory(input.ctx, view);
              for (const id of disposed) pushEvidence(`gen:${view}:${id}`);
            } else {
              const purged = await input.generations!.purgeViewGenerations(input.ctx, view, input.privacy);
              if (purged.length > 0 || preViewExists.get(view)) {
                pushEvidence(`view:${view}:${purged.length}`);
              }
            }
            persistEvidence(evidence);
          }
        });

        if (holdTriggeredMidExec || checkHeld()) {
          this.#withImmediateTx(() => {
            this.engine.db
              .prepare("UPDATE cm_purge_jobs SET state = 'held', payload_disposition = 'held' WHERE scope_key = ? AND intent_id = ?")
              .run(scopeKey, input.intentId);
          });
          return this.inspectPurgeJob(input.scope, input.intentId)!;
        }
      }

      if (normChains.length > 0) {
        // The flush compares roots by identity: an edit in place would leave
        // the payload on disk, so the disposal is published as a new root.
        const state = forkBackendScope(input.backend.scopeState(input.scope));
        let modifiedScope = false;
        for (const chainId of normChains) {
          const existing = state.chains.get(chainId);
          if (existing && (!existing.disposed || existing.records.length > 0 || existing.head !== null)) {
            state.chains.set(chainId, { ...existing, records: new IndexedHistory<BackendChainRecord>(), disposed: true, head: null });
            modifiedScope = true;
            pushEvidence(`chain:${chainId}`);
          } else if (state.records.has(chainId)) {
            state.records.delete(chainId);
            modifiedScope = true;
            pushEvidence(`record:${chainId}`);
          }
        }
        // On every attempt: an earlier one, by a version that kept these
        // inputs, may already have emptied the targets.
        if (forgetPurgedInputs(state, new Set(normChains))) modifiedScope = true;
        if (modifiedScope) {
          publishScope(state);
          persistEvidence(evidence);
        }
      }

      if (this.journal) {
        const disposedTargets = new Set<string>([...normViews, ...normChains, job.target]);
        this.journal.purgeSnapshotPayloads(input.scope, disposedTargets, false);
      }

      // Targets present when the plan started but yielding no concrete
      // erasure entry were erased by an attempt that crashed before its
      // evidence landed: record erased evidence from the presence snapshot.
      // (Mandatory disposal of a still-present view erased nothing, so it
      // only counts once the view is actually gone.)
      for (const view of normViews) {
        const hasErased = erasedEntriesOf(evidence).some((e) => e.startsWith(`gen:${view}:`) || e.startsWith(`view:${view}:`));
        if (evidence.includes(`present:view:${view}`) && !hasErased && (!mandatoryOnly || !viewPresent(view))) {
          pushEvidence(`view:${view}:0`);
        }
      }
      for (const chainId of normChains) {
        const hasErased = erasedEntriesOf(evidence).some((e) => e === `chain:${chainId}` || e === `record:${chainId}`);
        if (evidence.includes(`present:chain:${chainId}`) && !hasErased) {
          pushEvidence(`chain:${chainId}`);
        }
      }
      persistEvidence(evidence);

      if (erasedEntriesOf(evidence).length === 0) {
        this.#withImmediateTx(() => {
          this.engine.db
            .prepare(
              "UPDATE cm_purge_jobs SET state = 'failed', phase = 'pending', payload_disposition = 'failed', outcome_id = NULL, erased_evidence_json = '[]' WHERE scope_key = ? AND intent_id = ?",
            )
            .run(scopeKey, input.intentId);
        });
        return this.inspectPurgeJob(input.scope, input.intentId)!;
      }

      phase = 'erasing_data';
      this.phaseHook?.('erasing_data');
    } else if (normChains.length > 0) {
      // Same, when that earlier attempt went further: compact once more. The
      // phase goes back on disk first, so a death after the erasure cannot
      // let the next attempt skip the compaction.
      const state = forkBackendScope(input.backend.scopeState(input.scope));
      if (forgetPurgedInputs(state, new Set(normChains))) {
        this.#withImmediateTx(() => {
          this.engine.db
            .prepare("UPDATE cm_purge_jobs SET phase = 'scrubbing_temp' WHERE scope_key = ? AND intent_id = ?")
            .run(scopeKey, input.intentId);
        });
        phase = 'scrubbing_temp';
        publishScope(state);
      }
    }

    // Phase 2: scrubbing_temp (and redacting private view names before VACUUM)
    if (phase === 'erasing_data') {
      if (input.privacy === 'private') {
        this.barriers.scrubPrivateReferences(input.scope, normViews);
        const tempRows = this.engine.db
          .prepare('SELECT file_path AS filePath FROM cm_purge_temp_files WHERE scope_key = ?')
          .all(scopeKey) as unknown as readonly { filePath: string }[];
        const delTemp = this.engine.db.prepare('DELETE FROM cm_purge_temp_files WHERE scope_key = ? AND file_path = ?');
        for (const row of tempRows) {
          scrubAndUnlink(row.filePath);
          this.#withImmediateTx(() => {
            delTemp.run(scopeKey, row.filePath);
          });
        }
      }
      this.#withImmediateTx(() => {
        if (input.privacy === 'private') {
          this.engine.db
            .prepare(
              `UPDATE cm_purge_jobs
               SET target = 'private-purged',
                   target_views_json = ?,
                   target_chains_json = '[]',
                   erased_evidence_json = ?,
                   phase = 'scrubbing_temp'
               WHERE scope_key = ? AND intent_id = ?`,
            )
            .run(`digest:${reqPlanDigest}`, JSON.stringify([`redacted:${erasedEntriesOf(evidence).length}`]), scopeKey, input.intentId);
        } else {
          this.engine.db
            .prepare("UPDATE cm_purge_jobs SET phase = 'scrubbing_temp' WHERE scope_key = ? AND intent_id = ?")
            .run(scopeKey, input.intentId);
        }
      });
      phase = 'scrubbing_temp';
      this.phaseHook?.('scrubbing_temp');
    }

    // Phase 3: compacting_wal (verified WAL truncate + VACUUM + WAL truncate)
    if (phase === 'scrubbing_temp') {
      this.engine.assertOwnership();
      this.#assertWalTruncated();
      this.engine.db.exec('VACUUM');
      this.#assertWalTruncated();
      this.#withImmediateTx(() => {
        this.engine.db
          .prepare("UPDATE cm_purge_jobs SET phase = 'compacting_wal' WHERE scope_key = ? AND intent_id = ?")
          .run(scopeKey, input.intentId);
      });
      phase = 'compacting_wal';
      this.phaseHook?.('compacting_wal');
    }

    // Phase 4: verified completion — re-check authority, holds, temp files, evidence, and WAL before issuing outcome
    await input.ctx.assertCommitAuthority();
    // Verify WAL truncation BEFORE issuing the outcome: once the outcome
    // transaction commits, a failed checkpoint must not leave a complete
    // job standing behind a thrown error (retries early-return complete).
    this.#assertWalTruncated();
    const outcomeId = `purge-outcome-${randomUUID()}`;
    const completedAt = this.clock();

    const finalState = this.#withImmediateTx(() => {
      if (checkHeld()) {
        this.engine.db
          .prepare("UPDATE cm_purge_jobs SET state = 'held', payload_disposition = 'held' WHERE scope_key = ? AND intent_id = ?")
          .run(scopeKey, input.intentId);
        return 'held' as const;
      }
      const latest = this.#readJobRow(input.scope, input.intentId)!;
      if (latest.state === 'complete') return 'complete' as const;
      if (input.privacy === 'private') {
        const remainingTemps = this.engine.db
          .prepare('SELECT file_path AS filePath FROM cm_purge_temp_files WHERE scope_key = ?')
          .all(scopeKey) as unknown as readonly { filePath: string }[];
        if (remainingTemps.length > 0 || remainingTemps.some((r) => existsSync(r.filePath))) {
          throw new StorageUnavailableError('temp files still exist before purge completion');
        }
      }
      const parsedEvidence = JSON.parse(latest.erasedEvidenceJson) as unknown[];
      const erasedEvidence = Array.isArray(parsedEvidence)
        ? parsedEvidence.filter((e) => typeof e === 'string' && !e.startsWith('present:'))
        : [];
      if (erasedEvidence.length === 0) {
        throw new StorageInvalidCommandError('cannot complete purge without disposal evidence');
      }
      this.engine.db
        .prepare(
          `UPDATE cm_purge_jobs
           SET state = 'complete', phase = 'complete', outcome_id = ?, payload_disposition = 'erased', completed_at = ?
           WHERE scope_key = ? AND intent_id = ?`,
        )
        .run(outcomeId, completedAt, scopeKey, input.intentId);
      return 'complete' as const;
    });

    if (finalState === 'complete') {
      this.phaseHook?.('complete');
    }

    return this.inspectPurgeJob(input.scope, input.intentId)!;
  }

  // ---- L6b m12: Durable progress tracking + terminal compaction retaining idempotence receipts ----

  recordProgress(
    scope: StorageScope,
    input: RecordProgressInput,
  ): { readonly replayed: boolean; readonly receipt?: DurableIdempotenceReceipt } {
    checkName(input.operationKey, 'operationKey');
    const scopeKey = backendScopeKey(scope);
    const nowIso = this.clock();

    return this.#withImmediateTx(() => {
      if (input.idempotencyReceipt) {
        const rec = input.idempotencyReceipt;
        checkName(rec.operationKey, 'idempotencyReceipt.operationKey');
        const existing = this.engine.db
          .prepare(
            `SELECT operation_key AS operationKey, input_digest AS inputDigest,
                    result_receipt AS resultReceipt, recorded_at AS recordedAt
             FROM cm_idempotence_receipts
             WHERE scope_key = ? AND operation_key = ?`,
          )
          .get(scopeKey, rec.operationKey) as DurableIdempotenceReceipt | undefined;
        if (existing) {
          if (existing.inputDigest !== rec.inputDigest) {
            throw new StorageIdempotencyConflictError(`idempotence receipt digest conflict for ${rec.operationKey}`);
          }
          return { replayed: true, receipt: Object.freeze({ ...existing }) };
        }
        this.engine.db
          .prepare(
            `INSERT INTO cm_idempotence_receipts(scope_key, operation_key, input_digest, result_receipt, recorded_at)
             VALUES(?, ?, ?, ?, ?)`,
          )
          .run(scopeKey, rec.operationKey, rec.inputDigest, rec.resultReceipt, nowIso);
      }

      const maxRow = this.engine.db
        .prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM cm_progress_entries WHERE scope_key = ?')
        .get(scopeKey) as { maxSeq: number };
      const nextSeq = Number(maxRow.maxSeq) + 1;

      this.engine.db
        .prepare(
          `INSERT INTO cm_progress_entries(scope_key, operation_key, seq, status, cursor, updated_at)
           VALUES(?, ?, ?, ?, ?, ?)
           ON CONFLICT(scope_key, operation_key) DO UPDATE SET
             seq = excluded.seq,
             status = excluded.status,
             cursor = excluded.cursor,
             updated_at = excluded.updated_at`,
        )
        .run(scopeKey, input.operationKey, nextSeq, input.status, input.cursor, nowIso);

      return { replayed: false };
    });
  }

  /** Compacts terminal progress entries down to at most maxRetainedTerminal while
   * keeping ALL pending/in_progress rows and ALL durable idempotence receipts (m12). */
  compactTerminalProgress(
    scope: StorageScope,
    options: { readonly maxRetainedTerminal: number },
  ): CompactionResult {
    if (!Number.isSafeInteger(options.maxRetainedTerminal) || options.maxRetainedTerminal < 0) {
      throw new StorageInvalidCommandError('invalid maxRetainedTerminal bound');
    }
    const scopeKey = backendScopeKey(scope);
    return this.#withImmediateTx(() => {
      const removed = this.engine.db
        .prepare(
          `DELETE FROM cm_progress_entries
           WHERE scope_key = ?
             AND status = 'terminal'
             AND operation_key NOT IN (
               SELECT operation_key FROM cm_progress_entries
               WHERE scope_key = ? AND status = 'terminal'
               ORDER BY seq DESC
               LIMIT ?
             )`,
        )
        .run(scopeKey, scopeKey, options.maxRetainedTerminal) as { changes?: number };

      const stats = this.progressStats(scope);
      return Object.freeze({
        removedTerminal: Number(removed.changes ?? 0),
        retainedTerminal: stats.terminalCount,
        retainedActive: stats.activeCount,
        retainedReceipts: stats.receiptCount,
      });
    });
  }

  listPendingProgress(scope: StorageScope): readonly DurableProgressEntry[] {
    this.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const rows = this.engine.db
      .prepare(
        `SELECT operation_key AS operationKey, seq, status, cursor, updated_at AS updatedAt
         FROM cm_progress_entries
         WHERE scope_key = ? AND status IN ('pending', 'in_progress')
         ORDER BY seq ASC`,
      )
      .all(scopeKey) as unknown as readonly DurableProgressEntry[];
    return Object.freeze(rows.map((r) => Object.freeze({ ...r, seq: Number(r.seq) })));
  }

  findIdempotenceReceipt(scope: StorageScope, operationKey: string): DurableIdempotenceReceipt | null {
    this.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const row = this.engine.db
      .prepare(
        `SELECT operation_key AS operationKey, input_digest AS inputDigest,
                result_receipt AS resultReceipt, recorded_at AS recordedAt
         FROM cm_idempotence_receipts
         WHERE scope_key = ? AND operation_key = ?`,
      )
      .get(scopeKey, operationKey) as DurableIdempotenceReceipt | undefined;
    return row ? Object.freeze({ ...row }) : null;
  }

  progressStats(scope: StorageScope): { readonly terminalCount: number; readonly activeCount: number; readonly receiptCount: number } {
    this.engine.assertOwnership();
    const scopeKey = backendScopeKey(scope);
    const terminalCount = Number(
      (
        this.engine.db
          .prepare("SELECT COUNT(*) AS c FROM cm_progress_entries WHERE scope_key = ? AND status = 'terminal'")
          .get(scopeKey) as { c: number }
      ).c,
    );
    const activeCount = Number(
      (
        this.engine.db
          .prepare("SELECT COUNT(*) AS c FROM cm_progress_entries WHERE scope_key = ? AND status IN ('pending', 'in_progress')")
          .get(scopeKey) as { c: number }
      ).c,
    );
    const receiptCount = Number(
      (
        this.engine.db
          .prepare('SELECT COUNT(*) AS c FROM cm_idempotence_receipts WHERE scope_key = ?')
          .get(scopeKey) as { c: number }
      ).c,
    );
    return Object.freeze({ terminalCount, activeCount, receiptCount });
  }
}
