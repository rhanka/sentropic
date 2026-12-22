// MEM-C1: the session front of the memory service — the published Engram
// factories over a durable session-db store. Engram owns validation, digests,
// receipts and journal policy; this module owns persistence and the verified
// caller the front is opened for.
import { createHash } from 'node:crypto';
import type {
  EngramSessionIngestFrontOptionsV1, EngramSessionIngestFrontPort, EngramSessionJournalPortV1, RawSessionEventEnvelope, Result,
  SessionFrontCommitV1, SessionFrontScopeV1, SessionFrontStoreV1, SessionFrontTransactionV1,
} from '@sentropic/engram/session-front-contracts';
import { loadEngramSessionFront } from '../loaders/mcp/memory.js';
import type { ClusterMeshModules } from '../modules/contracts.js';
import type { AggregateUpdate, RecordWrite } from '../storage/atomic.js';
import { encodeCompoundKey, type StorageScope } from '../storage/contracts.js';
import { StorageIdempotencyConflictError } from '../storage/errors.js';
import { sessionDbUnit, transactOrAnswer, type SessionDbKernelPort, type SessionDbTransaction } from '../session-db/kernel.js';
import { SESSION_FRONT_OUTBOX_CHAIN } from '../session-db/open.js';
import type { VerifiedH2AMandateV1 } from '../runtime/h2a-mandate-verifier.js';
import type { SessionCallerRefV1 } from '../memory/session-binding.js';

type SessionFrontContracts = typeof import('@sentropic/engram/session-front-contracts');
type Replay = NonNullable<Awaited<ReturnType<SessionFrontTransactionV1['readReplay']>>>;
type SessionFrontEvent = Extract<SessionFrontCommitV1, { kind: 'event' }>['event'];
type StoredEvent = NonNullable<Awaited<ReturnType<SessionFrontTransactionV1['readEvent']>>>;

/** One unit per committed event or extraction, in cursor order. It names the
 * commit and carries no session text. */
export interface SessionFrontOutboxUnit {
  readonly schemaVersion: 'sentropic.session-front-outbox/v1';
  readonly cursor: string;
  readonly kind: SessionFrontCommitV1['kind'];
  readonly idempotencyKey: string;
  readonly inputDigest: string;
  readonly transactionReceiptDigest: string;
}

/** What the host verified about the caller of an event. Engram keeps only a digest of the mandate, so the role is stored beside the event. */
export interface SessionFrontEventOrigin {
  readonly roleRef: string;
}

/** One stored event, as far as a reader of the journal needs it. */
export interface StoredSessionFrontEvent {
  readonly event: Pick<SessionFrontEvent, 'sessionRef' | 'worktreeId' | 'occurredAt' | 'payload'>;
  readonly turnText?: { readonly text: string; readonly truncatedInProjection: boolean };
  readonly origin?: SessionFrontEventOrigin;
}

/** The committed events of one scope, read only. */
export interface SessionFrontJournal {
  /** Every committed event, oldest first, without its content. */
  eventUnits(): Promise<readonly Pick<SessionFrontOutboxUnit, 'cursor' | 'idempotencyKey'>[]>;
  eventIdOf(idempotencyKey: string): Promise<string | undefined>;
  readEvent(eventRecordId: string): Promise<StoredSessionFrontEvent | undefined>;
}

const sha256 = (data: string): string => createHash('sha256').update(data, 'utf8').digest('hex');
const key = (...parts: readonly string[]): string => encodeCompoundKey(['session-front', ...parts]);
const CURSOR_KEY = key('cursor-v1');
const replayKey = (kind: string, idempotencyKey: string): string => key('replay-v1', kind, idempotencyKey);
const eventKey = (eventRecordId: string): string => key('event-v1', eventRecordId);
const dispositionKey = (eventRecordId: string): string => key('disposition-v1', eventRecordId);
const ordinalKey = (sessionId: string, branchEpoch: number): string => key('ordinal-v1', sessionId, String(branchEpoch));

