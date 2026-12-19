// Row 27b (B1-min): reduced session-db session entries, written through the
// row-18 durable SQLite kernel (fenced writers, immutable boundaries, scope
// outbox) and never around it. One immutable entry per (scopeRef, sessionId)
// records the caller (subjectRef) that noted the session; the listing of a
// subject rides the kernel index. The full chat-mesh B1 contract extends this
// module additively: fields stay non-null and are never renamed, and stored
// entries round-trip unknown future fields unchanged.
//
// An existing entry is classified inside the same fenced kernel transaction
// as the write: a replay or an entry_conflict never bypasses the writer
// admission, and a concurrent winner is read before the entry or the index
// is touched. A commit refused by an optimistic race is recovered only
// through another fenced transaction, so a fenced-out writer is answered by
// the fencing refusal and never by an unfenced read.

import { createHash, randomUUID } from 'node:crypto';
import type { AtomicUnit, CommitOptions, CommitReceipt, IdempotencyEntry } from '../storage/atomic.js';
import { encodeCompoundKey, isIsoDateString, type EncodedValue, type WriterFence } from '../storage/contracts.js';
import { StorageIdempotencyConflictError, StorageInvalidCommandError } from '../storage/errors.js';

/** Neutral subject reference (spec 3.3): the caller that noted the session. */
export interface SubjectRef {
  readonly kind: string;
  readonly id: string;
}

/** One noted session entry. Additive-only: later contracts add optional
 * fields and never rename or remove one; no field is null. */
export interface SessionDbEntry {
  readonly entryId: string;
  readonly sessionId: string;
  readonly scopeRef: string;
  readonly subjectRef: SubjectRef;
  readonly worktreeRef: string;
  readonly createdAt: string;
}

export interface NoteSessionEntryInput {
  readonly sessionId: string;
  readonly scopeRef: string;
  readonly subjectRef: SubjectRef;
  readonly worktreeRef: string;
}

/** What a session-front commit (row 28) needs from the first step: the
 * committed entry the engram-memory write refers to, and whether the note
 * replayed an identical earlier note instead of committing a new one. */
export interface NotedSessionEntry {
  readonly entry: SessionDbEntry;
  readonly replayed: boolean;
}

export type SessionDbEntryErrorCode = 'invalid_request' | 'entry_conflict';

export class SessionDbEntryError extends Error {
  constructor(readonly code: SessionDbEntryErrorCode, message: string) {
    super(message);
    this.name = 'SessionDbEntryError';
  }
}

/** Structural kernel transaction subset used by the note write. */
export interface SessionDbEntryTransaction {
  findIdempotency(selector: { readonly key: string }): Promise<IdempotencyEntry | null>;
  readRecord(key: string): Promise<{ readonly bytes: EncodedValue; readonly contentHash: string } | null>;
  apply(unit: AtomicUnit): Promise<void>;
}

/** Narrow bound-kernel port: one grant-bound scope handle of the
 * 'session-db' module. Reads and the note transaction reuse the kernel. */
export interface SessionDbEntryKernelPort {
  transact<T>(options: CommitOptions, operation: (tx: SessionDbEntryTransaction) => Promise<T>): Promise<{ readonly value: T; readonly receipt: CommitReceipt }>;
  readRecord(key: string): Promise<{ readonly bytes: EncodedValue; readonly contentHash: string } | null>;
  indexGet(key: string): Promise<IdempotencyEntry | null>;
}

/** Clock and id ports of the sessions domain (workspace-binding shape). */
export interface SessionDbEntryOptions {
  readonly now?: () => Date;
  readonly newId?: () => string;
}

const MAX_ID_LENGTH = 256;

// Bounded optimistic-conflict recovery: one fenced note attempt plus at
// most two fenced retries after a commit refused by a concurrent winner.
const MAX_CONFLICT_ATTEMPTS = 3;

const isSafeId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH && !value.includes('\0');

const requireId = (value: unknown, field: string): string => {
  if (!isSafeId(value)) throw new SessionDbEntryError('invalid_request', `${field} must be a non-empty id`);
  return value;
};

// Generated fields are held to the same constraints the stored-entry parser
// enforces, so an unreadable entry can never be committed (M3).
const requireIsoTimestamp = (value: Date, field: string): string => {
  const generated = Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (generated === null || !isIsoDateString(generated)) {
    throw new SessionDbEntryError('invalid_request', `${field} must be an ISO timestamp`);
  }
  return generated;
};

// A rider value that JSON cannot represent faithfully is refused (NEW-2):
// never coerced to null (NaN, Infinity), never stripped (functions,
// symbols), never collapsed (Map, Set, RegExp, Date) — a typed refusal.
const refuseRider = (): never => {
  throw new SessionDbEntryError('invalid_request', 'subjectRef fields must be storable JSON');
};

