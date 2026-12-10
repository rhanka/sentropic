// engram-memory SQLite registration and storage: explicit host driver
// injection (owner decision 2026-10-20). The host composition imports the
// public cluster-mesh SQLite backend/provider and passes it explicitly;
// Engram receives the neutral binding only, never a driver, raw SQL
// connection or cluster-mesh import. Wiring to the installed generic
// provider seam lands in G1d; until then construction refuses with typed
// errors instead of selecting a fallback or an implicit driver.

import { StorageDeniedError, StorageIdempotencyConflictError, StorageInvalidCommandError, StorageUnavailableError } from '../storage/errors.js';
import { randomUUID } from 'node:crypto';
import type { EncodedValue, PageLimits } from '../storage/contracts.js';
import type { U64AtomicUnit } from '../storage/atomic.js';
import type { MemoryKernelTransactionPort } from './wire-adaptation.js';
import { createMemoryNeutralHandle, type MemoryNeutralKernelPort } from './neutral-handle.js';
import type { NeutralMemoryHandle, NeutralWriterFence } from './neutral-contract.js';
import { createSqliteKernel, type SqliteKernel } from '../storage/sqlite/index.js';
import type { SqliteOpenOptions } from '../storage/sqlite/engine.js';
import { MEMORY_DESCRIPTOR, MEMORY_REQUIRED_PROFILES } from './manifest.js';
import { MEMORY_DREAMING_SQLITE_QUERIES, MEMORY_SQLITE_QUERIES } from './sqlite-queries.js';
import { MEMORY_STORAGE_LIMITS } from './limits.js';
import { isCanonicalU64 } from './codec.js';
import type { MemoryNeutralHostDriver } from './neutral-handle.js';
import type { MemoryHostBinding } from './binding.js';

/** Typed refusal when no host driver is injected. Mirrors Engram's host-driver guard. */
export class MemoryHostDriverRequiredError extends Error {
  readonly code = 'HOST_DRIVER_REQUIRED' as const;
  constructor(message = 'Memory SQLite storage requires an explicit host-injected driver provider') {
    super(message);
    this.name = 'MemoryHostDriverRequiredError';
  }
}

export interface MemorySqliteDriverIdentity {
  readonly name: string;
  readonly version: string;
  readonly artifactDigest: string;
}

/**
 * Qualified backend-owned provider, with its installed artifact identity
 * and open/close lifecycle. The provider opens through the generic SQLite
 * engine's existing isolated owner process; it never injects an arbitrary
 * caller-owned handle, transfers a live connection across processes, loads
 * host callbacks into the owner, or overrides memory identity, ownership
 * checks or mandatory policy.
 */
export interface MemorySqliteDriverProvider {
  readonly identity: MemorySqliteDriverIdentity;
  readonly engineFloor: string;
}

export interface MemorySqliteProfileStatus {
  readonly profile: string;
  readonly status: 'pending-qualification';
}

export interface MemorySqliteQualification {
  readonly engineFloor: string;
  readonly journalMode: 'WAL';
  readonly synchronous: 'FULL';
  readonly lockingMode: 'EXCLUSIVE';
  readonly isolation: 'process';
  readonly requiredProfiles: readonly MemorySqliteProfileStatus[];
}

/** Pinned engine floor; kept literal so this leaf loads no backend. Tests pin it to the engine constant. */
export const MEMORY_SQLITE_ENGINE_FLOOR = '3.51.3' as const;

export const MEMORY_SQLITE_QUALIFICATION: MemorySqliteQualification = Object.freeze({
  engineFloor: MEMORY_SQLITE_ENGINE_FLOOR,
  journalMode: 'WAL',
  synchronous: 'FULL',
  lockingMode: 'EXCLUSIVE',
  isolation: 'process',
  requiredProfiles: Object.freeze(
    MEMORY_REQUIRED_PROFILES.map((profile) => Object.freeze({ profile, status: 'pending-qualification' as const })),
  ),
});

