// Durable SQLite state backend (lot 1, lane durability by S1b).
// A MemoryBackend whose scope snapshots persist in node:sqlite. One
// SQLite transaction carries each persist: ownership is re-verified
// inside that transaction before COMMIT, so a superseded instance rolls
// back instead of deciding. Lot 1 persists committed ordinary state
// (records, chains, index, aggregates, genesis, idempotency commits);
// staged attachment, boundary manifests, consumers and grant issuance stay
// session-local and are documented in index.ts. S1b adds the durable lane
// envelope (journal segments, fenced checkpoints, fence lanes) inside the
// same cm_scopes row for the extended modules: no sidecar table, same
// transaction, lane integrity re-checked before COMMIT.

import { BackendScopeState, MemoryBackend, backendScopeKey, createIndexedBackendScopeState } from '../backend.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { StorageScope } from '../contracts.js';
import { IndexedHistory } from '../indexed-history.js';
import { IndexedMap } from '../indexed-map.js';
import { CanonicalOwnershipError } from '../instance-ownership.js';
import { createStagedControl, type StagedControl, type StagedRootData } from '../staged-state.js';
import type { SqliteEngine } from './engine.js';
import { assertLaneIntegrity } from './fences.js';
import {
  cloneDurableLanes,
  decodeDurableLanes,
  JOURNAL_LANE_VERSION,
  type DurableLanes,
} from './journal.js';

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
  /** S1b: the durable lane envelope, present only when the backend runs
   * durable lanes (extended modules). */
  readonly lanes?: DurableLanes;
}

export const encodeScopeState = (state: BackendScopeState, lanes?: DurableLanes | null): string => {
  const snapshot: ScopeSnapshot = {
    version: SQLITE_SCOPE_SNAPSHOT_VERSION,
    chains: [...state.chains].map(([key, chain]) => [
      key,
      { allocation: chain.allocation, head: chain.head, disposed: chain.disposed, records: [...chain.records] },
    ]),
    genesis: [...state.genesis],
    index: [...state.index],
    records: [...state.records],
    aggregates: [...state.aggregates],
    commits: [...state.commits],
    ...(lanes ? { lanes } : {}),
  };
  return JSON.stringify(snapshot);
};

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
  /** Encoded ordinary state, or null when the scope has no loaded state yet. */
  readonly state: string | null;
  /** Pre-operation staged attachment reference. Attachments are frozen at
   * publication, so holding the reference across the persist is safe. */
  readonly attachment: unknown;
  /** S1b: pre-operation durable lane envelope, restored on rollback. */
  readonly lanes: DurableLanes | null;
}

export interface SqliteBackendOptions {
  /** S1b: persist and rehydrate the durable lane envelope (journal
   * segments, fenced checkpoints, fence lanes) for this backend. */
  readonly durableLanes?: boolean;
}

export class SqliteStateBackend extends MemoryBackend {
  private readonly knownScopes = new Map<string, StorageScope>();
  private admitted = false;
  private readonly transactions = new AsyncLocalStorage<{ key: string; active: boolean }>();
  /** S1b: the durable lane envelope per scope key, loaded from the
   * persisted row and refreshed on every flush. */
  private readonly lanesByScope = new Map<string, DurableLanes>();
  /** Scopes whose staged control was touched: flushed at close even when
   * no ordinary mutation happened, so fence-only scopes stay durable. */
  private readonly laneScopes = new Map<string, StorageScope>();
  private readonly hydratedControls = new Set<string>();
  private laneIncarnation = '';
  readonly lanesDurable: boolean;

  /** The kernel incarnation the durable lanes are bound to. Lanes persisted
   * under another incarnation are not rehydrated. */
  noteIncarnation(incarnation: string): void {
    this.laneIncarnation = incarnation;
  }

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

  constructor(private readonly engine: SqliteEngine, options: SqliteBackendOptions = {}) {
    super(createIndexedBackendScopeState);
    this.lanesDurable = options.durableLanes === true;
    engine.db.exec('CREATE TABLE IF NOT EXISTS cm_scopes(key TEXT PRIMARY KEY, state TEXT NOT NULL)');
  }

  /** S1b: the staged control of a durable-lane module rehydrates from the
   * persisted lane envelope, so fences, journal lanes and consumer
   * checkpoints survive close and reopen. */
  override controlState<T>(scope: StorageScope, namespace: string, create: () => T): T {
    if (!this.lanesDurable || namespace !== 'staged-runtime-v1') {
      return super.controlState(scope, namespace, create);
    }
    // Load the persisted row (and its lanes) before hydrating.
    this.scopeState(scope);
    this.laneScopes.set(backendScopeKey(scope), { tenantId: scope.tenantId, workspaceId: scope.workspaceId });
    const control = super.controlState(scope, namespace, create) as unknown as StagedControl;
    this.hydrateLanes(scope, control);
    return control as unknown as T;
  }

  private hydrateLanes(scope: StorageScope, control: StagedControl): void {
    const key = backendScopeKey(scope);
    if (this.hydratedControls.has(key)) return;
    this.hydratedControls.add(key);
    const lanes = this.lanesByScope.get(key);
    if (!lanes || lanes.incarnation !== this.laneIncarnation) return;
    for (const lane of lanes.fences) {
      control.fences.set(lane.fenceId, Object.freeze({ value: Object.freeze({ ...lane.value }), ownerId: lane.ownerId, expiresAt: lane.expiresAt }));
    }
    for (const [ownerId, fenceId] of Object.entries(lanes.journalLanes)) control.journalLanes.set(ownerId, fenceId);
    for (const [name, consumer] of Object.entries(lanes.consumers)) {
      control.consumers.set(name, { ...consumer, actions: consumer.actions.map((action) => ({ ...action })) });
    }
  }

