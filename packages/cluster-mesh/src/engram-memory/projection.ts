import type { EncodedValue } from '../storage/contracts.js';
import type { PgProjectionContext, PgQueryContext, PgRegisteredProjection } from '../storage/postgres/protocol.js';
import { quotePgIdentifier } from '../storage/postgres/protocol.js';
import { decodePgJson, decodePgText, decodePgUtf8 } from '../storage/postgres/codec.js';
import { pgScopeKey } from '../storage/postgres/roots.js';
import { chainRecordKey } from '../storage/postgres/effects.js';
import { StorageIdempotencyConflictError, StorageInvalidCommandError, StorageUnavailableError } from '../storage/errors.js';
import { isCanonicalU64 } from './codec.js';
import {
  dreamingKeyFamily, MEMORY_DREAMING_TRIGGER_KINDS,
  MEMORY_LINEAGES, MEMORY_METAMODEL_KEY_FAMILIES,
} from './manifest.js';
import { validateMemoryEffects } from './effects-validation.js';
import { validateCommitReplay } from './replay-policy.js';

type Context = PgProjectionContext | PgQueryContext;
export const memoryPgScope = (context: Context): string => {
  if (context.stream.moduleId !== 'engram-memory' || context.grant.moduleId !== 'engram-memory')
    throw new StorageInvalidCommandError('memory projection requires the memory module');
  return pgScopeKey('engram-memory', context.grant.scope);
};
export const memoryPgSchema = (context: Context): string => {
  memoryPgScope(context);
  const schema = context.layout.projectionSchemas['engram-memory'];
  if (!schema) throw new StorageInvalidCommandError('memory projection schema is required');
  return quotePgIdentifier(schema);
};
export const decodeMemoryValue = (encoded: EncodedValue): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(encoded.format === 'base64'
      ? Buffer.from(encoded.data, 'base64').toString('utf8') : encoded.data);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch { throw new StorageInvalidCommandError('memory projection requires JSON object bytes'); }
};
export const memoryPgMap = async <T,>(context: Context, root: string | null, kind: string, key: string): Promise<T | null> => {
  const data = quotePgIdentifier(context.layout.dataSchema);
  const row = (await context.session.execute({ text: `SELECT ${data}.map_get($1::bigint,$2) AS value`,
    values: [root, JSON.stringify([kind, key])],
  })).rows[0];
  return row?.value == null ? null : decodePgJson<T>(decodePgUtf8(row.value));
};
export const readMemoryPgPayload = async (context: Context, payload: string): Promise<EncodedValue> => {
  const data = quotePgIdentifier(context.layout.dataSchema);
  const row = (await context.session.execute({ text: `SELECT bytes,erased FROM ${data}.payloads WHERE scope_key=$1 AND id=$2`,
    values: [memoryPgScope(context), payload],
  })).rows[0];
  if (!row || row.erased === true || row.bytes === null) throw new StorageUnavailableError('memory payload is unavailable');
  return decodePgJson<EncodedValue>(decodePgUtf8(row.bytes));
};

// Validation and projection share the kernel session. Earlier contributions
// are visible here, and any refusal poisons/rolls back the entire transaction.
export const validateMemoryPgEffects: PgRegisteredProjection = async (effects, context) => {
  const schema = memoryPgSchema(context);
  const proposed = new Map<string, unknown>();
  const current = async (key: string): Promise<unknown> => {
    if (proposed.has(key)) return proposed.get(key);
    const row = (await context.session.execute({
      text: `SELECT payload_id FROM ${schema}.memory_entries WHERE scope_key=$1 AND map_kind='aggregate' AND entry_key=$2
        ORDER BY ordinal DESC LIMIT 1`, values: [memoryPgScope(context), key],
    })).rows[0];
    return row ? decodeMemoryValue(await readMemoryPgPayload(context, decodePgText(row.payload_id))) : undefined;
  };
  await validateMemoryEffects(effects);
  for (const update of effects.updates) {
    await validateMemoryEffects({ ...effects, updates: [update] }, current);
    proposed.set(update.key, decodeMemoryValue(update.value));
  }
  const events = new Set<string>();
  for (const append of effects.appends) {
    if (append.chainId !== 'memory-journal') throw new StorageInvalidCommandError('unknown memory chain');
    const event = decodeMemoryValue({ format: 'utf8', data: append.record.bytes });
    if (event.event_id !== append.record.id || !isCanonicalU64(event.cursor) || typeof event.intent_hash !== 'string')
      throw new StorageInvalidCommandError('memory journal identity is invalid');
    if (events.has(append.record.id)) throw new StorageIdempotencyConflictError('memory event repeats within one unit');
    events.add(append.record.id);
    const row = (await context.session.execute({ text: `SELECT intent_hash FROM ${schema}.memory_entries
      WHERE scope_key=$1 AND event_id=$2`, values: [memoryPgScope(context), append.record.id],
    })).rows[0];
    if (row) {
      const validation = validateCommitReplay({ [append.record.id]: decodePgText(row.intent_hash) },
        { eventId: append.record.id, intentHash: event.intent_hash });
      throw new StorageIdempotencyConflictError(validation.ok ? 'memory event requires original commit replay' : validation.errors.join('; '));
    }
  }
};

