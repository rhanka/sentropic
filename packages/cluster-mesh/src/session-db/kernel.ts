// MEM-C1: the one bound session-db handle the memory service writes through.
// Both durable kernels (row-18 SQLite and PostgreSQL) satisfy the structural
// port, so session entries, sealed turns, the session-front journal, the
// workspace opt-in and the access-port store share one substrate and one
// access discipline: operations are serialized per handle (the SQLite backend
// admits one at a time), a lost optimistic race is retried as a whole
// transaction, and a transient storage fault has one neutral type.
import type { AtomicUnit, CommitOptions, CommitReceipt } from '../storage/atomic.js';
import type { EncodedValue } from '../storage/contracts.js';
import { isStorageError, StorageUnavailableError } from '../storage/errors.js';
import type { SessionDbEntryKernelPort, SessionDbEntryTransaction } from './entries.js';

export interface SessionDbAggregate {
  readonly version: number;
  readonly value: EncodedValue;
}

export interface SessionDbChainRecord {
  readonly id: string;
  readonly hash: string;
  readonly bytes: string;
}

export interface SessionDbTransaction extends SessionDbEntryTransaction {
  readHead(chainId: string): Promise<string | null>;
  readAggregate(key: string): Promise<SessionDbAggregate | null>;
}

/** Structural subset of a grant-bound kernel scope of the 'session-db' module. */
export interface SessionDbKernelPort extends SessionDbEntryKernelPort {
  transact<T>(options: CommitOptions, operation: (tx: SessionDbTransaction) => Promise<T>): Promise<{ readonly value: T; readonly receipt: CommitReceipt }>;
  readAggregate(key: string): Promise<SessionDbAggregate | null>;
  readChain(chainId: string): Promise<readonly SessionDbChainRecord[]>;
}

/** A storage fault a later identical request can outlive: lost connection,
 * timeout, contention or an unknown commit outcome. Every write of this module
 * is keyed, so the retry confirms a commit whose answer was lost. */
export class SessionDbTransientError extends Error {
  readonly code = 'session_db_transient' as const;
  readonly retriable = true;
  constructor(cause: unknown) {
    super('the session-db storage is temporarily unavailable', { cause });
    this.name = 'SessionDbTransientError';
  }
}

const PERMANENT_CONDITIONS: ReadonlySet<unknown> = new Set(['corruption', 'configuration', 'schema-drift']);
const conditionOf = (error: unknown): unknown => (error as { readonly condition?: unknown }).condition;

const classified = (error: unknown): unknown =>
  isStorageError(error) && error.code === 'unavailable' && !PERMANENT_CONDITIONS.has(conditionOf(error))
    ? new SessionDbTransientError(error) : error;

const isLostRace = (error: unknown): boolean =>
  isStorageError(error) && (error.code === 'cas-conflict' || conditionOf(error) === 'contention');

const MAX_RACE_ATTEMPTS = 5;

/** One access discipline over a bound kernel scope (see the module header).
 * `shut` refuses later operations and waits for the accepted ones. */
export const createSessionDbKernelPort = (bound: SessionDbKernelPort): SessionDbKernelPort & { shut(): Promise<void> } => {
  let tail: Promise<unknown> = Promise.resolve();
  let closed = false;
  const serialized = <T>(operation: () => Promise<T>): Promise<T> => {
    if (closed) return Promise.reject(new StorageUnavailableError('the session-db is closed'));
    const run = tail.then(operation, operation).catch((error: unknown) => { throw classified(error); });
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
  return Object.freeze({
    transact: <T>(options: CommitOptions, operation: (tx: SessionDbTransaction) => Promise<T>) => serialized(async () => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await bound.transact(options, operation);
        } catch (error) {
          if (!isLostRace(error) || attempt >= MAX_RACE_ATTEMPTS) throw error;
        }
      }
    }),
    readRecord: (key: string) => serialized(async () => bound.readRecord(key)),
    readAggregate: (key: string) => serialized(async () => bound.readAggregate(key)),
    readChain: (chainId: string) => serialized(async () => bound.readChain(chainId)),
    indexGet: (key: string) => serialized(async () => bound.indexGet(key)),
    shut: async () => {
      closed = true;
      await tail;
    },
  });
};

export const sessionDbUnit = (effects: Partial<AtomicUnit>): AtomicUnit => ({
  guards: [], records: [], appends: [], updates: [], relationships: [], barriers: [], purgeIntents: [], indexWrites: [], ...effects,
});

/** Run one transaction that may turn out to need no write: `answer(value)`
 * leaves it without effects (the kernels refuse an empty commit) and returns
 * the value, so a replay is classified by the transaction that would write. */
export const transactOrAnswer = async <T>(
  kernel: SessionDbKernelPort,
  operation: (tx: SessionDbTransaction, answer: (value: T) => never) => Promise<T>,
): Promise<T> => {
  let answered: { readonly value: T } | undefined;
  const left = new Error('session-db transaction answered without effects');
  try {
    return (await kernel.transact({}, async (tx) => {
      answered = undefined;
      return operation(tx, (value) => {
        answered = { value };
        throw left;
      });
    })).value;
  } catch (error) {
    if (error === left && answered !== undefined) return (answered as { readonly value: T }).value;
    throw error;
  }
};