  /** Collect the current durable lane envelope of a scope from the live
   * staged attachment and control; null when this backend runs no lanes. */
  private collectLanes(scope: StorageScope, key: string): DurableLanes | null {
    if (!this.lanesDurable) return null;
    const state = this.scopes.get(key);
    const attachment = state?.attachment;
    const journal =
      attachment !== undefined && (attachment as StagedRootData).kind === 'staged-root-v1'
        ? [...(attachment as StagedRootData).journal].map((event) => ({
            ...event,
            scope: { ...event.scope },
            ...(event.segment === undefined ? {} : { segment: { ...event.segment } }),
          }))
        : [];
    const control = this.controlState(scope, 'staged-runtime-v1', createStagedControl) as unknown as StagedControl;
    return {
      version: JOURNAL_LANE_VERSION,
      incarnation: this.laneIncarnation,
      journal,
      consumers: Object.fromEntries(
        [...control.consumers].map(([name, consumer]) => [name, { ...consumer, actions: consumer.actions.map((action) => ({ ...action })) }]),
      ),
      fences: [...control.fences].map(([fenceId, lane]) => ({
        fenceId,
        value: { ...lane.value },
        ownerId: lane.ownerId,
        expiresAt: lane.expiresAt,
      })),
      journalLanes: Object.fromEntries(control.journalLanes),
    };
  }

  /** S1b: the durable lane envelope of a scope as persisted; null when the
   * scope carries none. Loads the scope row first. */
  readDurableLanes(scope: StorageScope): DurableLanes | null {
    this.scopeState(scope);
    const lanes = this.lanesByScope.get(backendScopeKey(scope));
    return lanes ? cloneDurableLanes(lanes) : null;
  }

  override scopeState(scope: { readonly tenantId: string; readonly workspaceId: string }): BackendScopeState {
    const key = backendScopeKey(scope);
    const live = this.scopes.get(key);
    if (live) return live;
    this.knownScopes.set(key, { tenantId: scope.tenantId, workspaceId: scope.workspaceId });
    const row = this.engine.db.prepare('SELECT state FROM cm_scopes WHERE key = ?').get(key) as
      | { state: string }
      | undefined;
    const state = row === undefined ? createIndexedBackendScopeState() : decodeScopeState(row.state);
    if (row !== undefined) {
      const lanes = decodeDurableLanes(row.state);
      if (lanes) this.lanesByScope.set(key, lanes);
    }
    this.scopes.set(key, state);
    return state;
  }

  /** Pre-mutation snapshot for atomic rollback: a rejected persist must
   * not leave the in-memory root, receipts or related state published.
   * The snapshot carries the pre-operation staged attachment and durable
   * lanes, so restoring it also retracts rejected visibility effects
   * (barriers, coverage, disposal) instead of retaining them from the
   * rejected successor. */
  snapshotScope(scope: StorageScope): SqliteScopeSnapshot {
    const key = backendScopeKey(scope);
    const state = this.scopes.get(key);
    const lanes = this.lanesByScope.get(key);
    if (!state) return { state: null, attachment: undefined, lanes: lanes ? cloneDurableLanes(lanes) : null };
    return { state: encodeScopeState(state), attachment: state.attachment, lanes: lanes ? cloneDurableLanes(lanes) : null };
  }

  restoreScope(scope: StorageScope, snapshot: SqliteScopeSnapshot): void {
    const key = backendScopeKey(scope);
    if (snapshot.lanes) this.lanesByScope.set(key, snapshot.lanes);
    else this.lanesByScope.delete(key);
    if (snapshot.state === null) {
      this.scopes.delete(key);
      this.knownScopes.delete(key);
      return;
    }
    const restored = decodeScopeState(snapshot.state);
    if (snapshot.attachment !== undefined) Object.assign(restored, { attachment: snapshot.attachment });
    this.scopes.set(key, restored);
  }

  flushScope(scope: StorageScope): void {
    const key = backendScopeKey(scope);
    const state = this.scopes.get(key);
    const lanes = this.collectLanes(scope, key);
    if (!state && lanes === null) return;
    if (lanes) assertLaneIntegrity(lanes);
    const snapshot = encodeScopeState(state ?? createIndexedBackendScopeState(), lanes);
    const db = this.engine.db;
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (!/busy|locked/i.test((error as Error)?.message ?? '')) throw error;
      throw new CanonicalOwnershipError('instance-busy', `SQLite persist could not start: ${(error as Error).message}`);
    }
    try {
      this.engine.assertOwnership();
      db.prepare('INSERT INTO cm_scopes(key, state) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET state = excluded.state').run(
        key,
        snapshot,
      );
      this.engine.assertOwnership();
      // S1b: lane integrity is re-checked at commit, inside the transaction.
      if (lanes) assertLaneIntegrity(lanes);
      db.exec('COMMIT');
      if (lanes) this.lanesByScope.set(key, cloneDurableLanes(lanes));
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw error;
    }
  }

  flushAll(): void {
    const scopes = new Map<string, StorageScope>();
    for (const [key, scope] of this.knownScopes) scopes.set(key, scope);
    for (const [key, scope] of this.laneScopes) scopes.set(key, scope);
    for (const scope of scopes.values()) this.flushScope(scope);
  }
}