export interface MemoryMetamodelRecordKey {
  readonly keyFamily: string;
  readonly lineage: string;
  readonly templateId: string;
  readonly templateVersion: string;
  readonly templateDigestSha256: string;
  readonly recordId: string;
}

const TEMPLATE_DIGEST_SHA256_RE = /^sha256:[0-9a-f]{64}$/;
/** Layer-1 dreaming pass idempotency key (spec 1.4), the receipt's own id. */
const PASS_IDEMPOTENCY_KEY_RE = /^idem:dream:v1:[0-9a-f]{64}$/;

/**
 * Parse a memory-binding-v2 metamodel record key (6A-S1a): one of the four
 * generic key families, a known lineage, non-empty template id, version and
 * record id, and a lowercase sha256 template digest. Malformed keys return
 * null so callers refuse them as unknown.
 */
export const parseMemoryMetamodelRecordKey = (key: string): MemoryMetamodelRecordKey | null => {
  let candidate: unknown;
  try { candidate = JSON.parse(key); } catch { return null; }
  if (!Array.isArray(candidate) || candidate.length !== 6) return null;
  const [keyFamily, lineage, templateId, templateVersion, templateDigestSha256, recordId] = candidate;
  if (typeof keyFamily !== 'string' || !(MEMORY_METAMODEL_KEY_FAMILIES as readonly string[]).includes(keyFamily)) return null;
  if (typeof lineage !== 'string' || !(MEMORY_LINEAGES as readonly string[]).includes(lineage)) return null;
  if (typeof templateId !== 'string' || templateId.length === 0) return null;
  if (typeof templateVersion !== 'string' || templateVersion.length === 0) return null;
  if (typeof templateDigestSha256 !== 'string' || !TEMPLATE_DIGEST_SHA256_RE.test(templateDigestSha256)) return null;
  if (typeof recordId !== 'string' || recordId.length === 0) return null;
  return { keyFamily, lineage, templateId, templateVersion, templateDigestSha256, recordId };
};

export interface DreamingRecordKey {
  readonly keyFamily: string;
  readonly kind: string;
  readonly recordId: string;
}

/**
 * Parse a dreaming record key (lot 3-S1a): one of the declined dreaming
 * record families, with the declared slot count and a non-empty id; the
 * refusal-extinction family id must be a sha256 digest and the pass-receipt
 * family id must be the derived idem:dream:v1 idempotency key. Arity and
 * family membership come from the executable key-family table, never from a
 * second hand-written list. Malformed keys return null.
 */
export const parseDreamingRecordKey = (key: string): DreamingRecordKey | null => {
  let candidate: unknown;
  try { candidate = JSON.parse(key); } catch { return null; }
  if (!Array.isArray(candidate) || candidate.length < 1) return null;
  const [keyFamily] = candidate;
  if (typeof keyFamily !== 'string') return null;
  const declared = dreamingKeyFamily(keyFamily);
  if (!declared || declared.registry !== 'record' || candidate.length !== declared.slots.length + 1) return null;
  const recordId = candidate[1];
  if (typeof recordId !== 'string' || recordId.length === 0) return null;
  if (keyFamily === 'dreaming-refusal-extinction-v1' && !TEMPLATE_DIGEST_SHA256_RE.test(recordId)) return null;
  // A pass receipt is addressed by the idempotency key it settles: an
  // arbitrary id would make the receipt unaddressable for redelivery.
  if (keyFamily === 'dreaming-pass-receipt-v1' && !PASS_IDEMPOTENCY_KEY_RE.test(recordId)) return null;
  return { keyFamily, kind: declared.kind, recordId };
};