// Enumerable symbol fields have no JSON form: they are refused rather than
// silently stripped (NEW-2 hardening), at the carrier and at every rider.
const hasEnumerableSymbolField = (value: object): boolean =>
  Object.getOwnPropertySymbols(value).some((symbol) => Object.prototype.propertyIsEnumerable.call(value, symbol));

// Rider fields are defined as own data properties, never assigned: an own
// "__proto__" field must ride along as data instead of silently changing
// the clone prototype and vanishing (NEW-2 hardening).
const setOwnField = (target: Record<string, unknown>, field: string, rider: unknown): void => {
  Object.defineProperty(target, field, { value: rider, enumerable: true, writable: true, configurable: true });
};

// Storable-JSON rider data: strings, finite numbers, booleans, null,
// arrays and plain objects. The clone is the detachment itself — every
// nested value is read once and rebuilt into fresh data, so no later
// mutation of the caller state can reach the stored entry — and a cyclic
// reference is refused instead of overflowing the stack.
const cloneRiderValue = (value: unknown, ancestors: ReadonlySet<object>): unknown => {
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : refuseRider();
  }
  if (typeof value !== 'object') return refuseRider();
  if (ancestors.has(value)) return refuseRider();
  const nested = new Set(ancestors);
  nested.add(value);
  if (Array.isArray(value)) {
    // An array rider carrying extra string or symbol fields would lose
    // them silently, exactly like an array carrier (NEW-2 hardening).
    if (hasEnumerableSymbolField(value)) return refuseRider();
    for (const field of Object.keys(value)) {
      const index = Number(field);
      if (!Number.isInteger(index) || index < 0 || index >= value.length || String(index) !== field) return refuseRider();
    }
    const cloned: unknown[] = [];
    for (const element of value) {
      if (element === undefined) return refuseRider();
      cloned.push(cloneRiderValue(element, nested));
    }
    return cloned;
  }
  if (hasEnumerableSymbolField(value)) return refuseRider();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return refuseRider();
  const cloned: Record<string, unknown> = {};
  for (const field of Object.keys(value)) {
    const rider = (value as Record<string, unknown>)[field];
    if (rider === undefined) continue;
    setOwnField(cloned, field, cloneRiderValue(rider, nested));
  }
  return cloned;
};

const requireSubjectRef = (value: unknown): SubjectRef => {
  if (typeof value !== 'object' || value === null) {
    throw new SessionDbEntryError('invalid_request', 'subjectRef requires a kind and an id');
  }
  const source = value as Record<string, unknown>;
  // kind and id are read exactly once each and validated before any rider is
  // captured (M4, NEW-1): the normalized subjectRef and the stored entry
  // carry these pinned values, never a later accessor read, so no rider
  // getter or hook can make the stored entry disagree with the value that
  // was validated. A carrier whose accessors throw (or a revoked proxy) is
  // refused typed, never with the raw accessor error (NEW-1 hardening).
  let capturedKindRaw: unknown;
  let capturedIdRaw: unknown;
  try {
    if (Array.isArray(value)) {
      // An array is not a subjectRef carrier (NEW-2): its indexed elements
      // would otherwise ride along as numbered object keys.
      throw new SessionDbEntryError('invalid_request', 'subjectRef cannot be carried by an array');
    }
    if (hasEnumerableSymbolField(value)) refuseRider();
    capturedKindRaw = source['kind'];
    capturedIdRaw = source['id'];
  } catch (error) {
    if (error instanceof SessionDbEntryError) throw error;
    throw new SessionDbEntryError('invalid_request', 'subjectRef requires a kind and an id');
  }
  const capturedKind = capturedKindRaw;
  const capturedId = capturedIdRaw;
  if (!isSafeId(capturedKind) || !isSafeId(capturedId)) {
    throw new SessionDbEntryError('invalid_request', 'subjectRef requires a kind and an id');
  }
  // Future own enumerable fields ride along as plain values read once
  // (NEW-1, NEW-2): no caller property descriptor is re-homed onto the
  // normalized carrier, a function-valued rider — a caller toJSON hook —
  // is refused instead of invoked, and every rider value is validated and
  // cloned as storable JSON data in one pass, so no later mutation of the
  // caller state can reach the stored entry.
  const riders: Record<string, unknown> = {};
  try {
    for (const field of Object.keys(source)) {
      if (field === 'kind' || field === 'id') continue;
      const rider = source[field];
      if (rider === undefined) continue;
      setOwnField(riders, field, cloneRiderValue(rider, new Set()));
    }
  } catch (error) {
    // Every clone refusal is already typed; the backstop keeps an absurdly
    // nested rider a typed refusal too, never a raw stack overflow.
    if (error instanceof SessionDbEntryError) throw error;
    throw new SessionDbEntryError('invalid_request', 'subjectRef fields must be storable JSON');
  }
  // The final carrier is a fresh frozen plain object assembled from the
  // captured values (NEW-1): the validated kind and id are pinned last, so
  // no rider can shadow them, and the frozen result cannot be reshaped by
  // any later caller state.
  return Object.freeze({ ...riders, kind: capturedKind, id: capturedId });
};

