// engram-memory SQLite named queries: the registered queries of the
// canonical descriptor, with one input validator per name. The five v1
// queries still refuse until the G1d qualified backend lands; the dreaming
// queries dispatch into a bound DreamingLocalStore and refuse only when no
// store is bound, never with an invalid-command error.

import { StorageUnavailableError } from '../storage/errors.js';
import {
  isMemoryQueryName,
  validateMemoryPageInput,
  validateMemoryRecordByIdInput,
  validateMemorySnapshotInput,
} from './postgres-queries.js';
import { MEMORY_DREAMING_QUERY_NAMES, MEMORY_QUERY_NAMES } from './manifest.js';
import { isDreamingQueryName, memoryDreamingQuery, type DreamingQueryReader } from './dreaming-queries.js';

export type MemorySqliteQuery = (input: unknown, limit: number) => Promise<readonly Record<string, unknown>[]>;

/** One registered name, routed to its backend: dreaming names dispatch. */
export const memorySqliteQuery = (name: string, dreaming: DreamingQueryReader | null = null): MemorySqliteQuery => {
  if (isDreamingQueryName(name)) return memoryDreamingQuery(name, dreaming);
  if (!isMemoryQueryName(name)) throw new Error(`unknown memory query: ${String(name)}`);
  return async (supplied: unknown, limit: number): Promise<readonly Record<string, unknown>[]> => {
    switch (name) {
      case 'memory-journal-page':
      case 'memory-outbox-page':
        validateMemoryPageInput(supplied, limit);
        break;
      case 'memory-record-by-id':
        validateMemoryRecordByIdInput(supplied);
        break;
      case 'memory-accepted-snapshot':
        validateMemorySnapshotInput(supplied, limit);
        break;
      case 'scope-chain-index':
        break;
    }
    throw new StorageUnavailableError(`memory query ${name} requires the G1d qualified SQLite backend`);
  };
};

/**
 * The full query table: the five frozen v1 descriptor queries plus the
 * five dreaming queries. Passing the bound dreaming store makes the
 * dreaming names executable; without one they refuse as unavailable, so
 * the factory alone never pretends to serve data.
 */
export const createMemorySqliteQueries = (
  dreaming: DreamingQueryReader | null = null,
): Readonly<Record<string, MemorySqliteQuery>> => Object.freeze(
  Object.fromEntries(
    [...MEMORY_QUERY_NAMES, ...MEMORY_DREAMING_QUERY_NAMES]
      .map((name) => [name, memorySqliteQuery(name, dreaming)] as const),
  ),
);

/** The v1 descriptor-bound table carried by the SQLite registration: exactly its five queries. */
export const MEMORY_SQLITE_QUERIES: Readonly<Record<string, MemorySqliteQuery>> = Object.freeze(
  Object.fromEntries([...MEMORY_QUERY_NAMES].map((name) => [name, memorySqliteQuery(name)] as const)),
);

export const MEMORY_SQLITE_QUERY_NAMES: readonly string[] = MEMORY_QUERY_NAMES;

export { isDreamingQueryName };
export type { DreamingQueryReader };
