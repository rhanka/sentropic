// MEM-C1: the production bindings of the /memory access port on the durable
// session-db handle — the scoped store (records, causal outbox, guards and the
// replay receipt in one kernel transaction), the sealed session turns, and the
// caller directory that says who noted a session.
import { createHash } from 'node:crypto';
import { canonicalizeMemoryJcs } from '../engram-memory/codec.js';
import { assertMemoryTrackOverwrite } from '../engram-memory/postgres.js';
import type { RecordWrite } from '../storage/atomic.js';
import { encodeCompoundKey } from '../storage/contracts.js';
import { StorageIdempotencyConflictError } from '../storage/errors.js';
import { createSessionDbEntries, SessionDbEntryError } from '../session-db/entries.js';
import { MEMORY_PROJECTION_OUTBOX_CHAIN } from '../session-db/open.js';
import {
  SessionDbTransientError, sessionDbUnit, transactOrAnswer, type SessionDbKernelPort, type SessionDbTransaction,
} from '../session-db/kernel.js';
import {
  MemoryCommitGuardError, MemoryStoreTransientError, type AtomicNeutralOutboxCapability, type MemoryCommitGuard,
  type MemoryScopedStorePort, type MemoryStoreRecord, type ScopedOutboxUnit, type SessionDbEntry, type SessionDbPort,
} from './access-port.js';
import type { SessionCallerRefV1 } from './session-binding.js';

const sha256 = (data: string): string => createHash('sha256').update(data, 'utf8').digest('hex');

/** The access port classifies its own transient type; everything else keeps its meaning. */
const asAccessError = (error: unknown): unknown =>
  error instanceof SessionDbTransientError ? new MemoryStoreTransientError(error.message) : error;
const translated = async <T>(operation: () => Promise<T>): Promise<T> => {
  try {
    return await operation();
  } catch (error) {
    throw asAccessError(error);
  }
};

interface CommitIntent {
  readonly inputHash: string;
  readonly commitId: string;
  readonly journalCursor: string;
  readonly units: readonly ScopedOutboxUnit[];
}

export interface KernelMemoryStoreOptions {
  readonly kernel: SessionDbKernelPort;
  readonly outbox: AtomicNeutralOutboxCapability;
  readonly storeId: string;
  readonly fenceId: string;
}

/** The scoped store of the access port. A retry of one operation identity finds
 * its own receipt inside the transaction that would otherwise write, so it
 * allocates no second causal sequence, in this process or another. */
