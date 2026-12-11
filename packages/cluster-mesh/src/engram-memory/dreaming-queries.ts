// engram-memory dreaming named queries (lot 3-S1a, spec row 2): one
// backend-neutral validator per registered name and one dispatch table that
// executes against the dreaming store. The validator is shared by every
// backend, so a name never carries two different bounds.
import { StorageInvalidCommandError, StorageUnavailableError } from '../storage/errors.js';
import { MEMORY_DREAMING_QUERY_NAMES, MEMORY_DREAMING_TRIGGER_KINDS, MEMORY_LINEAGES } from './manifest.js';

export type DreamingQueryName = string;

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const MAX_DREAMING_PAGE_RECORDS = 2000;

export const isDreamingQueryName = (value: unknown): value is DreamingQueryName =>
  typeof value === 'string' && (MEMORY_DREAMING_QUERY_NAMES as readonly string[]).includes(value);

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

const boundedIds = (name: DreamingQueryName, supplied: unknown): readonly string[] => {
  const ids = supplied;
  if (!Array.isArray(ids) || ids.length > MAX_DREAMING_PAGE_RECORDS
    || ids.some((id) => typeof id !== 'string' || id.length === 0)) {
    throw new StorageInvalidCommandError(`dreaming query ${name} requires at most ${MAX_DREAMING_PAGE_RECORDS} non-empty string ids`);
  }
  return [...ids] as string[];
};

export type DreamingQueryInput =
  | { readonly kind: 'watermark'; readonly triggerKind: string }
  | { readonly kind: 'shadow-gate'; readonly lineage: string; readonly targetDomain: string; readonly cohortKey: string }
  | { readonly kind: 'ids'; readonly ids: readonly string[] }
  | { readonly kind: 'extinction'; readonly extinctionMarkerDigest: string };

/** The single validator per dreaming query name, shared by every backend. */
export const validateDreamingQueryInput = (name: DreamingQueryName, supplied: unknown): DreamingQueryInput => {
  const input = dreamingInputObject(name, supplied);
  switch (name) {
    case 'dreaming.readWatermark': {
      const triggerKind = nonEmpty(name, input['trigger_kind'], 'trigger_kind');
      if (!(MEMORY_DREAMING_TRIGGER_KINDS as readonly string[]).includes(triggerKind)) {
        throw new StorageInvalidCommandError(`dreaming query ${name} trigger_kind is not registered`);
      }
      return { kind: 'watermark', triggerKind };
    }
    case 'dreaming.readShadowGateState': {
      const lineage = nonEmpty(name, input['lineage'], 'lineage');
      if (!(MEMORY_LINEAGES as readonly string[]).includes(lineage)) {
        throw new StorageInvalidCommandError(`dreaming query ${name} lineage is not registered`);
      }
      return { kind: 'shadow-gate', lineage,
        targetDomain: nonEmpty(name, input['target_domain'], 'target_domain'),
        cohortKey: nonEmpty(name, input['cohort_key'], 'cohort_key') };
    }
    case 'dreaming.listRecallBoosts':
    case 'dreaming.listProposals':
      return { kind: 'ids', ids: boundedIds(name, input['ids']) };
    case 'dreaming.findRefusalExtinction': {
      const digest = nonEmpty(name, input['extinction_marker_digest'], 'extinction_marker_digest');
      if (!DIGEST_RE.test(digest)) {
        throw new StorageInvalidCommandError(`dreaming query ${name} extinction_marker_digest must be a sha256 digest`);
      }
      if (input['through_cursor'] !== undefined) {
        // No registered dreaming query is cursor-bounded: an extinction
        // marker is terminal by digest and carries no journal position, so a
        // horizon here would be accepted and silently discarded. Refuse it
        // rather than answer a different question than the caller asked.
        throw new StorageInvalidCommandError(`dreaming query ${name} is not cursor-bounded; drop through_cursor`);
      }
      return { kind: 'extinction', extinctionMarkerDigest: digest };
    }
  }
  throw new StorageInvalidCommandError(`unknown dreaming query: ${String(name)}`);
};

/** Store-backed reads the dreaming queries dispatch into. */
export interface DreamingQueryReader {
  readWatermarkRow(input: { readonly triggerKind: string }): Promise<Record<string, unknown> | null>;
  readShadowGateStateRow(input: { readonly lineage: string; readonly targetDomain: string;
    readonly cohortKey: string }): Promise<Record<string, unknown> | null>;
  listDreamingRecordRows(kind: string, ids: readonly string[]): Promise<readonly Record<string, unknown>[]>;
  findRefusalExtinctionRow(digest: string): Promise<Record<string, unknown> | null>;
}

export type DreamingQueryResult = readonly Record<string, unknown>[];

/**
 * Dreaming named query over a bound store. Valid input executes against the
 * store; an unbound store refuses as unavailable, never as an invalid
 * command, and never falls back to a different backend.
 */
export const memoryDreamingQuery = (
  name: DreamingQueryName,
  reader: DreamingQueryReader | null,
): ((input: unknown, limit: number) => Promise<DreamingQueryResult>) => {
  if (!isDreamingQueryName(name)) throw new Error(`unknown dreaming query: ${String(name)}`);
  return async (supplied: unknown, limit: number): Promise<DreamingQueryResult> => {
    const input = validateDreamingQueryInput(name, supplied);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_DREAMING_PAGE_RECORDS) {
      throw new StorageInvalidCommandError(`dreaming query ${name} limit must be within 1 and ${MAX_DREAMING_PAGE_RECORDS}`);
    }
    if (reader === null) {
      throw new StorageUnavailableError(`dreaming query ${name} requires a bound dreaming store`);
    }
    switch (input.kind) {
      case 'watermark': {
        const row = await reader.readWatermarkRow({ triggerKind: input.triggerKind });
        return row === null ? [] : [row];
      }
      case 'shadow-gate': {
        const row = await reader.readShadowGateStateRow(input);
        return row === null ? [] : [row];
      }
      case 'ids':
        return reader.listDreamingRecordRows(
          name === 'dreaming.listRecallBoosts' ? 'dreaming-recall-boost' : 'dreaming-proposal',
          input.ids.slice(0, Math.min(limit, MAX_DREAMING_PAGE_RECORDS)),
        );
      case 'extinction': {
        const row = await reader.findRefusalExtinctionRow(input.extinctionMarkerDigest);
        return row === null ? [] : [row];
      }
    }
    throw new StorageInvalidCommandError(`unknown dreaming query: ${String(name)}`);
  };
};

/** The five registered dreaming queries bound to one reader, or to none. */
export const createDreamingQueries = (reader: DreamingQueryReader | null):
  Readonly<Record<string, (input: unknown, limit: number) => Promise<DreamingQueryResult>>> => Object.freeze(
  Object.fromEntries(MEMORY_DREAMING_QUERY_NAMES.map((name) => [name, memoryDreamingQuery(name, reader)])),
);
