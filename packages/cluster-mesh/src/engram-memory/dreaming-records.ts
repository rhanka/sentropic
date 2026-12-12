// engram-memory dreaming record value schemas (lot 3-S1a, spec section 1.4
// row 2 and section 2). One structural validator per registered record kind,
// applied at the mandatory write boundary, so a dreaming family never accepts
// an arbitrary JSON object and a note in the spec never substitutes for a
// check. Field names follow the frozen wire shapes.
import { StorageInvalidCommandError } from '../storage/errors.js';
import { MEMORY_DREAMING_TRIGGER_KINDS } from './manifest.js';
import { isCanonicalU64 } from './codec.js';

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const INSTANT_PARTS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?Z$/;
const PASS_KEY_RE = /^idem:dream:v1:[0-9a-f]{64}$/;
/** Remote-only triggers (spec 3-E1) never emit a workspace boost projection. */
const REMOTE_ONLY_TRIGGER_KINDS: readonly string[] = Object.freeze(['cross-repository', 'late-sync-amendment']);
/** The closed workspace trigger set a boost row may project onto (S3-C-08),
 * derived from the registered contract instead of a second hand-written list. */
const WORKSPACE_TRIGGER_KINDS: readonly string[] = Object.freeze(
  MEMORY_DREAMING_TRIGGER_KINDS.filter((kind) => !REMOTE_ONLY_TRIGGER_KINDS.includes(kind)));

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
  // The canonical u64 predicate, not a decimal shape: 2^64 must not fit.
  const candidate = value[field];
  return isCanonicalU64(candidate) ? candidate : fail(kind, field, 'a canonical u64 cursor');
};

/**
 * A real calendar instant, not only a regex match: the components must round
 * trip through UTC, so 2026-02-30 and 25:00 are refused. The full year is
 * set explicitly (R4-m1): Date.UTC maps years 0-99 to 1900-1999, which
 * wrongly rejected valid four-digit years such as 0099.
 */
const isRealInstant = (candidate: string): boolean => {
  const match = INSTANT_PARTS_RE.exec(candidate);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return false;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    && date.getUTCHours() === hour && date.getUTCMinutes() === minute && date.getUTCSeconds() === second;
};

const instant = (kind: string, value: Record<string, unknown>, field: string): string => {
  const candidate = text(kind, value, field);
  return isRealInstant(candidate) ? candidate : fail(kind, field, 'an ISO-8601 instant');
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
  // Duplicates make the tuple ambiguous, so it stops being canonical.
  if (sorted.some((entry, index) => index > 0 && entry === sorted[index - 1])) {
    return fail(kind, field, 'a distinct digest list');
  }
  return list as string[];
};

const schemaVersion = (kind: string, value: Record<string, unknown>): void => {
  if (value['schema_version'] !== 1) fail(kind, 'schema_version', 'schema_version 1');
};

const assertPassReceipt = (id: string, value: Record<string, unknown>): void => {
  if (value['passIdempotencyKey'] !== id || !PASS_KEY_RE.test(id)) {
    fail('dreaming-pass-receipt', 'passIdempotencyKey', 'the indexed idem:dream:v1: identity');
  }
  digest('dreaming-pass-receipt', value, 'batchDigest');
  digest('dreaming-pass-receipt', value, 'receiptDigest');
  text('dreaming-pass-receipt', value, 'outboxSegmentKey');
  text('dreaming-pass-receipt', value, 'tenantId');
  text('dreaming-pass-receipt', value, 'workspaceId');
  text('dreaming-pass-receipt', value, 'moduleId');
  text('dreaming-pass-receipt', value, 'canonicalWindowId');
  member('dreaming-pass-receipt', value, 'triggerKind', MEMORY_DREAMING_TRIGGER_KINDS);
  u64('dreaming-pass-receipt', value, 'fromJournalCursor');
  u64('dreaming-pass-receipt', value, 'throughJournalCursor');
  digest('dreaming-pass-receipt', value, 'policyDigest');
};