const record = (recordKey: string, value: unknown): RecordWrite => {
  const data = JSON.stringify(value);
  return { key: recordKey, bytes: { format: 'utf8', data }, contentHash: `sha256:${sha256(data)}` };
};
const readJson = async <T>(tx: SessionDbTransaction, recordKey: string): Promise<T | undefined> => {
  const row = await tx.readRecord(recordKey);
  return row === null ? undefined : JSON.parse(row.bytes.data) as T;
};

/** The published session-front store on the session-db kernel of one scope.
 * The replay receipt, the event or extraction, its dispositions, the ordinal
 * high-water mark, the cursor, the outbox unit and the cited `turn` are one
 * transaction: a stop leaves all of them or none.
 *
 * This is stricter than engram's rule F-02, which writes the turn, then its
 * event, and repairs after a crash. F-02 assumes one SQLite file per module; here
 * both records live in the one session-db, so there is nothing to repair. */
export const createKernelSessionFrontStore = (options: {
  readonly kernel: SessionDbKernelPort; readonly scope: StorageScope; readonly origin?: SessionFrontEventOrigin;
  /** The record that seals the turn the event cites; absent when it is sealed already or cannot be. */
  readonly turn?: RecordWrite;
}): SessionFrontStoreV1 => {
  const { kernel, scope: bound } = options;
  /** The one event `turn` belongs to: the first this store is asked about, recorded already or not. */
  let turnOwner: string | undefined;

  const persist = async (tx: SessionDbTransaction, commit: SessionFrontCommitV1, cursor: string, cursorVersion: number): Promise<void> => {
    const records: RecordWrite[] = [
      record(replayKey(commit.kind, commit.idempotencyKey), { kind: commit.kind, inputDigest: commit.inputDigest, receipt: commit.receipt }),
    ];
    const updates: AggregateUpdate[] = [
      { key: CURSOR_KEY, version: cursorVersion + 1, value: { format: 'utf8', data: cursor } },
    ];
    const advance = async (aggregateKey: string, next: (current: string | undefined) => string | undefined): Promise<void> => {
      const row = await tx.readAggregate(aggregateKey);
      const data = next(row?.value.data);
      if (data !== undefined) updates.push({ key: aggregateKey, version: (row?.version ?? 0) + 1, value: { format: 'utf8', data } });
    };
    if (commit.kind === 'event') {
      const { event, turnText, contextRecord, receipt } = commit;
      records.push(record(eventKey(receipt.eventRecordId), { scope: commit.scope, event,
        ...(turnText === undefined ? {} : { turnText }), ...(contextRecord === undefined ? {} : { contextRecord }),
        ...(options.origin === undefined ? {} : { origin: options.origin }) }));
      if (options.turn !== undefined) {
        const sealed = await tx.readRecord(options.turn.key);
        // Another writer sealed this turn since it was read. The front answers
        // "retry", and the retry compares the event with the sealed turn.
        if (sealed !== null && sealed.contentHash !== options.turn.contentHash) throw new StorageIdempotencyConflictError('the session turn is already sealed differently');
        if (sealed === null) records.push(options.turn);
      }
      await advance(dispositionKey(receipt.eventRecordId), () => receipt.extractionDisposition);
      if (commit.ordinal !== undefined) {
        const { sessionId, branchEpoch, throughOrdinal } = commit.ordinal;
        await advance(ordinalKey(sessionId, branchEpoch), (current) =>
          current !== undefined && Number(current) >= throughOrdinal ? undefined : String(throughOrdinal));
      }
    } else {
      records.push(record(key('extraction-v1', commit.idempotencyKey), { extraction: commit.extraction, candidates: commit.candidates }));
      for (const [eventRecordId, disposition] of Object.entries(commit.receipt.sourceDispositions)) {
        await advance(dispositionKey(eventRecordId), (current) => (current === disposition ? undefined : disposition));
      }
    }
    const unit: SessionFrontOutboxUnit = { schemaVersion: 'sentropic.session-front-outbox/v1', cursor, kind: commit.kind,
      idempotencyKey: commit.idempotencyKey, inputDigest: commit.inputDigest,
      transactionReceiptDigest: commit.receipt.transactionReceiptDigest };
    const bytes = JSON.stringify(unit);
    const head = await tx.readHead(SESSION_FRONT_OUTBOX_CHAIN);
    await tx.apply(sessionDbUnit({ records, updates, appends: [{
      chainId: SESSION_FRONT_OUTBOX_CHAIN, record: { id: `session-front-${cursor}`, bytes, hash: sha256(bytes) },
      expectation: head === null ? { kind: 'absent', allocation: '0' } : { kind: 'head', hash: head },
    }] }));
  };

  const readEvent = async (tx: SessionDbTransaction, eventRecordId: string): Promise<StoredEvent | undefined> => {
    const stored = await readJson<Pick<Extract<SessionFrontCommitV1, { kind: 'event' }>, 'scope' | 'event' | 'contextRecord'>>(tx, eventKey(eventRecordId));
    const disposition = await tx.readAggregate(dispositionKey(eventRecordId));
    if (stored === undefined || disposition === null) return undefined;
    return { scope: stored.scope, disposition: disposition.value.data as StoredEvent['disposition'], sessionRef: stored.event.sessionRef,
      ...(stored.event.citation === undefined ? {} : { ordinal: stored.event.citation.ordinal }),
      ...(stored.contextRecord === undefined ? {} : { contextRecord: stored.contextRecord }) };
  };

  return Object.freeze({
    transact: async <T>(
      scope: SessionFrontScopeV1, apply: (transaction: SessionFrontTransactionV1) => Promise<Result<T>>,
    ): Promise<Result<T>> => {
      if (scope.tenantId !== bound.tenantId || scope.workspaceId !== bound.workspaceId) {
        return { ok: false, error: { code: 'UNAUTHORIZED', operation: 'capture', retryable: false,
          message: 'The session store is bound to another scope.' } };
      }
      return transactOrAnswer<Result<T>>(kernel, async (tx, answer) => {
        const row = await tx.readAggregate(CURSOR_KEY);
        const cursor = String(BigInt(row?.value.data ?? '0') + 1n);
        let staged: SessionFrontCommitV1 | undefined;
        let asked: string | undefined;
        const result = await apply({
          cursor,
          readReplay: (kind, idempotencyKey) => {
            if (kind === 'event') asked = idempotencyKey;
            return readJson<Replay>(tx, replayKey(kind, idempotencyKey));
          },
          readEvent: (eventRecordId) => readEvent(tx, eventRecordId),
          write: async (commit) => {
            if (staged !== undefined) throw new Error('a session-front transaction stages one commit');
            staged = commit;
            if (commit.kind === 'event') asked = commit.idempotencyKey;
          },
        });
        if (options.turn !== undefined && asked !== undefined) {
          turnOwner ??= asked;
          if (turnOwner !== asked) {
            return answer({ ok: false, error: { code: 'INVALID_SCHEMA', operation: 'capture', retryable: false,
              message: 'A session front opened with a turn records one event.' } });
          }
        }
        if (!result.ok || staged === undefined) return answer(result);
        await persist(tx, staged, cursor, row?.version ?? 0);
        return result;
      });
    },
  });
};

