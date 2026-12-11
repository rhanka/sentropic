// engram-memory dreaming record value schemas (lot 3-S1a, spec section 1.4
// row 2 and section 2). One structural validator per registered record kind,
// applied at the mandatory write boundary, so a dreaming family never accepts
// an arbitrary JSON object and a note in the spec never substitutes for a
// check. Field names follow the frozen wire shapes.
import { StorageInvalidCommandError } from '../storage/errors.js';
import { MEMORY_DREAMING_TRIGGER_KINDS } from './manifest.js';

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const U64_RE = /^(0|[1-9][0-9]*)$/;
const ISO_INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;
const PASS_KEY_RE = /^idem:dream:v1:[0-9a-f]{64}$/;
/** The closed five workspace triggers a boost row may project onto (S3-C-08). */
const WORKSPACE_TRIGGER_KINDS = Object.freeze(['nightly', 'mid-day', 'context-saturation', 'weekly', 'monthly'] as const);

const fail = (kind: string, field: string, expectation: string): never => {
  throw new StorageInvalidCommandError(`dreaming ${kind} record requires ${expectation} at ${field}`);
};

const text = (kind: string, value: Record<string, unknown>, field: string): string => {
  const candidate = value[field];
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : fail(kind, field, 'a non-empty string');
};

const member = (kind: string, value: Record<string, unknown>, field: string, allowed: readonly string[]): string => {
  const candidate = text(kind, value, field);
  return allowed.includes(candidate) ? candidate : fail(kind, field, `one of ${allowed.join(', ')}`);
};

const digest = (kind: string, value: Record<string, unknown>, field: string): string => {
  const candidate = text(kind, value, field);
  return DIGEST_RE.test(candidate) ? candidate : fail(kind, field, 'a sha256 digest');
};

const u64 = (kind: string, value: Record<string, unknown>, field: string): string => {
  const candidate = text(kind, value, field);
  return U64_RE.test(candidate) ? candidate : fail(kind, field, 'a canonical u64 cursor');
};

const instant = (kind: string, value: Record<string, unknown>, field: string): string => {
  const candidate = text(kind, value, field);
  return ISO_INSTANT_RE.test(candidate) ? candidate : fail(kind, field, 'an ISO-8601 instant');
};

const boundedInteger = (kind: string, value: Record<string, unknown>, field: string, maximum: number): number => {
  const candidate = value[field];
  return Number.isSafeInteger(candidate) && (candidate as number) >= 0 && (candidate as number) <= maximum
    ? candidate as number
    : fail(kind, field, `an integer within 0 and ${maximum}`);
};

/** Sorted, distinct, non-empty citation digests: the marker tuple is canonical. */
const sortedDigestList = (kind: string, value: Record<string, unknown>, field: string): readonly string[] => {
  const list = value[field];
  if (!Array.isArray(list) || list.length === 0) {
    return fail(kind, field, 'a non-empty digest list');
  }
  if (list.some((entry) => typeof entry !== 'string' || !DIGEST_RE.test(entry))) {
    return fail(kind, field, 'sha256 digests only');
  }
  const sorted = [...list].sort();
  if (sorted.some((entry, index) => entry !== list[index])) {
    return fail(kind, field, 'a sorted digest list');
  }
  return list as string[];
};

const schemaVersion = (kind: string, value: Record<string, unknown>): void => {
  if (value['schema_version'] !== 1) fail(kind, 'schema_version', 'schema_version 1');
};