export interface MemorySqliteRegistration {
  readonly descriptor: typeof MEMORY_DESCRIPTOR;
  readonly qualification: typeof MEMORY_SQLITE_QUALIFICATION;
  readonly queries: typeof MEMORY_SQLITE_QUERIES;
  readonly dreamingQueries: typeof MEMORY_DREAMING_SQLITE_QUERIES;
  readonly limits: typeof MEMORY_STORAGE_LIMITS;
}

export const createMemorySqliteRegistration = async (): Promise<MemorySqliteRegistration> =>
  Object.freeze({
    descriptor: MEMORY_DESCRIPTOR,
    qualification: MEMORY_SQLITE_QUALIFICATION,
    queries: MEMORY_SQLITE_QUERIES,
    dreamingQueries: MEMORY_DREAMING_SQLITE_QUERIES,
    limits: MEMORY_STORAGE_LIMITS,
  });

export interface MemorySqliteStorageOptions {
  readonly path: string;
  readonly open?: Omit<SqliteOpenOptions, 'path'>;
  readonly driver: MemorySqliteDriverProvider;
}

const HEX64 = /^[a-f0-9]{64}$/;

const parseEngine = (version: string): [number, number, number] => {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  if (!match) throw new StorageUnavailableError(`unreadable memory driver engine version: ${version}`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
};

const engineAtLeast = (version: string, floor: string): boolean => {
  const [a, b, c] = parseEngine(version);
  const [x, y, z] = parseEngine(floor);
  return a !== x ? a > x : b !== y ? b > y : c >= z;
};

export const checkMemorySqliteDriver = (driver: unknown): MemorySqliteDriverProvider => {
  if (typeof driver !== 'object' || driver === null) {
    throw new MemoryHostDriverRequiredError();
  }
  const candidate = (driver as { readonly identity?: unknown; readonly engineFloor?: unknown }).identity;
  const floor = (driver as { readonly engineFloor?: unknown }).engineFloor;
  if (
    typeof candidate !== 'object' ||
    candidate === null ||
    typeof (candidate as Record<string, unknown>)['name'] !== 'string' ||
    ((candidate as Record<string, unknown>)['name'] as string).length === 0 ||
    typeof (candidate as Record<string, unknown>)['version'] !== 'string' ||
    ((candidate as Record<string, unknown>)['version'] as string).length === 0 ||
    typeof (candidate as Record<string, unknown>)['artifactDigest'] !== 'string' ||
    !HEX64.test((candidate as Record<string, unknown>)['artifactDigest'] as string)
  ) {
    throw new MemoryHostDriverRequiredError('memory driver provider requires a named versioned artifact identity');
  }
  if (typeof floor !== 'string' || !engineAtLeast(floor, MEMORY_SQLITE_ENGINE_FLOOR)) {
    throw new StorageUnavailableError('memory driver engine is below the qualified floor');
  }
  return driver as MemorySqliteDriverProvider;
};

/**
 * SQLite storage assembly. Validates the explicit host provider, then
 * refuses: the G1d wiring to the installed generic provider seam and the
 * S-gated durable profiles (boundaries, outbox, fencing) are unavailable
 * in this increment. Failed construction acquires nothing and selects no
 * fallback.
 */
export const createMemorySqliteStorage = async (options: MemorySqliteStorageOptions): Promise<never> => {
  checkMemorySqliteDriver(options?.driver);
  if (typeof options?.path !== 'string' || options.path.length === 0) {
    throw new MemoryHostDriverRequiredError('memory SQLite storage requires a store path');
  }
  throw new StorageUnavailableError(
    'memory SQLite composition requires the G1d provider seam and qualified durable profiles',
  );
};

/**
 * Row 19b (6A-S1a-2): SQLite record store. The row-18 `SqliteKernel` owns
 * the file (exclusive owner process, WAL/FULL/EXCLUSIVE durability, module
 * identity gating); the memory record tables live beside the kernel tables
 * on the engine connection, and the host driver session runs the handle's
 * fence SQL on that same single-owner connection.
 */
export interface MemorySqliteStoreOptions {
  readonly path: string;
  readonly open?: Omit<SqliteOpenOptions, 'path'>;
  readonly driver: MemorySqliteDriverProvider;
  readonly binding: MemoryHostBinding;
}

export interface MemorySqliteStore {
  readonly kernel: SqliteKernel;
  readonly driver: MemoryNeutralHostDriver;
  readonly readStoredRecord: (key: string) => { readonly bytes: EncodedValue; readonly contentHash: string } | null;
  readonly close: () => void;
}

/** Session over the engine connection: rewrites `$n` placeholders to `?` for node:sqlite. Text-only. */
const sqliteSessionFor = (db: SqliteKernel['engine']['db']): MemoryWorkflowStoreSession => ({
  execute: async ({ text, values }: { text: string; values: readonly unknown[] }): Promise<{ rows: Record<string, unknown>[] }> => {
    const sql = text.replace(/\$(\d+)/g, '?');
    const params = values.map((value) => {
      if (typeof value !== 'string') throw new StorageInvalidCommandError('memory SQLite session carries text only');
      return value;
    });
    if (/^\s*SELECT/i.test(text)) {
      return { rows: db.prepare(sql).all(...params) as Record<string, unknown>[] };
    }
    db.prepare(sql).run(...params);
    return { rows: [] };
  },
});

export const openMemorySqliteStore = (options: MemorySqliteStoreOptions): MemorySqliteStore => {
  checkMemorySqliteDriver(options?.driver);
  if (typeof options?.path !== 'string' || options.path.length === 0) {
    throw new MemoryHostDriverRequiredError('memory SQLite record store requires a store path');
  }
  if (typeof options?.binding !== 'object' || options.binding === null || !options.binding.memoryGrant) {
    throw new StorageDeniedError('memory SQLite record store requires the assembled host binding');
  }
  const kernel: SqliteKernel = createSqliteKernel({
    ...(options?.open ?? {}),
    path: options.path,
    moduleId: 'engram-memory',
  });
  try {
    kernel.engine.db.exec(
      'CREATE TABLE IF NOT EXISTS memory_records(key TEXT PRIMARY KEY, bytes TEXT NOT NULL, content_hash TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS memory_index_entries(key TEXT PRIMARY KEY, digest TEXT NOT NULL, result_hash TEXT);' +
      'CREATE TABLE IF NOT EXISTS memory_commits(cursor INTEGER PRIMARY KEY AUTOINCREMENT, commit_id TEXT NOT NULL UNIQUE);',
    );
  } catch (error) {
    kernel.close();
    throw error;
  }
  const readStoredRecord = (key: string): { bytes: EncodedValue; contentHash: string } | null => {
    const row = kernel.engine.db.prepare('SELECT bytes, content_hash FROM memory_records WHERE key = ?').get(key) as
      | { bytes: string; content_hash: string }
      | undefined;
    if (!row) return null;
    return { bytes: JSON.parse(row.bytes) as EncodedValue, contentHash: row.content_hash };
  };
  const driver: MemoryNeutralHostDriver = {
    transaction: async (_txOptions, operation) => {
      kernel.engine.assertOwnership();
      return operation(sqliteSessionFor(kernel.engine.db));
    },
  };
  return Object.freeze({
    kernel,
    driver,
    readStoredRecord: (key: string) => {
      kernel.engine.assertOwnership();
      return readStoredRecord(key);
    },
    close: (): void => { kernel.close(); },
  });
};

/** Kernel-transaction port over the record store: record/index reads and validate-then-apply writes. */
export const createMemorySqliteRecordPort = (
  store: MemorySqliteStore,
  noteApply?: () => void,
): MemoryKernelTransactionPort => {
  const { kernel } = store;
  const assertReadBounds = (keys: readonly string[], limits: PageLimits): void => {
    if (
      !Number.isSafeInteger(limits.maxRecords) ||
      !Number.isSafeInteger(limits.maxEncodedBytes) ||
      limits.maxRecords < 1 ||
      limits.maxEncodedBytes < 1 ||
      keys.length > limits.maxRecords
    ) {
      throw new StorageInvalidCommandError('invalid record read bounds');
    }
  };
  return Object.freeze({
    readAggregate: async () => {
      throw new StorageUnavailableError('memory SQLite assembly serves records only until the G1d backend is qualified');
    },
    readRecords: async (keys: readonly string[], limits: PageLimits) => {
      kernel.engine.assertOwnership();
      assertReadBounds(keys, limits);
      const rows: { key: string; bytes: EncodedValue; contentHash: string }[] = [];
      for (const key of [...new Set(keys)].sort()) {
        const found = store.readStoredRecord(key);
        if (found) rows.push({ key, ...found });
      }
      if (Buffer.byteLength(JSON.stringify(rows), 'utf8') > limits.maxEncodedBytes) {
        throw new StorageInvalidCommandError('record result exceeds byte budget');
      }
      return rows;
    },
    readChain: async () => {
      throw new StorageUnavailableError('memory SQLite assembly serves records only until the G1d backend is qualified');
    },
    findIdempotency: async ({ key }: { key: string }) => {
      kernel.engine.assertOwnership();
      const row = kernel.engine.db.prepare('SELECT digest, result_hash FROM memory_index_entries WHERE key = ?').get(key) as
        | { digest: string; result_hash: string | null }
        | undefined;
      return row ? { digest: row.digest, resultHash: row.result_hash } : null;
    },
    apply: async (unit: U64AtomicUnit) => {
      kernel.engine.assertOwnership();
      noteApply?.();
      if (unit.guards.length > 0) throw new StorageInvalidCommandError('memory SQLite assembly evaluates no guards');
      if (
        unit.appends.length > 0 || unit.updates.length > 0 || unit.relationships.length > 0 ||
        unit.barriers.length > 0 || unit.purgeIntents.length > 0
      ) {
        throw new StorageInvalidCommandError('memory SQLite assembly persists records only');
      }
      const db = kernel.engine.db;
      for (const record of unit.records) {
        const existing = store.readStoredRecord(record.key);
        if (!existing) {
          db.prepare('INSERT INTO memory_records(key, bytes, content_hash) VALUES(?, ?, ?)').run(
            record.key, JSON.stringify(record.bytes), record.contentHash);
          continue;
        }
        if (existing.contentHash === record.contentHash
          && existing.bytes.format === record.bytes.format
          && existing.bytes.data === record.bytes.data) continue;
        // Record representations are immutable: an existing row with a
        // differing hash, encoding or data is refused.
        throw new StorageIdempotencyConflictError('immutable representation conflict');
      }
      for (const write of unit.indexWrites) {
        const row = db.prepare('SELECT digest FROM memory_index_entries WHERE key = ?').get(write.key) as
          | { digest: string }
          | undefined;
        if (row) {
          if (row.digest !== write.digest) throw new StorageIdempotencyConflictError('command digest conflict');
          continue;
        }
        db.prepare('INSERT INTO memory_index_entries(key, digest, result_hash) VALUES(?, ?, ?)').run(
          write.key, write.digest, write.resultHash);
      }
    },
  });
};

/** Neutral assembly over the record store: fenced single-transaction handle. */
export interface MemorySqliteNeutralAssemblyOptions extends MemorySqliteStoreOptions {}

export interface MemorySqliteNeutralAssembly {
  readonly handle: NeutralMemoryHandle;
  readonly readRecord: (key: string) => Promise<{ readonly bytes: EncodedValue; readonly contentHash: string } | null>;
  readonly close: () => void;
}

/** Row 19b durable workflow machine (crash recovery, single-use elicitation). One state machine, two bindings. */
export type MemoryWorkflowPreimage = Record<string, unknown>;
export type MemoryWorkflowLookupKey = Record<string, unknown>;
export type MemoryWorkflowSession = Record<string, unknown>;

export interface MemoryWorkflowReservation {
  readonly lookup_key: unknown;
  readonly preimage: unknown;
  readonly audit_id: string;
  readonly operation_digest: string;
  readonly policy_versions: unknown;
  readonly execution_generation: string;
  readonly recovery_state:
    | 'pending_confirmation'
    | 'authorized_uncommitted'
    | 'executing_unknown_outcome'
    | 'canonical_committed_receipt'
    | 'completed_response';
  readonly confirmation_ref?: string;
  readonly canonical_replay_ref?: string;
  readonly stored_output?: unknown;
}

export type MemoryWorkflowReservationResult =
  | { readonly ok: true; readonly value: MemoryWorkflowReservation }
  | { readonly ok: false; readonly error_code: 'NOT_FOUND' | 'INVALID_SCHEMA' | 'MUTATION_OUTCOME_UNKNOWN'; readonly message: string };

export type MemoryWorkflowProjector = (preimage: MemoryWorkflowPreimage) =>
  | { readonly ok: true; readonly value: { readonly operation_digest: string; readonly policy_versions: unknown; readonly audit_id: string } }
  | { readonly ok: false; readonly error_code: string; readonly message?: string };

export interface MemoryWorkflowReservationPort {
  readonly reserveOrLoad: (lookupKey: MemoryWorkflowLookupKey, preimage: MemoryWorkflowPreimage) => Promise<MemoryWorkflowReservationResult>;
  readonly attachConfirmation: (reservationRef: string, confirmationRef: string, operationDigest: string, session: MemoryWorkflowSession) => Promise<MemoryWorkflowReservationResult>;
  readonly claimFencedExecution: (reservationRef: string, executionGeneration: string) => Promise<MemoryWorkflowReservationResult>;
  readonly reconcileCanonicalOutcome: (reservationRef: string, canonicalReplayRef: string) => Promise<MemoryWorkflowReservationResult>;
  readonly recordCompletion: (reservationRef: string, storedOutput: unknown) => Promise<MemoryWorkflowReservationResult>;
}

export interface MemoryWorkflowStoreSession {
  readonly execute: (statement: { readonly text: string; readonly values: readonly unknown[] }) => Promise<{ readonly rows: readonly Record<string, unknown>[] }>;
}

const workflowOk = (value: MemoryWorkflowReservation): MemoryWorkflowReservationResult => ({ ok: true, value });
const workflowFail = (error_code: 'NOT_FOUND' | 'INVALID_SCHEMA' | 'MUTATION_OUTCOME_UNKNOWN', message: string): MemoryWorkflowReservationResult =>
  ({ ok: false, error_code, message });

const workflowDeepEqual = (left: unknown, right: unknown): boolean => {
  if (left === right) return true;
  if (typeof left !== 'object' || typeof right !== 'object' || left === null || right === null) return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const keys = Object.keys(leftRecord);
  if (keys.length !== Object.keys(rightRecord).length) return false;
  return keys.every((key) => key in rightRecord && workflowDeepEqual(leftRecord[key], rightRecord[key]));
};

const PENDING_TOOLS = ['engram_memory_withdraw', 'engram_memory_forget'];

export const createMemoryWorkflowReservationPort = (input: {
  readonly transact: <T>(operation: (session: MemoryWorkflowStoreSession) => Promise<T>) => Promise<T>;
  readonly project: MemoryWorkflowProjector;
  readonly reservationsTable: string;
  readonly confirmationsTable: string;
}): MemoryWorkflowReservationPort => {
  const { transact, project, reservationsTable, confirmationsTable } = input;
  const readEntry = async (session: MemoryWorkflowStoreSession, ref: string): Promise<MemoryWorkflowReservation | null> => {
    const row = (await session.execute({
      text: `SELECT entry FROM ${reservationsTable} WHERE ref = $1`, values: [ref],
    })).rows[0];
    return row ? (JSON.parse(String(row['entry'])) as MemoryWorkflowReservation) : null;
  };
  return {
    reserveOrLoad: (lookupKey, preimage) => transact(async (session) => {
      const projected = project(preimage);
      if (!projected.ok) return workflowFail('INVALID_SCHEMA', 'workflow projection refused the preimage');
      const reservationRef = String(preimage['reservation_ref'] ?? '');
      if (!reservationRef) return workflowFail('INVALID_SCHEMA', 'workflow preimage requires a reservation ref');
      const auditId = typeof projected.value.audit_id === 'string' ? projected.value.audit_id : '';
      if (!auditId) return workflowFail('INVALID_SCHEMA', 'workflow reservation requires an audit id');
      const toolName = String(preimage['tool_name'] ?? '');
      const entry: MemoryWorkflowReservation = {
        lookup_key: lookupKey, preimage, audit_id: auditId,
        operation_digest: projected.value.operation_digest, policy_versions: projected.value.policy_versions,
        execution_generation: '0',
        recovery_state: PENDING_TOOLS.includes(toolName) ? 'pending_confirmation' : 'authorized_uncommitted',
      };
      const key = JSON.stringify(lookupKey);
      // One reservation ref binds one lookup key: a loaded ref under a
      // different lookup key is a cross-binding attempt, not a replay.
      const bound = (await session.execute({
        text: `SELECT lookup_key FROM ${reservationsTable} WHERE ref = $1`, values: [reservationRef],
      })).rows[0];
      if (bound && String(bound['lookup_key']) !== key) {
        return workflowFail('INVALID_SCHEMA', 'reservation ref is bound to another lookup key');
      }
      await session.execute({
        text: `INSERT INTO ${reservationsTable}(ref, lookup_key, entry) VALUES($1, $2, $3) ON CONFLICT DO NOTHING`,
        values: [reservationRef, key, JSON.stringify(entry)],
      });
      const stored = (await session.execute({
        text: `SELECT entry FROM ${reservationsTable} WHERE lookup_key = $1`, values: [key],
      })).rows[0];
      if (!stored) return workflowFail('NOT_FOUND', 'workflow reservation was not retained');
      return workflowOk(JSON.parse(String(stored['entry'])) as MemoryWorkflowReservation);
    }),
    attachConfirmation: (ref, confirmationRef, digest, session) => transact(async (tx) => {
      const entry = await readEntry(tx, ref);
      if (!entry) return workflowFail('NOT_FOUND', `unknown workflow reservation '${ref}'`);
      if (entry.operation_digest !== digest) return workflowFail('INVALID_SCHEMA', 'confirmation digest differs');
      const preimage = (entry.preimage ?? {}) as Record<string, unknown>;
      const principalNamespace = String(session['principal_namespace'] ?? '');
      const principalId = String(session['principal_id'] ?? '');
      const tenantId = String(session['tenant_id'] ?? '');
      const sessionId = String(session['session_id'] ?? '');
      if (!principalNamespace || !principalId || !tenantId || !sessionId) {
        return workflowFail('INVALID_SCHEMA', 'confirmation session tuple is incomplete');
      }
      if (String(preimage['principal_namespace'] ?? '') !== principalNamespace
        || String(preimage['principal_id'] ?? '') !== principalId
        || String(preimage['tenant_id'] ?? '') !== tenantId) {
        return workflowFail('INVALID_SCHEMA', 'confirmation session differs from the reservation principal');
      }
      const sessionBinding = JSON.stringify([principalNamespace, principalId, tenantId, sessionId]);
      const consumed = (await tx.execute({
        text: `SELECT reservation_ref, session_binding FROM ${confirmationsTable} WHERE confirmation_ref = $1`,
        values: [confirmationRef],
      })).rows[0];
      if (consumed) {
        if (consumed['reservation_ref'] !== ref || consumed['session_binding'] !== sessionBinding) {
          return workflowFail('INVALID_SCHEMA', 'confirmation ref is single-use');
        }
        if (entry.confirmation_ref !== confirmationRef) {
          return workflowFail('INVALID_SCHEMA', 'confirmation ref is not attached to this reservation');
        }
        return workflowOk(entry);
      }
      // OD3a: only a pending reservation accepts a fresh elicitation ref;
      // a different ref after the first attachment is refused.
      if (entry.recovery_state !== 'pending_confirmation' || entry.confirmation_ref !== undefined) {
        return workflowFail('INVALID_SCHEMA', 'reservation is no longer pending confirmation');
      }
      await tx.execute({
        text: `INSERT INTO ${confirmationsTable}(confirmation_ref, reservation_ref, session_binding) VALUES($1, $2, $3)`,
        values: [confirmationRef, ref, sessionBinding],
      });
      const next: MemoryWorkflowReservation = { ...entry, confirmation_ref: confirmationRef,
        recovery_state: 'authorized_uncommitted' };
      await tx.execute({
        text: `UPDATE ${reservationsTable} SET entry = $1 WHERE ref = $2`, values: [JSON.stringify(next), ref],
      });
      return workflowOk(next);
    }),
    claimFencedExecution: (ref, generation) => transact(async (tx) => {
      const entry = await readEntry(tx, ref);
      if (!entry) return workflowFail('NOT_FOUND', `unknown workflow reservation '${ref}'`);
      if (entry.recovery_state === 'executing_unknown_outcome') {
        return workflowFail('MUTATION_OUTCOME_UNKNOWN', 'reservation is executing');
      }
      if (entry.recovery_state !== 'authorized_uncommitted') {
        return workflowFail('INVALID_SCHEMA', 'reservation is not authorized-uncommitted');
      }
      if (!isCanonicalU64(generation) || BigInt(generation) < BigInt(entry.execution_generation)) {
        return workflowFail('INVALID_SCHEMA', 'execution generation must be a canonical u64 and not regress');
      }
      const next: MemoryWorkflowReservation = { ...entry,
        execution_generation: generation, recovery_state: 'executing_unknown_outcome' };
      await tx.execute({
        text: `UPDATE ${reservationsTable} SET entry = $1 WHERE ref = $2`, values: [JSON.stringify(next), ref],
      });
      return workflowOk(next);
    }),
    reconcileCanonicalOutcome: (ref, replayRef) => transact(async (tx) => {
      const entry = await readEntry(tx, ref);
      if (!entry) return workflowFail('NOT_FOUND', `unknown workflow reservation '${ref}'`);
      if (!replayRef) return workflowFail('INVALID_SCHEMA', 'canonical reconcile requires a replay ref');
      // Idempotent once a receipt exists: the same replay ref returns the
      // entry as is, a different one is refused; a completed entry never
      // regresses to canonical.
      if (entry.recovery_state === 'canonical_committed_receipt'
        || entry.recovery_state === 'completed_response') {
        if (entry.canonical_replay_ref !== replayRef) {
          return workflowFail('INVALID_SCHEMA', 'canonical replay ref differs from the recorded receipt');
        }
        return workflowOk(entry);
      }
      const next: MemoryWorkflowReservation = { ...entry,
        canonical_replay_ref: replayRef, recovery_state: 'canonical_committed_receipt' };
      await tx.execute({
        text: `UPDATE ${reservationsTable} SET entry = $1 WHERE ref = $2`, values: [JSON.stringify(next), ref],
      });
      return workflowOk(next);
    }),
    recordCompletion: (ref, output) => transact(async (tx) => {
      const entry = await readEntry(tx, ref);
      if (!entry) return workflowFail('NOT_FOUND', `unknown workflow reservation '${ref}'`);
      if (entry.recovery_state === 'completed_response') {
        if (!workflowDeepEqual(entry.stored_output, output)) {
          return workflowFail('INVALID_SCHEMA', 'completed reservation output differs');
        }
        return workflowOk(entry);
      }
      if (entry.recovery_state !== 'canonical_committed_receipt') {
        return workflowFail('INVALID_SCHEMA', 'reservation has no canonical receipt');
      }
      const next: MemoryWorkflowReservation = { ...entry,
        stored_output: output, recovery_state: 'completed_response' };
      await tx.execute({
        text: `UPDATE ${reservationsTable} SET entry = $1 WHERE ref = $2`, values: [JSON.stringify(next), ref],
      });
      return workflowOk(next);
    }),
  };
};

export interface MemoryWorkflowStoreHandle {
  readonly store: MemoryWorkflowReservationPort;
  readonly close: () => void | Promise<void>;
}

/** SQLite binding of the durable workflow machine: one kernel per store file, one backend transaction per call. */
export const createMemorySqliteWorkflowStoreV1 = (input: {
  readonly path: string;
  readonly project: MemoryWorkflowProjector;
}): MemoryWorkflowStoreHandle => {
  if (typeof input?.path !== 'string' || input.path.length === 0) {
    throw new MemoryHostDriverRequiredError('memory SQLite workflow store requires a store path');
  }
  if (typeof input?.project !== 'function') {
    throw new StorageInvalidCommandError('memory workflow store requires a projector');
  }
  const kernel = createSqliteKernel({ path: input.path, moduleId: 'engram-memory' });
  try {
    kernel.engine.db.exec(
      'CREATE TABLE IF NOT EXISTS memory_workflow_reservations(ref TEXT PRIMARY KEY, lookup_key TEXT UNIQUE NOT NULL, entry TEXT NOT NULL);' +
      'CREATE TABLE IF NOT EXISTS memory_workflow_confirmations(confirmation_ref TEXT PRIMARY KEY, reservation_ref TEXT NOT NULL, session_binding TEXT NOT NULL);',
    );
  } catch (error) {
    kernel.close();
    throw error;
  }
  const transact = async <T>(operation: (session: MemoryWorkflowStoreSession) => Promise<T>): Promise<T> => {
    kernel.engine.assertOwnership();
    const db = kernel.engine.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = await operation(sqliteSessionFor(db));
      db.exec('COMMIT');
      return value;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw error;
    }
  };
  const store = createMemoryWorkflowReservationPort({
    transact, project: input.project,
    reservationsTable: 'memory_workflow_reservations', confirmationsTable: 'memory_workflow_confirmations',
  });
  return { store, close: (): void => { kernel.close(); } };
};

