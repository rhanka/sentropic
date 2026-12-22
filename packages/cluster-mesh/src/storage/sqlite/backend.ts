// Durable SQLite state backend (lot 1).
// A MemoryBackend whose scopes persist in node:sqlite, one row per record
// (scope-rows.ts): a persist writes what changed since the last committed
// root. One SQLite transaction carries each persist: ownership is re-verified
// inside that transaction before COMMIT, so a superseded instance rolls
// back instead of deciding. Lot 1 persists committed ordinary state
// (records, chains, index, aggregates, genesis, idempotency commits);
// staged attachment, journal lanes, consumers and grant issuance stay
// session-local and are documented in index.ts.

import {
  BackendScopeState,
  MemoryBackend,
  backendScopeKey,
  createIndexedBackendScopeState,
  forkBackendScope,
  type GenerationBackendPort,
} from '../backend.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { AuthorizedPurgeIntent, BarrierWrite, RelationshipChange } from '../atomic.js';
import type { StorageScope } from '../contracts.js';
import { IndexedHistory } from '../indexed-history.js';
import { IndexedMap } from '../indexed-map.js';
import { CanonicalOwnershipError } from '../instance-ownership.js';
import { createStagedRootData, type StagedRootData } from '../staged-state.js';
import type { SqliteEngine } from './engine.js';
import type { AppendJournalSegmentInput, DurableSnapshotRow } from './journal.js';
import { ensureCanonicalOwnedTable } from './schema.js';
import { hasScopeRows, readScopeRows, scopeChanges, SQLITE_SCOPE_ROWS_HEADER, writeScopeChanges } from './scope-rows.js';

/** Whether a commit changed the part of the root that stays in memory: barrier,
 * coverage, purge job, hold. The event and receipt logs grow at every commit,
 * even one that changes nothing, so they do not count. */
const attachmentChanged = (before: unknown, after: unknown): boolean => {
  if (before === after || (after as StagedRootData | undefined)?.kind !== 'staged-root-v1') return false;
  const { journal: _journal, audit: _audit, projections, policy, kind: _kind, ...indexed } = after as StagedRootData;
  const was = (before as StagedRootData | undefined) ?? createStagedRootData();
  return policy !== was.policy || projections.deltaCount !== was.projections.deltaCount
    || Object.entries(indexed).some(([name, value]) =>
      !(value as IndexedMap<unknown>).changesSince(was[name as keyof typeof indexed] as IndexedMap<unknown>).next().done);
};

/** The whole scope in one `cm_scopes` row: still read, no longer written. */
export const SQLITE_SCOPE_SNAPSHOT_VERSION = '1';

interface ChainSnapshot {
  readonly allocation: string;
  readonly head: string | null;
  readonly disposed: boolean;
  readonly records: readonly { id: string; seq: number; hash: string; bytes: string }[];
}

interface ScopeSnapshot {
  readonly version: string;
  readonly chains: readonly (readonly [string, ChainSnapshot])[];
  readonly genesis: readonly (readonly [string, unknown])[];
  readonly index: readonly (readonly [string, unknown])[];
  readonly records: readonly (readonly [string, unknown])[];
  readonly aggregates: readonly (readonly [string, unknown])[];
  readonly commits: readonly (readonly [string, unknown])[];
}

export const decodeScopeState = (json: string): BackendScopeState => {
  let snapshot: ScopeSnapshot;
  try {
    snapshot = JSON.parse(json) as ScopeSnapshot;
  } catch {
    throw new CanonicalOwnershipError('open-refused', 'SQLite scope snapshot is not valid JSON');
  }
  if (snapshot?.version !== SQLITE_SCOPE_SNAPSHOT_VERSION || !Array.isArray(snapshot.chains)) {
    throw new CanonicalOwnershipError('open-refused', 'SQLite scope snapshot has an unknown version');
  }
  const state = createIndexedBackendScopeState();
  for (const [key, chain] of snapshot.chains) {
    const history = new IndexedHistory<{ id: string; seq: number; hash: string; bytes: string }>();
    history.push(...chain.records);
    state.chains.set(key, { allocation: chain.allocation, head: chain.head, disposed: chain.disposed, records: history });
  }
  const restore = (target: IndexedMap<never>, entries: readonly (readonly [string, unknown])[]): void => {
    for (const [key, value] of entries) target.set(key, value as never);
  };
  restore(state.genesis as IndexedMap<never>, snapshot.genesis);
  restore(state.index as IndexedMap<never>, snapshot.index);
  restore(state.records as IndexedMap<never>, snapshot.records);
  restore(state.aggregates as IndexedMap<never>, snapshot.aggregates);
  restore(state.commits as IndexedMap<never>, snapshot.commits);
  return state;
};

export interface SqliteScopeSnapshot {
  /** The frozen root itself, or a fork of a root still open to changes; null
   * when the scope has no loaded state yet. Its staged attachment is frozen
   * at publication, so holding the reference across the persist is safe. */
  readonly state: BackendScopeState | null;
  /** Exact object reference in `this.scopes` prior to the operation, when present. */
  readonly ref?: BackendScopeState;
}