/** Kernel record key of one session entry. */
export const sessionEntryRecordKey = (scopeRef: string, sessionId: string): string =>
  encodeCompoundKey(['session-db', 'session-entry', scopeRef, sessionId]);

/** Kernel index key listing the session ids one subjectRef noted in a scopeRef. */
export const sessionSubjectIndexKey = (scopeRef: string, subjectRef: SubjectRef): string =>
  encodeCompoundKey(['session-db', 'session-entries-by-subject', scopeRef, subjectRef.kind, subjectRef.id]);

// The listing digest is a digest of the index definition, not of the
// current result: the kernel index refuses a changed digest at one key, so
// a stable definition digest is what lets a listing grow by replaces.
const subjectIndexDigest = (scopeRef: string, subjectRef: SubjectRef): string =>
  createHash('sha256')
    .update(JSON.stringify(['session-db', 'session-entries-by-subject', 'v1', scopeRef, subjectRef.kind, subjectRef.id]), 'utf8')
    .digest('hex');

const sha256Text = (data: string): string => createHash('sha256').update(data, 'utf8').digest('hex');

// Stored entries pass through unknown fields: the known ones are validated,
// the record is returned as stored, so later optional fields survive.
const parseStoredEntry = (data: string): SessionDbEntry => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new StorageInvalidCommandError('session entry record must be stored JSON');
  }
  if (typeof parsed !== 'object' || parsed === null) throw new StorageInvalidCommandError('session entry record must be an object');
  const candidate = parsed as Record<string, unknown>;
  if (!isSafeId(candidate['entryId']) || !isSafeId(candidate['sessionId']) || !isSafeId(candidate['scopeRef'])
    || !isSafeId(candidate['worktreeRef']) || !isIsoDateString(candidate['createdAt'])) {
    throw new StorageInvalidCommandError('session entry record is missing its known fields');
  }
  if (typeof candidate['subjectRef'] !== 'object' || candidate['subjectRef'] === null
    || !isSafeId((candidate['subjectRef'] as Record<string, unknown>)['kind'])
    || !isSafeId((candidate['subjectRef'] as Record<string, unknown>)['id'])) {
    throw new StorageInvalidCommandError('session entry record requires a subjectRef');
  }
  return parsed as SessionDbEntry;
};

