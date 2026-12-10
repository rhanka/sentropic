// engram-memory SQLite named queries: the same five registered queries
// with the same input validation as Postgres. Execution against the
// durable SQLite backend lands in G1d with the qualified host provider
// seam; until then every validated query refuses instead of falling back
// to the generic in-memory kernel.

import { StorageInvalidCommandError, StorageUnavailableError } from '../storage/errors.js';
import {
  isMemoryQueryName,
  validateMemoryPageInput,
  validateMemoryRecordByIdInput,
  validateMemorySnapshotInput,
  type MemoryQueryName,
} from './postgres-queries.js';
import { MEMORY_DREAMING_QUERY_NAMES, MEMORY_DREAMING_TRIGGER_KINDS, MEMORY_LINEAGES, MEMORY_QUERY_NAMES } from './manifest.js';
import { isCanonicalU64 } from './codec.js';

export const memorySqliteQuery = (name: MemoryQueryName): ((input: unknown, limit: number) => Promise<never>) => {
  if (!isMemoryQueryName(name)) throw new Error(`unknown memory query: ${String(name)}`);
  return async (supplied: unknown, limit: number): Promise<never> => {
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

export const MEMORY_SQLITE_QUERIES = Object.freeze({
  'memory-journal-page': memorySqliteQuery('memory-journal-page'),
  'memory-record-by-id': memorySqliteQuery('memory-record-by-id'),
  'memory-accepted-snapshot': memorySqliteQuery('memory-accepted-snapshot'),
  'memory-outbox-page': memorySqliteQuery('memory-outbox-page'),
  'scope-chain-index': memorySqliteQuery('scope-chain-index'),
});

export const MEMORY_SQLITE_QUERY_NAMES: readonly string[] = MEMORY_QUERY_NAMES;

export type DreamingQueryName = (typeof MEMORY_DREAMING_QUERY_NAMES)[number];

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

const dreamingInputObject = (name: DreamingQueryName, supplied: unknown): Record<string, unknown> => {
  if (typeof supplied !== 'object' || supplied === null) {
    throw new StorageInvalidCommandError(`dreaming query ${name} requires an object input`);
  }
  return supplied as Record<string, unknown>;
};

const nonEmpty = (name: DreamingQueryName, value: unknown, field: string): string => {
  if (typeof value !== 'string' || value.length === 0) {
    throw new StorageInvalidCommandError(`dreaming query ${name} requires a non-empty ${field}`);
  }
  return value;
};

/** Validate one dreaming named-query input (lot 3-S1a registration). */
export const validateDreamingQueryInput = (name: DreamingQueryName, supplied: unknown): Record<string, unknown> => {
  const input = dreamingInputObject(name, supplied);
  switch (name) {
    case 'dreaming.readWatermark': {
      const triggerKind = nonEmpty(name, input['trigger_kind'], 'trigger_kind');
      if (!(MEMORY_DREAMING_TRIGGER_KINDS as readonly string[]).includes(triggerKind)) {
        throw new StorageInvalidCommandError(`dreaming query ${name} trigger_kind is not registered`);
      }
      return { triggerKind };
    }
    case 'dreaming.readShadowGateState': {
      const lineage = nonEmpty(name, input['lineage'], 'lineage');
      if (!(MEMORY_LINEAGES as readonly string[]).includes(lineage)) {
        throw new StorageInvalidCommandError(`dreaming query ${name} lineage is not registered`);
      }
      return { lineage, targetDomain: nonEmpty(name, input['target_domain'], 'target_domain'),
        cohortKey: nonEmpty(name, input['cohort_key'], 'cohort_key') };
    }
    case 'dreaming.listRecallBoosts':
    case 'dreaming.listProposals': {
      const ids = input['ids'];
      if (!Array.isArray(ids) || ids.some((id) => typeof id !== 'string' || id.length === 0)) {
        throw new StorageInvalidCommandError(`dreaming query ${name} requires string ids`);
      }
      return { ids: [...ids] };
    }
    case 'dreaming.findRefusalExtinction': {
      const digest = nonEmpty(name, input['extinction_marker_digest'], 'extinction_marker_digest');
      if (!DIGEST_RE.test(digest)) {
        throw new StorageInvalidCommandError(`dreaming query ${name} extinction_marker_digest must be a sha256 digest`);
      }
      if (input['through_cursor'] !== undefined && !isCanonicalU64(input['through_cursor'])) {
        throw new StorageInvalidCommandError(`dreaming query ${name} through_cursor must be a canonical u64`);
      }
      return { extinctionMarkerDigest: digest };
    }
  }
  throw new StorageInvalidCommandError(`unknown dreaming query: ${String(name)}`);
};

/**
 * Dreaming SQLite named queries (lot 3-S1a): inputs validate here, execution
 * is served by DreamingLocalStore over the bound SqliteKernel until the
 * qualified G1d/SJ-9 wiring lands. Valid inputs refuse as unavailable,
 * never as unknown-query invalid commands.
 */
export const memoryDreamingSqliteQuery = (name: DreamingQueryName): ((input: unknown, limit: number) => Promise<never>) => {
  if (typeof name !== 'string' || !(MEMORY_DREAMING_QUERY_NAMES as readonly string[]).includes(name)) {
    throw new Error(`unknown dreaming query: ${String(name)}`);
  }
  return async (supplied: unknown, _limit: number): Promise<never> => {
    validateDreamingQueryInput(name, supplied);
    throw new StorageUnavailableError(`dreaming query ${name} is served by DreamingLocalStore until the qualified SQLite wiring lands`);
  };
};

export const MEMORY_DREAMING_SQLITE_QUERIES = Object.freeze({
  'dreaming.readWatermark': memoryDreamingSqliteQuery('dreaming.readWatermark'),
  'dreaming.readShadowGateState': memoryDreamingSqliteQuery('dreaming.readShadowGateState'),
  'dreaming.listRecallBoosts': memoryDreamingSqliteQuery('dreaming.listRecallBoosts'),
  'dreaming.listProposals': memoryDreamingSqliteQuery('dreaming.listProposals'),
  'dreaming.findRefusalExtinction': memoryDreamingSqliteQuery('dreaming.findRefusalExtinction'),
});

export const MEMORY_DREAMING_SQLITE_QUERY_NAMES: readonly string[] = MEMORY_DREAMING_QUERY_NAMES;