export const createMemorySqliteNeutralAssembly = (
  options: MemorySqliteNeutralAssemblyOptions,
): MemorySqliteNeutralAssembly => {
  const store = openMemorySqliteStore(options);
  const kernel = store.kernel;
  let provisioned: NeutralWriterFence | null = null;
  const kernelPort: MemoryNeutralKernelPort = {
    ownership: {
      handle: { instanceId: kernel.engine.receipt.instanceId, storageEpoch: kernel.engine.receipt.storageEpoch },
      verify: async (): Promise<void> => { kernel.engine.assertOwnership(); },
      release: async (): Promise<void> => { /* the engine close owns terminal release */ },
    },
    provisionFence: async (_grant, fence): Promise<void> => { provisioned = fence; },
    bind: async () => ({
      transact: async <T,>(txOptions: unknown, operation: (tx: MemoryKernelTransactionPort) => Promise<T>) => {
        kernel.engine.assertOwnership();
        const fence = (txOptions as { fence?: NeutralWriterFence } | null)?.fence;
        if (!provisioned || !fence || fence.fenceId !== provisioned.fenceId || fence.epoch !== provisioned.epoch) {
          throw Object.assign(new Error('canonical fence differs'), { code: 'fence-conflict' });
        }
        // Governed validate-then-apply in one backend transaction.
        const db = kernel.engine.db;
        db.exec('BEGIN IMMEDIATE');
        try {
          let applied = 0;
          let failed: { error: unknown } | undefined;
          const port = createMemorySqliteRecordPort(store, () => { applied += 1; });
          const value = await operation({
            ...port,
            apply: async (unit) => {
              if (failed) throw failed.error;
              try {
                await port.apply(unit);
              } catch (error) {
                failed = { error };
                throw error;
              }
            },
          });
          // A caught apply error can leave partial effects inside the transaction.
          if (failed) throw failed.error;
          if (applied === 0) throw new StorageInvalidCommandError('empty transaction');
          const commitId = `sqlite-${randomUUID()}`;
          const commit = db.prepare('INSERT INTO memory_commits(commit_id) VALUES(?)').run(commitId);
          db.exec('COMMIT');
          // Persisted commit sequence: same meaning as the Postgres scope
          // commit sequence. This assembly exposes no journal read, so the
          // cursor orders commits and nothing else.
          return { value, receipt: { commitId, journalCursor: String(commit.lastInsertRowid) } };
        } catch (error) {
          try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
          throw error;
        }
      },
      readAggregate: async () => {
        throw new StorageUnavailableError('memory SQLite assembly serves records only until the G1d backend is qualified');
      },
      readCommitResult: async () => {
        throw new StorageUnavailableError('memory SQLite assembly serves records only until the G1d backend is qualified');
      },
      query: async () => {
        throw new StorageUnavailableError('memory query requires the G1d qualified SQLite backend');
      },
    }),
  };
  const assembly = createMemoryNeutralHandle({
    kernel: kernelPort, binding: options.binding, driver: store.driver, schemaName: 'main', backend: 'sqlite',
  });
  return Object.freeze({
    handle: assembly.handle,
    readRecord: async (key: string) => store.readStoredRecord(key),
    close: (): void => { store.close(); },
  });
};