export interface PendingModuleEffects {
  readonly relationships: readonly RelationshipChange[];
  readonly barriers: readonly BarrierWrite[];
  readonly purgeIntents: readonly AuthorizedPurgeIntent[];
  readonly authorizedBy: string;
}

export class SqliteStateBackend extends MemoryBackend {
  /** Last root known to be on disk, to compare the next one with. A root
   * read from a version 1 snapshot is not in rows yet. */
  private readonly committed = new Map<string, { readonly root: BackendScopeState; readonly inRows: boolean }>();
  private readonly knownScopes = new Map<string, StorageScope>();
  private readonly pendingJournal = new Map<string, AppendJournalSegmentInput>();
  private readonly pendingEffects = new Map<string, PendingModuleEffects>();
  private readonly pendingCommitChecks = new Map<string, (() => void)[]>();
  private onFlushInTx?: (
    scope: StorageScope,
    pendingJournal: AppendJournalSegmentInput | null,
    pendingEffects: PendingModuleEffects | null,
  ) => void;
  private admitted = false;
  private readonly transactions = new AsyncLocalStorage<{ key: string; active: boolean }>();

  joinsTransaction(scope: StorageScope): boolean {
    const context = this.transactions.getStore();
    return context?.active === true && context.key === backendScopeKey(scope);
  }

  async withTransaction<T>(scope: StorageScope, operation: () => Promise<T>): Promise<T> {
    const context = { key: backendScopeKey(scope), active: true };
    return this.transactions.run(context, async () => {
      try { return await operation(); }
      finally { context.active = false; }
    });
  }

  assertIdle(): void {
    if (this.admitted) throw new CanonicalOwnershipError('instance-busy', 'SQLite operation is still active');
  }

  admit(): () => void {
    this.assertIdle();
    this.admitted = true;
    return () => { this.admitted = false; };
  }

  constructor(private readonly engine: SqliteEngine, generationBackend?: GenerationBackendPort) {
    super(createIndexedBackendScopeState, undefined, generationBackend);
    ensureCanonicalOwnedTable(engine.db, 'cm_scopes');
    ensureCanonicalOwnedTable(engine.db, 'cm_scope_rows');
  }

  setFlushHook(
    hook:
      | ((
          scope: StorageScope,
          pendingJournal: AppendJournalSegmentInput | null,
          pendingEffects: PendingModuleEffects | null,
        ) => void)
      | undefined,
  ): void {
    this.onFlushInTx = hook;
  }

  stagePendingJournalEvent(scope: StorageScope, event: AppendJournalSegmentInput): void {
    this.pendingJournal.set(backendScopeKey(scope), event);
  }

  stagePendingModuleEffects(scope: StorageScope, effects: PendingModuleEffects): void {
    this.pendingEffects.set(backendScopeKey(scope), effects);
  }

  stagePendingCommitCheck(scope: StorageScope, check: () => void): void {
    const key = backendScopeKey(scope);
    const list = this.pendingCommitChecks.get(key) ?? [];
    list.push(check);
    this.pendingCommitChecks.set(key, list);
  }

  snapshotRows(scope: StorageScope, isAccessible?: (key: string) => boolean): readonly DurableSnapshotRow[] {
    const state = this.scopeState(scope);
    const rows: DurableSnapshotRow[] = [];
    for (const [key, chain] of state.chains) {
      if (chain.disposed) continue;
      if (isAccessible && !isAccessible(key)) continue;
      rows.push({ kind: 'chain', key, value: { allocation: chain.allocation, head: chain.head, disposed: chain.disposed } });
    }
    for (const [key, entry] of state.index) {
      if (isAccessible && !isAccessible(key)) continue;
      rows.push({ kind: 'index', key, value: { ...entry, resultIds: [...entry.resultIds] } });
    }
    for (const [key, record] of state.records) {
      if (isAccessible && !isAccessible(key)) continue;
      rows.push({ kind: 'record', key, value: { ...record } });
    }
    for (const [key, agg] of state.aggregates) {
      if (isAccessible && !isAccessible(key)) continue;
      rows.push({ kind: 'aggregate', key, value: { ...agg } });
    }
    for (const [key, gen] of state.genesis) {
      if (isAccessible && !isAccessible(key)) continue;
      rows.push({ kind: 'genesis', key, value: { ...gen } });
    }
    return rows;
  }

  override scopeState(scope: { readonly tenantId: string; readonly workspaceId: string }): BackendScopeState {
    const key = backendScopeKey(scope);
    const live = this.scopes.get(key);
    if (live) return live;
    this.knownScopes.set(key, { tenantId: scope.tenantId, workspaceId: scope.workspaceId });
    const row = this.engine.db.prepare('SELECT state FROM cm_scopes WHERE key = ?').get(key) as
      | { state: string }
      | undefined;
    const inRows = row === undefined || row.state === SQLITE_SCOPE_ROWS_HEADER;
    if (row?.state !== SQLITE_SCOPE_ROWS_HEADER && hasScopeRows(this.engine.db, key)) {
      throw new CanonicalOwnershipError('open-refused', 'SQLite scope has rows without their header');
    }
    const state = row === undefined ? createIndexedBackendScopeState()
      : inRows ? readScopeRows(this.engine.db, key) : decodeScopeState(row.state);
    this.committed.set(key, { root: forkBackendScope(state), inRows });
    this.scopes.set(key, state);
    return state;
  }