export const createKernelMemoryStore = (options: KernelMemoryStoreOptions): MemoryScopedStorePort => {
  const { kernel, storeId, fenceId } = options;
  const sequenceKey = encodeCompoundKey(['memory-projection-outbox-seq-v1', storeId, fenceId]);

  const unmetGuards = async (tx: SessionDbTransaction, guards: readonly MemoryCommitGuard[]) => {
    const failures: { readonly guard: MemoryCommitGuard; readonly detail: string }[] = [];
    for (const guard of guards) {
      if (guard.kind === 'incumbent-hash') {
        const hash = (await tx.readRecord(guard.key))?.contentHash ?? null;
        if (hash !== guard.contentHash) failures.push({ guard, detail: `incumbent hash of ${guard.key} is ${String(hash)}` });
      } else {
        const version = (await tx.readAggregate(guard.key))?.version ?? 0;
        if (version !== guard.version) failures.push({ guard, detail: `aggregate ${guard.key} at version ${version}, expected ${guard.version}` });
      }
    }
    return failures;
  };

  const commitAtomic: MemoryScopedStorePort['commitAtomic'] = (input) => translated(async () => {
    const { records = [], outboxUnits = [], updates = [], guards = [], idempotencyKey } = input;
    const inputHash = sha256(JSON.stringify({ records, outboxUnits, updates, guards }));
    const intentKey = encodeCompoundKey(['memory-commit-intent-v1', storeId, fenceId, idempotencyKey]);
    const commitId = `commit-${sha256(JSON.stringify([storeId, fenceId, idempotencyKey, inputHash])).slice(0, 32)}`;
    const committed = await transactOrAnswer<CommitIntent>(kernel, async (tx, answer) => {
      const stored = await tx.readRecord(intentKey);
      if (stored !== null) {
        const intent = JSON.parse(stored.bytes.data) as CommitIntent;
        if (intent.inputHash !== inputHash) throw new StorageIdempotencyConflictError('idempotency key reused with a divergent unit');
        return answer(intent);
      }
      const failures = await unmetGuards(tx, guards);
      if (failures.length > 0) throw new MemoryCommitGuardError(failures);
      await assertMemoryTrackOverwrite(records, (key) => tx.readRecord(key));
      const row = outboxUnits.length === 0 ? null : await tx.readAggregate(sequenceKey);
      let causalSeq = row === null ? 0 : Number(row.value.data);
      if (!Number.isSafeInteger(causalSeq) || causalSeq < 0) throw new Error('the outbox causal sequence is corrupt');
      let head = outboxUnits.length === 0 ? null : await tx.readHead(MEMORY_PROJECTION_OUTBOX_CHAIN);
      const units: ScopedOutboxUnit[] = [];
      for (const draft of outboxUnits) {
        causalSeq += 1;
        const unit: ScopedOutboxUnit = { storeId, fenceId, causalSeq, ...draft };
        const bytes = JSON.stringify(unit);
        const hash = sha256(bytes);
        await tx.apply(sessionDbUnit({ appends: [{
          chainId: MEMORY_PROJECTION_OUTBOX_CHAIN,
          record: { id: encodeCompoundKey([storeId, fenceId, String(causalSeq)]), bytes, hash },
          expectation: head === null ? { kind: 'absent', allocation: '0' } : { kind: 'head', hash: head },
        }] }));
        head = hash;
        units.push(unit);
      }
      // A commit that journals is addressed by its position in the causal journal.
      const journalCursor = units.length === 0 ? `cursor-${commitId}` : String(causalSeq);
      const intent: CommitIntent = { inputHash, commitId, journalCursor, units };
      const data = JSON.stringify(intent);
      await tx.apply(sessionDbUnit({
        records: [...records, { key: intentKey, bytes: { format: 'utf8', data }, contentHash: `sha256:${sha256(data)}` }],
        updates: [
          ...updates,
          ...(units.length === 0 ? []
            : [{ key: sequenceKey, version: (row?.version ?? 0) + 1, value: { format: 'utf8' as const, data: String(causalSeq) } }]),
        ],
      }));
      return intent;
    });
    return { commitId: committed.commitId, journalCursor: committed.journalCursor, units: committed.units };
  });

  return Object.freeze({
    outboxCapability: options.outbox,
    commitAtomic,
    readRecord: (key: string) => translated(async () => {
      const row = await kernel.readRecord(key);
      return row === null ? null : { key, bytes: row.bytes as MemoryStoreRecord['bytes'], contentHash: row.contentHash };
    }),
    readAggregate: (key: string) => translated(() => kernel.readAggregate(key)),
    readOutboxUnits: (afterCausalSeq: number) => translated(async () =>
      (await kernel.readChain(MEMORY_PROJECTION_OUTBOX_CHAIN))
        .map((row) => JSON.parse(row.bytes) as ScopedOutboxUnit)
        .filter((unit) => unit.storeId === storeId && unit.fenceId === fenceId && unit.causalSeq > afterCausalSeq)
        .sort((a, b) => a.causalSeq - b.causalSeq)),
  });
};

const turnKey = (sessionId: string, entryId: string): string => encodeCompoundKey(['session-db', 'session-turn', sessionId, entryId]);