const assertRecallBoost = (id: string, value: Record<string, unknown>): void => {
  const kind = 'dreaming-recall-boost';
  schemaVersion(kind, value);
  // The projected row id is the id the row is indexed under, never a second
  // identifier that can drift from its key.
  if (text(kind, value, 'boost_row_id') !== id) fail(kind, 'boost_row_id', 'the indexed boost row id');
  text(kind, value, 'record_id');
  if (!PASS_KEY_RE.test(text(kind, value, 'pass_idempotency_key'))) {
    fail(kind, 'pass_idempotency_key', 'a derived idem:dream:v1: key');
  }
  member(kind, value, 'source_trigger_kind', MEMORY_DREAMING_TRIGGER_KINDS);
  member(kind, value, 'projectedContextTrigger', WORKSPACE_TRIGGER_KINDS);
  if (value['trackControlled'] !== false) fail(kind, 'trackControlled', 'trackControlled false');
  boundedInteger(kind, value, 'attention_score_q16', 65535);
  digest(kind, value, 'source_digest_sha256');
  instant(kind, value, 'created_at');
  if (value['source_trigger_kind'] === 'cross-repository') {
    fail(kind, 'source_trigger_kind', 'a trigger that emits workspace boosts');
  }
  if (value['source_trigger_kind'] === 'late-sync-amendment') {
    member(kind, value, 'amended_window_cadence', ['weekly', 'monthly']);
  }
};

const assertShadowDraft = (id: string, value: Record<string, unknown>): void => {
  const kind = 'dreaming-shadow-draft';
  schemaVersion(kind, value);
  if (text(kind, value, 'draft_id') !== id) fail(kind, 'draft_id', 'the indexed draft id');
  if (!PASS_KEY_RE.test(text(kind, value, 'pass_idempotency_key'))) {
    fail(kind, 'pass_idempotency_key', 'a derived idem:dream:v1: key');
  }
  member(kind, value, 'trigger', MEMORY_DREAMING_TRIGGER_KINDS);
  text(kind, value, 'target_domain');
  text(kind, value, 'verification_status');
  const statement = text(kind, value, 'statement');
  if (Buffer.byteLength(statement, 'utf8') > 2048) fail(kind, 'statement', 'at most 2048 UTF-8 bytes');
  const citations = value['citations'];
  if (!Array.isArray(citations) || citations.length === 0) fail(kind, 'citations', 'a citation list');
  digest(kind, value, 'draft_digest');
};

const assertShadowVerificationReceipt = (value: Record<string, unknown>): void => {
  const kind = 'dreaming-shadow-verification-receipt';
  schemaVersion(kind, value);
  text(kind, value, 'draft_id');
  digest(kind, value, 'draft_digest');
  text(kind, value, 'verdict');
  boundedInteger(kind, value, 'verifier_score_0_to_100', 100);
  instant(kind, value, 'verified_at');
  digest(kind, value, 'receipt_digest');
};

const assertProposal = (id: string, value: Record<string, unknown>): void => {
  const kind = 'dreaming-proposal';
  if (value['proposalId'] !== id) fail(kind, 'proposalId', 'the indexed proposal id');
  text(kind, value, 'targetDomain');
  text(kind, value, 'canonicalSubjectKey');
  sortedDigestList(kind, value, 'sortedCitationDigests');
  text(kind, value, 'trackTemplateVersion');
  if (value['trackControlled'] !== undefined && typeof value['trackControlled'] !== 'boolean') {
    fail(kind, 'trackControlled', 'a boolean trackControlled');
  }
  for (const field of ['supersedesProposalId', 'supersedesDigest'] as const) {
    if (value[field] !== undefined) text(kind, value, field);
  }
  // A resolved digest names a target and is a digest; a bare target is the
  // pre-resolution state, which the store itself stamps.
  if (value['supersedesDigest'] !== undefined) {
    if (value['supersedesProposalId'] === undefined) {
      fail(kind, 'supersedesDigest', 'a supersedesProposalId beside it');
    }
    digest(kind, value, 'supersedesDigest');
  }
};

const assertExtinctionMarker = (id: string, value: Record<string, unknown>): void => {
  const kind = 'dreaming-refusal-extinction';
  if (value['extinctionMarkerDigest'] !== id) fail(kind, 'extinctionMarkerDigest', 'the indexed marker digest');
  digest(kind, value, 'extinctionMarkerDigest');
  text(kind, value, 'targetDomain');
  text(kind, value, 'canonicalSubjectKey');
  sortedDigestList(kind, value, 'sortedCitationDigests');
  text(kind, value, 'trackTemplateVersion');
};

/** One structural validator per registered dreaming record kind. */
export const assertDreamingRecordValue = (kind: string, id: string, value: Record<string, unknown>): void => {
  switch (kind) {
    case 'dreaming-pass-receipt': return assertPassReceipt(id, value);
    case 'dreaming-recall-boost': return assertRecallBoost(id, value);
    case 'dreaming-shadow-draft': return assertShadowDraft(id, value);
    case 'dreaming-shadow-verification-receipt': return assertShadowVerificationReceipt(value);
    case 'dreaming-proposal': return assertProposal(id, value);
    case 'dreaming-refusal-extinction': return assertExtinctionMarker(id, value);
    default: throw new StorageInvalidCommandError(`unknown dreaming record kind: ${kind}`);
  }
};