export const createSessionDbEntries = (
  port: SessionDbEntryKernelPort,
  options: SessionDbEntryOptions = {},
): {
  readonly noteSessionEntry: (input: NoteSessionEntryInput, commit?: { readonly fence?: WriterFence }) => Promise<NotedSessionEntry>;
  readonly getSessionEntry: (scopeRef: string, sessionId: string) => Promise<SessionDbEntry | null>;
  readonly listSessionEntries: (scopeRef: string, subjectRef: SubjectRef) => Promise<readonly SessionDbEntry[]>;
} => {
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => randomUUID());

  const readStoredEntry = async (key: string): Promise<SessionDbEntry | null> => {
    const stored = await port.readRecord(key);
    return stored === null ? null : parseStoredEntry(stored.bytes.data);
  };

  // An existing entry is the answer for everyone: an identical note replays
  // it, any other subjectRef or worktreeRef conflicts loudly, so the first
  // caller stays the one a binding check (row 26 t4) reads back. The
  // classification is a value, not a throw: it is computed inside the fenced
  // transaction and only turned into the explicit entry_conflict refusal
  // after the kernel admitted the writer.
  type ExistingEntryOutcome =
    | { readonly kind: 'replay'; readonly entry: SessionDbEntry }
    | { readonly kind: 'conflict' };

  const classifyExisting = (existing: SessionDbEntry, input: NoteSessionEntryInput): ExistingEntryOutcome => {
    const sameNote = existing.subjectRef.kind === input.subjectRef.kind
      && existing.subjectRef.id === input.subjectRef.id
      && existing.worktreeRef === input.worktreeRef;
    return sameNote ? { kind: 'replay', entry: existing } : { kind: 'conflict' };
  };

  const refuseConflict = (): never => {
    throw new SessionDbEntryError('entry_conflict', 'the session is already noted in this scopeRef');
  };

  const noteSessionEntry = async (input: NoteSessionEntryInput, commit: { readonly fence?: WriterFence } = {}): Promise<NotedSessionEntry> => {
    const note: NoteSessionEntryInput = {
      sessionId: requireId(input?.sessionId, 'sessionId'),
      scopeRef: requireId(input?.scopeRef, 'scopeRef'),
      subjectRef: requireSubjectRef(input?.subjectRef),
      worktreeRef: requireId(input?.worktreeRef, 'worktreeRef'),
    };
    const entryKey = sessionEntryRecordKey(note.scopeRef, note.sessionId);
    const indexKey = sessionSubjectIndexKey(note.scopeRef, note.subjectRef);
    type NoteOutcome =
      | { readonly kind: 'created'; readonly entry: SessionDbEntry }
      | ExistingEntryOutcome;
    // One kernel transaction carries the classification and the write under
    // the caller's writer fence: a fenced-out or stale writer is refused
    // before anything is staged, the entry is read inside the transaction
    // so a concurrent winner is classified there (M1), and the
    // classification is answered only after the fenced commit admitted the
    // writer (B1).
    const attemptNote = (): Promise<NoteOutcome> =>
      port.transact({ fence: commit.fence }, async (tx): Promise<NoteOutcome> => {
        const stored = await tx.readRecord(entryKey);
        if (stored !== null) {
          // The committed record is re-asserted verbatim: identical bytes
          // stage as a kernel no-op, but the commit still carries the
          // writer fence, so a fenced-out caller can neither replay nor
          // conflict-classify the entry.
          await tx.apply({
            guards: [],
            records: [{ key: entryKey, bytes: stored.bytes, contentHash: stored.contentHash }],
            appends: [],
            updates: [],
            relationships: [],
            barriers: [],
            purgeIntents: [],
            indexWrites: [],
          });
          return classifyExisting(parseStoredEntry(stored.bytes.data), note);
        }
        const index = await tx.findIdempotency({ key: indexKey });
        const resultIds = [...(index?.resultIds ?? []), note.sessionId];
        const entry: SessionDbEntry = {
          entryId: requireId(newId(), 'entryId'),
          sessionId: note.sessionId,
          scopeRef: note.scopeRef,
          subjectRef: note.subjectRef,
          worktreeRef: note.worktreeRef,
          createdAt: requireIsoTimestamp(now(), 'createdAt'),
        };
        const data = JSON.stringify(entry);
        await tx.apply({
          guards: [],
          records: [{ key: entryKey, bytes: { format: 'utf8', data }, contentHash: sha256Text(data) }],
          appends: [],
          updates: [],
          relationships: [],
          barriers: [],
          purgeIntents: [],
          indexWrites: [{
            key: indexKey,
            digest: subjectIndexDigest(note.scopeRef, note.subjectRef),
            resultIds,
            resultHash: sha256Text(JSON.stringify(resultIds)),
          }],
        });
        return { kind: 'created', entry };
      }).then((committed) => committed.value);

    // A kernel that admits transactions optimistically can refuse the loser
    // at commit (B1): recovery is another fenced transaction, never an
    // external read. The retried transaction re-reads the entry and the
    // index inside the writer's fence, so the committed winner classifies
    // the loser's note as the promised replay or entry_conflict and an
    // index replacement keeps the winner's additions (M1). Fence refusals
    // and every other error propagate untouched, and the retries are
    // bounded so a continuously racing scope cannot loop forever.
    const noteWithBoundedRecovery = async (): Promise<NoteOutcome> => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await attemptNote();
        } catch (error) {
          if (!(error instanceof StorageIdempotencyConflictError) || attempt >= MAX_CONFLICT_ATTEMPTS) throw error;
        }
      }
    };
    const outcome = await noteWithBoundedRecovery();
    return outcome.kind === 'conflict' ? refuseConflict() : outcome.kind === 'replay'
      ? { entry: outcome.entry, replayed: true }
      : { entry: outcome.entry, replayed: false };
  };

  const getSessionEntry = (scopeRef: string, sessionId: string): Promise<SessionDbEntry | null> =>
    readStoredEntry(sessionEntryRecordKey(requireId(scopeRef, 'scopeRef'), requireId(sessionId, 'sessionId')));

  const listSessionEntries = async (scopeRef: string, subjectRef: SubjectRef): Promise<readonly SessionDbEntry[]> => {
    const scope = requireId(scopeRef, 'scopeRef');
    const subject = requireSubjectRef(subjectRef);
    const index = await port.indexGet(sessionSubjectIndexKey(scope, subject));
    if (index === null) return [];
    const listed: SessionDbEntry[] = [];
    for (const sessionId of index.resultIds) {
      const entry = await readStoredEntry(sessionEntryRecordKey(scope, sessionId));
      if (entry === null) throw new StorageInvalidCommandError('session subject index references an absent entry');
      listed.push(entry);
    }
    return listed;
  };

  return Object.freeze({ noteSessionEntry, getSessionEntry, listSessionEntries });
};