/** The record that seals one turn, for a transaction that writes more than the turn. */
export const sealedTurnRecord = (entry: SessionDbEntry): RecordWrite => {
  const data = canonicalizeMemoryJcs(entry);
  return { key: turnKey(entry.sessionId, entry.entryId), bytes: { format: 'utf8', data }, contentHash: `sha256:${sha256(data)}` };
};

/** Sealed session turns (B11): the first seal of (sessionId, entryId) wins, an
 * identical one confirms, a divergent one is refused and never overwrites. */
export const createKernelSessionDb = (kernel: SessionDbKernelPort): SessionDbPort => Object.freeze({
  writeEntry: (entry: SessionDbEntry) => translated(async () => {
    const turn = sealedTurnRecord(entry);
    await transactOrAnswer<void>(kernel, async (tx, answer) => {
      const sealed = await tx.readRecord(turn.key);
      if (sealed !== null) {
        if (sealed.contentHash !== turn.contentHash) throw new StorageIdempotencyConflictError('the session turn is already sealed differently');
        return answer(undefined);
      }
      await tx.apply(sessionDbUnit({ records: [turn] }));
    });
  }),
  readEntry: (sessionId: string, entryId: string) => translated(async () => {
    const row = await kernel.readRecord(turnKey(sessionId, entryId));
    return row === null ? null : JSON.parse(row.bytes.data) as SessionDbEntry;
  }),
});

/** The session is already bound to another caller or worktree. Never retriable. */
export class SessionCallerMismatchError extends Error {
  readonly code = 'session_caller_mismatch' as const;
  readonly retriable = false;
  constructor() {
    super('the session is already bound to another caller');
    this.name = 'SessionCallerMismatchError';
  }
}

export interface SessionCallerDirectory {
  /** Note the caller of a session; the first one stays bound to it. */
  note(session: SessionCallerRefV1, principalRef: string): Promise<void>;
  /** Refuse a session bound to another caller or worktree; an unknown one passes. It writes nothing. */
  check(session: SessionCallerRefV1, principalRef: string): Promise<void>;
  /** The row-26 session-entries reader: who noted this session in this worktree. */
  getSessionEntry(session: SessionCallerRefV1): Promise<{ readonly subjectRef: string } | undefined>;
}

const PRINCIPAL_KIND = 'principal';

/** Caller resolution over the row-27b session entries, in one scope. */
export const createSessionCallerDirectory = (options: {
  readonly kernel: SessionDbKernelPort; readonly scopeRef: string; readonly now?: () => Date;
}): SessionCallerDirectory => {
  const entries = createSessionDbEntries(options.kernel, options.now === undefined ? {} : { now: options.now });
  return Object.freeze({
    note: (session: SessionCallerRefV1, principalRef: string) => translated(async () => {
      try {
        await entries.noteSessionEntry({ sessionId: session.sessionPseudoId, scopeRef: options.scopeRef,
          subjectRef: { kind: PRINCIPAL_KIND, id: principalRef }, worktreeRef: session.derivedWorktreeId });
      } catch (error) {
        if (error instanceof SessionDbEntryError && error.code === 'entry_conflict') throw new SessionCallerMismatchError();
        throw error;
      }
    }),
    check: (session: SessionCallerRefV1, principalRef: string) => translated(async () => {
      const entry = await entries.getSessionEntry(options.scopeRef, session.sessionPseudoId);
      if (entry === null) return;
      const { subjectRef, worktreeRef } = entry;
      if (subjectRef.kind !== PRINCIPAL_KIND || subjectRef.id !== principalRef || worktreeRef !== session.derivedWorktreeId) throw new SessionCallerMismatchError();
    }),
    getSessionEntry: (session: SessionCallerRefV1) => translated(async () => {
      const entry = await entries.getSessionEntry(options.scopeRef, session.sessionPseudoId);
      return entry !== null && entry.subjectRef.kind === PRINCIPAL_KIND && entry.worktreeRef === session.derivedWorktreeId
        ? { subjectRef: entry.subjectRef.id } : undefined;
    }),
  });
};