export const createKernelSessionFrontJournal = (kernel: SessionDbKernelPort): SessionFrontJournal => {
  const read = async <T>(recordKey: string): Promise<T | undefined> => {
    const row = await kernel.readRecord(recordKey);
    return row === null ? undefined : JSON.parse(row.bytes.data) as T;
  };
  return Object.freeze({
    eventUnits: async () => (await kernel.readChain(SESSION_FRONT_OUTBOX_CHAIN))
      .map((row) => JSON.parse(row.bytes) as SessionFrontOutboxUnit).filter((unit) => unit.kind === 'event'),
    eventIdOf: async (idempotencyKey: string) =>
      (await read<Extract<Replay, { kind: 'event' }>>(replayKey('event', idempotencyKey)))?.receipt.eventRecordId,
    readEvent: (eventRecordId: string) => read<StoredSessionFrontEvent>(eventKey(eventRecordId)),
  });
};

/** The caller a front is opened for: verified by the host, never read from the envelope. */
export interface VerifiedSessionCaller {
  readonly tenantId: string;
  readonly workspaceId: string;
  readonly session: SessionCallerRefV1;
  readonly mandate: VerifiedH2AMandateV1;
}

export interface SessionFrontProvider {
  readonly validate: SessionFrontContracts['validateRawSessionEventEnvelope'];
  /** The ordinary front: no journal policy, so `recordSessionEvent` keeps its published semantics.
   * `turn` seals the turn the event cites, in the transaction of the event: a
   * front opened with a turn records that one event and refuses another. */
  ordinaryFor(caller: VerifiedSessionCaller, turn?: RecordWrite): EngramSessionIngestFrontPort;
  /** The published journal port over a front that records only in an enrolled workspace. */
  journalFor(caller: VerifiedSessionCaller, turn?: RecordWrite): EngramSessionJournalPortV1;
  /** The committed events of the scope, for a recall. */
  readonly journal: SessionFrontJournal;
  /** Engram's own decision: text or reference. */
  readonly disclose: SessionFrontContracts['decideSessionDisclosure'];
  /** Highest ordinal ingested for a session branch; undefined when nothing was. */
  ingestedOrdinal(sessionId: string, branchEpoch?: number): Promise<number | undefined>;
}