  override bindIdentity(moduleId: string, incarnation: string | undefined, create: () => string): string {
    const row = this.engine.db
      .prepare("SELECT value FROM cm_meta WHERE key = 'sqlite_store_incarnation'")
      .get() as { value: string } | undefined;
    if (row !== undefined) {
      if (incarnation !== undefined && incarnation !== row.value) {
        throw new CanonicalOwnershipError(
          'open-refused',
          `SQLite store incarnation ${row.value}: refused incompatible reopening as ${incarnation}`,
        );
      }
      return super.bindIdentity(moduleId, row.value, create);
    }
    const bound = super.bindIdentity(moduleId, incarnation, create);
    this.engine.db
      .prepare("INSERT INTO cm_meta(key, value) VALUES('sqlite_store_incarnation', ?) ON CONFLICT(key) DO NOTHING")
      .run(bound);
    return bound;
  }

  /** Pre-mutation snapshot for atomic rollback: a rejected persist must
   * not leave the in-memory root, receipts or related state published.
   * The snapshot carries the pre-operation staged attachment, so restoring
   * it also retracts rejected visibility effects (barriers, coverage,
   * disposal) instead of retaining them from the rejected successor. */
  snapshotScope(scope: StorageScope): SqliteScopeSnapshot {
    const state = this.scopes.get(backendScopeKey(scope));
    if (!state) return { state: null };
    return { state: Object.isFrozen(state) ? state : forkBackendScope(state), ref: state };
  }

  restoreScope(scope: StorageScope, snapshot: SqliteScopeSnapshot): void {
    const key = backendScopeKey(scope);
    this.pendingJournal.delete(key);
    this.pendingEffects.delete(key);
    this.pendingCommitChecks.delete(key);
    const { state, ref } = snapshot;
    if (state === null || !ref) {
      this.scopes.delete(key);
      this.committed.delete(key);
      this.knownScopes.delete(key);
      return;
    }
    // Readers may hold the reference: a root still open to changes gets its
    // previous content back in place.
    if (!Object.isFrozen(ref)) {
      if (state.attachment === undefined) delete (ref as { attachment?: unknown }).attachment;
      Object.assign(ref, forkBackendScope(state));
    }
    this.scopes.set(key, ref);
  }

  flushScope(scope: StorageScope, preCommitCheck?: () => void): void {
    const key = backendScopeKey(scope);
    const state = this.scopes.get(key);
    const pendingJournal = this.pendingJournal.get(key) ?? null;
    const pendingEffects = this.pendingEffects.get(key) ?? null;
    const checks = this.pendingCommitChecks.get(key) ?? [];
    const committed = this.committed.get(key);
    let changes = state ? scopeChanges(committed?.root ?? null, state) : null;
    // A change that stays in memory still writes the header: SQLite must
    // accept the commit before anyone sees it.
    const changed = state !== undefined && changes !== null
      && (changes.upserts.length + changes.deletes.length > 0 || attachmentChanged(committed?.root.attachment, state.attachment));
    if (!changed && !pendingJournal && !pendingEffects) {
      // Nothing to write, so no transaction and no disk sync: run the same
      // checks as the transactional path (staged checks, then the pre-commit
      // check) but take-and-clear the staged list first so a throwing check
      // cannot leak it into a later flush.
      this.pendingCommitChecks.delete(key);
      for (const check of checks) check();
      preCommitCheck?.();
      return;
    }
    // The first write of a version 1 scope converts it: every row, one header.
    if (state && committed?.inRows === false) changes = scopeChanges(null, state);
    const db = this.engine.db;
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (!/busy|locked/i.test((error as Error)?.message ?? '')) throw error;
      throw new CanonicalOwnershipError('instance-busy', `SQLite persist could not start: ${(error as Error).message}`);
    }
    try {
      this.engine.assertOwnership();
      if (changes !== null) {
        db.prepare('INSERT INTO cm_scopes(key, state) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET state = excluded.state').run(
          key,
          SQLITE_SCOPE_ROWS_HEADER,
        );
        writeScopeChanges(db, key, changes);
      }
      if (this.onFlushInTx) {
        this.onFlushInTx(scope, pendingJournal, pendingEffects);
      }
      for (const check of checks) check();
      preCommitCheck?.();
      this.engine.assertOwnership();
      db.exec('COMMIT');
      if (state) this.committed.set(key, { root: forkBackendScope(state), inRows: true });
      this.pendingJournal.delete(key);
      this.pendingEffects.delete(key);
      this.pendingCommitChecks.delete(key);
    } catch (error) {
      this.pendingJournal.delete(key);
      this.pendingEffects.delete(key);
      this.pendingCommitChecks.delete(key);
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw error;
    }
  }

  flushAll(): void {
    for (const scope of this.knownScopes.values()) this.flushScope(scope);
  }
}