export interface DreamingAggregateKey {
  readonly keyFamily: string;
  readonly kind: string;
  readonly triggerKind?: string;
  readonly lineage?: string;
  readonly targetDomain?: string;
  readonly cohortKey?: string;
}

/**
 * Parse a dreaming aggregate key (lot 3-S1a): the watermark family keyed by
 * a registered trigger kind, or the shadow-gate family keyed by lineage,
 * target domain and cohort key inside the bound scope. Malformed keys
 * return null.
 */
export const parseDreamingAggregateKey = (key: string): DreamingAggregateKey | null => {
  let candidate: unknown;
  try { candidate = JSON.parse(key); } catch { return null; }
  if (!Array.isArray(candidate) || candidate.length < 1) return null;
  const [keyFamily] = candidate;
  if (typeof keyFamily !== 'string') return null;
  const declared = dreamingKeyFamily(keyFamily);
  if (!declared || declared.registry !== 'aggregate' || candidate.length !== declared.slots.length + 1) return null;
  if (keyFamily === 'dreaming-watermark-v1') {
    const triggerKind = candidate[1];
    if (typeof triggerKind !== 'string'
      || !(MEMORY_DREAMING_TRIGGER_KINDS as readonly string[]).includes(triggerKind)) return null;
    return { keyFamily, kind: declared.kind, triggerKind };
  }
  const [lineage, targetDomain, cohortKey] = candidate.slice(1);
  if (typeof lineage !== 'string' || !(MEMORY_LINEAGES as readonly string[]).includes(lineage)
    || typeof targetDomain !== 'string' || targetDomain.length === 0
    || typeof cohortKey !== 'string' || cohortKey.length === 0) return null;
  return { keyFamily, kind: declared.kind, lineage, targetDomain, cohortKey };
};

export const projectMemoryPgEffects: PgRegisteredProjection = async (effects, context) => {
  const schema = memoryPgSchema(context);
  const save = async (kind: string, key: string, ordinal: string, value: Record<string, unknown>, eventId: string | null = null) => {
    if (!isCanonicalU64(ordinal)) throw new StorageInvalidCommandError('memory projection ordinal must be u64');
    const ref = await memoryPgMap<{ payload: string }>(context, context.root, kind, key);
    if (!ref) throw new StorageUnavailableError('memory projection has no canonical membership');
    await context.session.execute({
      text: `INSERT INTO ${schema}.memory_entries(scope_key,map_kind,entry_key,payload_id,ordinal,event_id,intent_hash,scope_ref,state)
        VALUES($1,$2,$3,$4,$5::numeric,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
      values: [memoryPgScope(context), kind, key, ref.payload, ordinal, eventId,
        eventId ? String(value.intent_hash) : null, typeof value.scope_ref === 'string' ? value.scope_ref : null,
        typeof value.state === 'string' ? value.state : null],
    });
  };
  for (const record of effects.records) {
    let key: unknown;
    try { key = JSON.parse(record.key); } catch { throw new StorageInvalidCommandError('unknown memory record key'); }
    if (!Array.isArray(key) || !['memory-record-v1', 'memory-outbox-v1'].includes(String(key[0]))) {
      // memory-binding-v2: the four generic metamodel key families and the
      // lot 3-S1a dreaming families share the compound record index at
      // ordinal 0; malformed keys still refuse.
      if (!parseMemoryMetamodelRecordKey(record.key) && !parseDreamingRecordKey(record.key))
        throw new StorageInvalidCommandError('unknown memory record key');
      const metamodelValue = decodeMemoryValue(record.bytes);
      await save('record', record.key, '0', metamodelValue);
      continue;
    }
    const value = decodeMemoryValue(record.bytes);
    await save('record', record.key, key[0] === 'memory-outbox-v1' ? String(key[1]) : '0', value);
  }
  for (const update of effects.updates) await save('aggregate', update.key, String(update.version), decodeMemoryValue(update.value));
  for (const append of effects.appends) {
    const head = await memoryPgMap<{ count: number }>(context, context.root, 'chain', append.chainId);
    if (!head) throw new StorageUnavailableError('memory journal head is unavailable');
    const event = decodeMemoryValue({ format: 'utf8', data: append.record.bytes });
    // The immutable map sequence is physical; the event cursor remains exact u64.
    const index = head.count - effects.appends.filter((item) => item.chainId === append.chainId).length
      + effects.appends.indexOf(append);
    await save('chain-record', chainRecordKey(append.chainId, index), String(event.cursor), event, append.record.id);
  }
};