export const createSessionFrontProvider = async (options: {
  readonly modules: ClusterMeshModules;
  readonly kernel: SessionDbKernelPort;
  readonly scope: StorageScope;
  readonly clock: () => string;
  readonly isEnrolled: () => Promise<boolean>;
  readonly readySlices: EngramSessionIngestFrontOptionsV1['getReadySlices'];
  /** Absent: every extracted candidate is withheld. */
  readonly screenCandidate?: EngramSessionIngestFrontOptionsV1['screenCandidate'];
}): Promise<SessionFrontProvider> => {
  const contracts = await loadEngramSessionFront(options.modules);
  const frontFor = (caller: VerifiedSessionCaller, journaled: boolean, turn?: RecordWrite): EngramSessionIngestFrontPort =>
    contracts.createEngramSessionIngestFront({
      store: createKernelSessionFrontStore({ kernel: options.kernel, scope: options.scope, origin: { roleRef: caller.mandate.role }, turn }),
      clock: { now: () => Date.parse(options.clock()) },
      getReadySlices: options.readySlices,
      screenCandidate: options.screenCandidate ?? (async () => ({ ok: true, value: 'withheld' })),
      authorize: ({ input }) => ({ ok: true, value: { hasMemoryIdentity:
        input.tenantId === caller.tenantId && input.workspaceId === caller.workspaceId
        && input.sessionPseudoId === caller.session.sessionPseudoId
        && input.derivedWorktreeId === caller.session.derivedWorktreeId } }),
      ...(journaled ? { journalPolicy: async () => ({ journalEnabled: await options.isEnrolled() }) } : {}),
    });
  return Object.freeze({
    validate: contracts.validateRawSessionEventEnvelope,
    journal: createKernelSessionFrontJournal(options.kernel),
    disclose: contracts.decideSessionDisclosure,
    ordinaryFor: (caller: VerifiedSessionCaller, turn?: RecordWrite) => frontFor(caller, false, turn),
    journalFor: (caller: VerifiedSessionCaller, turn?: RecordWrite) =>
      contracts.createEngramSessionJournalPort({ ingest: frontFor(caller, true, turn) }),
    ingestedOrdinal: async (sessionId: string, branchEpoch = 0) => {
      const row = await options.kernel.readAggregate(ordinalKey(sessionId, branchEpoch));
      return row === null ? undefined : Number(row.value.data);
    },
  });
};

/** The session turn an event cites, when its payload kind carries one. */
export const citedSessionTurn = (envelope: RawSessionEventEnvelope) =>
  'sessionCitation' in envelope.payload ? envelope.payload.sessionCitation : undefined;
