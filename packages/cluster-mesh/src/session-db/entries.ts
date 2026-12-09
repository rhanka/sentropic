// Row 27b (B1-min): reduced session-db session entries, written through the
// row-18 durable SQLite kernel (fenced writers, immutable boundaries, scope
// outbox) and never around it. One immutable entry per (scopeRef, sessionId)
// records the caller (subjectRef) that noted the session; the listing of a
// subject rides the kernel index. The full chat-mesh B1 contract extends this
// module additively: fields stay non-null and are never renamed, and stored
// entries round-trip unknown future fields unchanged.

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

const isSafeId = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH && !value.includes('\0');

const requireId = (value: unknown, field: string): string => {
  if (!isSafeId(value)) throw new SessionDbEntryError('invalid_request', `${field} must be a non-empty id`);
  return value;
};

const requireSubjectRef = (value: unknown): SubjectRef => {
  if (typeof value !== 'object' || value === null
    || !isSafeId((value as Record<string, unknown>)['kind'])
    || !isSafeId((value as Record<string, unknown>)['id'])) {
    throw new SessionDbEntryError('invalid_request', 'subjectRef requires a kind and an id');
  }
  // Copy the caller's object: future optional fields round-trip, and the
  // stored entry never aliases caller-owned state.
  return { ...(value as SubjectRef) };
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
  // caller stays the one a binding check (row 26 t4) reads back.
  const classifyExisting = (existing: SessionDbEntry, input: NoteSessionEntryInput): NotedSessionEntry => {
    const sameNote = existing.subjectRef.kind === input.subjectRef.kind
      && existing.subjectRef.id === input.subjectRef.id
      && existing.worktreeRef === input.worktreeRef;
    if (!sameNote) {
      throw new SessionDbEntryError('entry_conflict', 'the session is already noted in this scopeRef');
    }
    return { entry: existing, replayed: true };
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
    const existing = await readStoredEntry(entryKey);
    if (existing !== null) return classifyExisting(existing, note);
    try {
      // One kernel transaction carries the entry record and the index
      // replace, under the caller's writer fence: a fenced-out or stale
      // writer is refused before anything is staged, and the transaction
      // holds the backend admission so the index read-modify-write cannot
      // interleave with another note.
      const { value } = await port.transact({ fence: commit.fence }, async (tx) => {
        const index = await tx.findIdempotency({ key: indexKey });
        const resultIds = [...(index?.resultIds ?? []), note.sessionId];
        const entry: SessionDbEntry = {
          entryId: newId(),
          sessionId: note.sessionId,
          scopeRef: note.scopeRef,
          subjectRef: note.subjectRef,
          worktreeRef: note.worktreeRef,
          createdAt: now().toISOString(),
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
        return entry;
      });
      return { entry: value, replayed: false };
    } catch (error) {
      // A concurrent identical note lost the immutable-record race; the
      // committed winner classifies the loser's note as replay or conflict.
      if (error instanceof StorageIdempotencyConflictError) {
        const raced = await readStoredEntry(entryKey);
        if (raced !== null) return classifyExisting(raced, note);
      }
      throw error;
    }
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
