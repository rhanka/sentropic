// Trunk protocol v1 record schemas (SPEC_EVOL_REMOTE_FASTLANE.md §7.2):
// every day-1 record is `{ v: 1, t, ch, s }` plus a closed, field-for-field
// type schema. Unknown record types are refused (x-* forward-compat records
// pass the envelope only, §7.7), unknown and missing fields are refused,
// and each field is bounded exactly as pinned: channel allocation (§7.1),
// unescaped-ASCII identifier widths, 22-char base64url nonces, padded
// base64 signatures, UTC ISO instants to 24 bytes, per-kind entry and row
// JCS-byte caps, and the §7.6 sx.event payload cap. Encoded record sizes
// stay under the §7.1 wire guard checked by the frame codec.
import { jcsCanonicalize } from '../sessions/relay-wire.js';
import { sanitizeTrunkLabel } from './labels.js';
import { trunkRecordMaxEncodedBytes } from './wire.js';

export type TrunkSchemaErrorCode =
  | 'trunk_schema_not_object'
  | 'trunk_schema_bad_version'
  | 'trunk_schema_bad_type'
  | 'trunk_schema_unknown_type'
  | 'trunk_schema_bad_channel'
  | 'trunk_schema_bad_sequence'
  | 'trunk_schema_missing_field'
  | 'trunk_schema_unknown_field'
  | 'trunk_schema_bad_field'
  | 'trunk_schema_bad_size';

export type TrunkRecordValidation =
  | { ok: true }
  | { ok: false; code: TrunkSchemaErrorCode; field?: string };

// §7.6: the JCS-serialized sx.event payload is at most 24 576 bytes and the
// envelope adds at most 512 bytes, keeping every legal sx.event record
// under TRUNK_RECORD_MAX_BYTES.
export const TRUNK_SX_EVENT_MAX_PAYLOAD_BYTES = 24576;
export const TRUNK_SX_EVENT_MAX_ENVELOPE_BYTES = 512;
// §7.2 authority sync: each entry is at most 384 JCS bytes, the envelope
// including delimiters at most 512, so a part reaches at most 6 656.
export const TRUNK_STATE_ENTRY_MAX_JCS_BYTES = 384;
export const TRUNK_STATE_PART_ENVELOPE_MAX_JCS_BYTES = 512;
export const TRUNK_STATE_PART_MAX_JCS_BYTES = 6656;
// §7.2 catalogue: a row is at most 480 JCS bytes and the record envelope
// outside row/item encodings fits in 256 JCS bytes.
export const TRUNK_CAT_ROW_MAX_JCS_BYTES = 480;
export const TRUNK_CAT_RECORD_ENVELOPE_MAX_JCS_BYTES = 256;

const encoder = new TextEncoder();

const jcsBytes = (value: unknown): number => encoder.encode(jcsCanonicalize(value)).length;

// Envelope JCS bytes outside one repeated item array: the full record with
// the array emptied, plus the commas that join the retained items.
const envelopeBytesOutside = (record: Record<string, unknown>, key: string): number => {
  const emptied: Record<string, unknown> = { ...record, [key]: [] };
  const items = Array.isArray(record[key]) ? (record[key] as unknown[]).length : 0;
  return jcsBytes(emptied) + Math.max(0, items - 1);
};

// Envelope JCS bytes outside several repeated arrays, for cat.delta.
const envelopeBytesOutsideArrays = (record: Record<string, unknown>, keys: string[]): number => {
  const emptied: Record<string, unknown> = { ...record };
  let commas = 0;
  for (const key of keys) {
    emptied[key] = [];
    const items = Array.isArray(record[key]) ? (record[key] as unknown[]).length : 0;
    commas += Math.max(0, items - 1);
  }
  return jcsBytes(emptied) + commas;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isSafeInt = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;

const isPosInt = (value: unknown): boolean => isSafeInt(value) && (value as number) >= 1;

const isIntInRange = (min: number, max: number) => (value: unknown): boolean =>
  isSafeInt(value) && (value as number) >= min && (value as number) <= max;

// Unescaped ASCII: printable bytes that JCS leaves untouched (no quotes,
// no backslash, no control escapes).
const UNESCAPED_ASCII = /^[\x20-\x21\x23-\x5B\x5D-\x7E]*$/;

const isAscii = (maxBytes: number) => (value: unknown): boolean =>
  typeof value === 'string' && value.length <= maxBytes && UNESCAPED_ASCII.test(value);

const isB64Url22 = (value: unknown): boolean => typeof value === 'string' && /^[A-Za-z0-9_-]{22}$/.test(value);

const isIso = (value: unknown): boolean =>
  typeof value === 'string' && value.length <= 24 && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value);

const isHex64 = (value: unknown): boolean => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

const isFingerprint = (value: unknown): boolean =>
  typeof value === 'string' && /^[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}-[A-Z2-7]{4}$/.test(value);

// Standard padded base64 encoding exactly `rawBytes` raw bytes.
const isB64Raw = (rawBytes: number) => (value: unknown): boolean => {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  const pads = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length / 4) * 3 - pads === rawBytes;
};

// Standard padded base64 decoding to at most `maxRaw` raw bytes.
const isDataBase64 = (maxRaw: number) => (value: unknown): boolean => {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return false;
  const pads = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0;
  return (value.length / 4) * 3 - pads <= maxRaw;
};

const isEnum = (...values: string[]) => (value: unknown): boolean =>
  typeof value === 'string' && values.includes(value);

const isSeqOrNull = (value: unknown): boolean => value === null || isSafeInt(value);

const isEpochOrNull = (value: unknown): boolean => value === null || isPosInt(value);

const isLabel = (value: unknown): boolean => typeof value === 'string' && sanitizeTrunkLabel(value) === value;

// Clause 4 actor enum, exact.
const ACTOR = ['user', 'workspace-admin', 'org-admin', 'tenant-admin', 'node', 'anomaly-engine'] as const;

type FieldCheck = (value: unknown, path: string) => TrunkRecordValidation | null;

const badField = (path: string): TrunkRecordValidation => ({ ok: false, code: 'trunk_schema_bad_field', field: path });

const field = (validate: (value: unknown) => boolean): FieldCheck => (value, path) =>
  validate(value) ? null : badField(path);

const objectOf = (required: Record<string, FieldCheck>, optional: Record<string, FieldCheck> = {}): FieldCheck =>
  (value, path) => {
    if (!isPlainObject(value)) return badField(path);
    const at = (key: string): string => (path ? `${path}.${key}` : key);
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(required, key) && !Object.hasOwn(optional, key)) {
        return { ok: false, code: 'trunk_schema_unknown_field', field: at(key) };
      }
    }
    for (const key of Object.keys(required)) {
      if (!(key in value)) return { ok: false, code: 'trunk_schema_missing_field', field: at(key) };
    }
    for (const [key, check] of [...Object.entries(required), ...Object.entries(optional)]) {
      if (key in value) {
        const failure = check(value[key], at(key));
        if (failure) return failure;
      }
    }
    return null;
  };

const arrayOf = (min: number, max: number, item: FieldCheck): FieldCheck => (value, path) => {
  if (!Array.isArray(value) || value.length < min || value.length > max) return badField(path);
  for (let i = 0; i < value.length; i += 1) {
    const failure = item(value[i], `${path}[${i}]`);
    if (failure) return failure;
  }
  return null;
};

const boundedJcs = (maxBytes: number): FieldCheck => (value, path) =>
  jcsBytes(value) <= maxBytes ? null : { ok: false, code: 'trunk_schema_bad_size', field: path };

// Shared field checks.
const nonce22 = field(isB64Url22);
const iso = field(isIso);
const sigEd25519 = field(isB64Raw(64));
const keyEd25519 = field(isB64Raw(32));
const hex64 = field(isHex64);
const fingerprint = field(isFingerprint);
const sid = field(isAscii(36));
const safeInt = field(isSafeInt);
const posInt = field(isPosInt);
const bool = field((value) => typeof value === 'boolean');

const asciiId = (maxBytes: number): FieldCheck => field(isAscii(maxBytes));

// Structured chat profile v2: nonempty opaque ASCII identifiers, literal text
// without C0/C1 controls other than tab and line feed, and no lone surrogates.
export const SX_FORM_ACTIONS = Object.freeze(['submit', 'skip', 'decline', 'cancel'] as const);
const sxId = field(value => isAscii(64)(value) && /^[\x21-\x7e]+$/.test(value as string));
const isSxLiteral = (value: unknown): boolean => typeof value === 'string' &&
  !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(value) && !/\p{Cs}/u.test(value);
const isUniqueIds = (value: unknown): boolean => Array.isArray(value) && value.length <= 64 &&
  new Set(value).size === value.length && value.every(id => sxId(id, '') === null);
const sxAnswer: FieldCheck = (value, path) => {
  if (!isPlainObject(value)) return badField(path);
  const base = { fieldId: sxId, type: field(isEnum('selection', 'text', 'value', 'skip')) };
  switch (value.type) {
    case 'selection': return objectOf({ ...base, optionIds: field(isUniqueIds) }, { other: field(isSxLiteral) })(value, path);
    case 'text': return objectOf({ ...base, text: field(isSxLiteral) })(value, path);
    case 'value': return objectOf({ ...base, value: field(v => typeof v === 'boolean' ||
      (typeof v === 'number' && Number.isFinite(v))) })(value, path);
    case 'skip': return objectOf(base)(value, path);
    default: return badField(`${path}.type`);
  }
};

const protocolVersions = arrayOf(1, 8, field(isAscii(16)));

const clientMeta = objectOf({
  clientVersion: asciiId(32),
  platform: asciiId(32),
  arch: asciiId(32),
});

// §7.2 terminal size pair.
const termSize = objectOf({ cols: posInt, rows: posInt });

// §7.2 revocation entry: { instanceId, revokedAt, revokedBy }, ≤ 384 JCS bytes.
const revocationEntry = (value: unknown, path: string): TrunkRecordValidation | null => {
  const failure = objectOf({ instanceId: sid, revokedAt: iso, revokedBy: field(isEnum(...ACTOR)) })(value, path);
  if (failure) return failure;
  return boundedJcs(TRUNK_STATE_ENTRY_MAX_JCS_BYTES)(value, path);
};

// §7.2 grant entry: { fromMeshId, fromTenantId, resourceKinds } with at most
// 8 sorted distinct unescaped-ASCII kinds, ≤ 384 JCS bytes.
const grantEntry = (value: unknown, path: string): TrunkRecordValidation | null => {
  const failure = objectOf({
    fromMeshId: asciiId(64),
    fromTenantId: asciiId(64),
    resourceKinds: arrayOf(1, 8, asciiId(16)),
  })(value, path);
  if (failure) return failure;
  const kinds = (value as Record<string, unknown>).resourceKinds as string[];
  for (let i = 1; i < kinds.length; i += 1) {
    if (!(kinds[i - 1] < kinds[i])) return badField(`${path}.resourceKinds`);
  }
  return boundedJcs(TRUNK_STATE_ENTRY_MAX_JCS_BYTES)(value, path);
};

// §7.2 catalogue row: bounded identifiers, sanitized labels, ISO timestamp,
// joined-instance status; ≤ 480 JCS bytes.
const catRow = (value: unknown, path: string): TrunkRecordValidation | null => {
  const failure = objectOf(
    {
      sid,
      name: field(isLabel),
      workspaceLabel: field(isLabel),
      cliHost: asciiId(16),
      workStatus: asciiId(16),
      terminalHost: asciiId(8),
      startedAt: iso,
    },
    { instanceId: sid, instanceStatus: field(isEnum('live', 'revoked')) },
  )(value, path);
  if (failure) return failure;
  return boundedJcs(TRUNK_CAT_ROW_MAX_JCS_BYTES)(value, path);
};

// §7.2 prop.push meta: a bounded string map.
const boundedMeta = field((value) => {
  if (!isPlainObject(value) || Object.keys(value).length > 8) return false;
  return Object.entries(value).every(
    ([key, entry]) => key.length <= 16 && UNESCAPED_ASCII.test(key) && isAscii(128)(entry),
  );
});

const errCode = field((value) => typeof value === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(value));

interface TypeSchema {
  channels: (ch: number) => boolean;
  required?: Record<string, FieldCheck>;
  optional?: Record<string, FieldCheck>;
  invariant?: (record: Record<string, unknown>) => TrunkRecordValidation | null;
}

const isCh0 = (ch: number): boolean => ch === 0;
const isCh1 = (ch: number): boolean => ch === 1;
const isCh1Plus = (ch: number): boolean => ch >= 1;
const isCh2Plus = (ch: number): boolean => ch >= 2;

const badFieldFull = (fieldName: string): TrunkRecordValidation => ({
  ok: false,
  code: 'trunk_schema_bad_field',
  field: fieldName,
});

const requirePresence = (
  record: Record<string, unknown>,
  present: boolean,
  keys: string[],
): TrunkRecordValidation | null => {
  const presentKeys = keys.filter((key) => key in record);
  if (present) {
    if (presentKeys.length !== keys.length) {
      const missing = keys.find((key) => !(key in record));
      return { ok: false, code: 'trunk_schema_missing_field', field: missing };
    }
  } else if (presentKeys.length > 0) {
    return { ok: false, code: 'trunk_schema_unknown_field', field: presentKeys[0] };
  }
  return null;
};

const RECORD_SCHEMAS: Record<string, TypeSchema> = {
  hello: {
    channels: isCh0,
    required: {
      nonce: nonce22,
      meshId: asciiId(64),
      endpoint: asciiId(128),
      tenantId: asciiId(64),
      serverTime: iso,
      protocolVersions,
    },
  },
  auth: {
    channels: isCh0,
    required: {
      nonce: nonce22,
      meshId: asciiId(64),
      endpoint: asciiId(128),
      tenantId: asciiId(64),
      serverTime: iso,
      nodeId: asciiId(36),
      enrolmentRef: asciiId(36),
      protocolVersions,
      clientMeta,
      clientTime: iso,
      sig: sigEd25519,
    },
  },
  ready: {
    channels: isCh0,
    required: {
      linkGeneration: posInt,
      serverTime: iso,
      bindNonce: nonce22,
      syncGeneration: posInt,
      stateSync: field(isEnum('full')),
      linkAuthExpiresAt: iso,
      refreshExpiresAt: iso,
      hardExpiresAt: iso,
      stepUpRequired: bool,
    },
    optional: { expiryWarningDays: posInt },
  },
  ping: { channels: isCh0, optional: { probeId: nonce22 } },
  pong: { channels: isCh0, optional: { probeId: nonce22 } },
  revoked: { channels: isCh0, required: { reason: field(isEnum('proven-custody', 'revoked')) } },
  superseded: { channels: isCh0 },
  kill: { channels: isCh0 },
  bye: { channels: isCh0 },
  'state.begin': {
    channels: isCh0,
    required: {
      syncGeneration: posInt,
      stateRevision: safeInt,
      revocationCount: field(isIntInRange(0, 4096)),
      grantCount: field(isIntInRange(0, 256)),
      partCount: field(isIntInRange(0, 272)),
    },
  },
  'state.part': {
    channels: isCh0,
    required: {
      syncGeneration: posInt,
      part: field(isIntInRange(0, 271)),
      kind: field(isEnum('revocations', 'grants')),
      entries: arrayOf(1, 16, () => null),
    },
    invariant: (record) => {
      const kind = record.kind as string;
      const entries = record.entries as unknown[];
      const entryCheck = kind === 'revocations' ? revocationEntry : grantEntry;
      for (let i = 0; i < entries.length; i += 1) {
        const failure = entryCheck(entries[i], `entries[${i}]`);
        if (failure) return failure;
      }
      if (envelopeBytesOutside(record, 'entries') > TRUNK_STATE_PART_ENVELOPE_MAX_JCS_BYTES) {
        return { ok: false, code: 'trunk_schema_bad_size', field: 'entries' };
      }
      if (jcsBytes(record) > TRUNK_STATE_PART_MAX_JCS_BYTES) {
        return { ok: false, code: 'trunk_schema_bad_size', field: 'entries' };
      }
      return null;
    },
  },
  'state.end': {
    channels: isCh0,
    required: {
      syncGeneration: posInt,
      stateRevision: safeInt,
      partCount: field(isIntInRange(0, 272)),
      imageSha256: hex64,
    },
  },
  'state.applied': {
    channels: isCh0,
    required: { syncGeneration: posInt, stateRevision: safeInt, imageSha256: hex64 },
  },
  'state.active': {
    channels: isCh0,
    required: { syncGeneration: posInt, stateRevision: safeInt, imageSha256: hex64 },
  },
  'enrol.lifecycle': {
    channels: isCh0,
    required: {
      kind: field(isEnum('expiry-warning', 'step-up-required', 'step-up-cleared', 'hard-expired')),
      hardExpiresAt: iso,
    },
    optional: { daysRemaining: posInt, reason: asciiId(64) },
  },
  'instance.bind': {
    channels: isCh0,
    required: {
      instanceId: sid,
      instancePublicKey: keyEd25519,
      instanceFingerprint: fingerprint,
      bindNonce: nonce22,
      sig: sigEd25519,
    },
  },
  'instance.bound': {
    channels: isCh0,
    required: {
      instanceId: sid,
      status: field(isEnum('live', 'refused')),
      reason: asciiId(64),
      bindNonce: nonce22,
    },
    invariant: (record) => {
      const reason = record.reason as string;
      if (record.status === 'live' && reason !== '') return badFieldFull('reason');
      if (
        record.status === 'refused' &&
        !['bad-signature', 'unknown-instance', 'instance-revoked', 'record-revoked', 'instance-quota-exceeded'].includes(reason)
      ) {
        return badFieldFull('reason');
      }
      return null;
    },
  },
  'instance.revoked': {
    channels: isCh0,
    required: { instanceId: sid, revokedAt: iso, revokedBy: field(isEnum(...ACTOR)), stateRevision: safeInt },
  },
  'prop.grant': { channels: isCh0, required: { stateRevision: safeInt } },
  'prop.push': {
    channels: isCh0,
    required: {
      xferId: sid,
      fromMeshId: asciiId(64),
      fromTenantId: asciiId(64),
      fromEnrolmentRef: asciiId(36),
      resourceKind: asciiId(16),
      resourceId: asciiId(64),
      meta: boundedMeta,
    },
    optional: { instanceId: sid },
  },
  'prop.ack': {
    channels: isCh0,
    required: { xferId: sid, status: field(isEnum('accepted', 'refused')), reason: asciiId(64) },
    invariant: (record) => {
      const reason = record.reason as string;
      if (record.status === 'accepted' && reason !== '') return badFieldFull('reason');
      if (
        record.status === 'refused' &&
        !['propagation-not-allowed', 'propagation-unvalidated', 'instance-revoked', 'quota-exceeded'].includes(reason)
      ) {
        return badFieldFull('reason');
      }
      return null;
    },
  },
  'watch.start': { channels: isCh0 },
  'watch.stop': { channels: isCh0 },
  'cat.snapshot.part': {
    channels: isCh1,
    required: {
      catSeq: posInt,
      nodeId: sid,
      snapId: sid,
      part: field(isIntInRange(0, 31)),
      rows: arrayOf(1, 16, catRow),
    },
    invariant: (record) =>
      envelopeBytesOutside(record, 'rows') > TRUNK_CAT_RECORD_ENVELOPE_MAX_JCS_BYTES
        ? { ok: false, code: 'trunk_schema_bad_size', field: 'rows' }
        : null,
  },
  'cat.snapshot.end': {
    channels: isCh1,
    required: {
      catSeq: posInt,
      nodeId: sid,
      snapId: sid,
      partCount: field(isIntInRange(0, 32)),
      totalRows: field(isIntInRange(0, 512)),
      truncatedRows: safeInt,
    },
    invariant: (record) =>
      jcsBytes(record) > TRUNK_CAT_RECORD_ENVELOPE_MAX_JCS_BYTES
        ? { ok: false, code: 'trunk_schema_bad_size', field: 'totalRows' }
        : null,
  },
  'cat.delta': {
    channels: isCh1,
    required: {
      catSeq: posInt,
      nodeId: sid,
      upserts: arrayOf(0, 16, catRow),
      removes: arrayOf(0, 16, sid),
    },
    invariant: (record) => {
      const upserts = record.upserts as unknown[];
      const removes = record.removes as unknown[];
      if (upserts.length + removes.length > 16) return badFieldFull('upserts');
      return envelopeBytesOutsideArrays(record, ['upserts', 'removes']) > TRUNK_CAT_RECORD_ENVELOPE_MAX_JCS_BYTES
        ? { ok: false, code: 'trunk_schema_bad_size', field: 'upserts' }
        : null;
    },
  },
  'term.open': {
    channels: isCh2Plus,
    required: {
      sid,
      mode: field(isEnum('observe', 'control')),
      afterSeq: field(isSeqOrNull),
      receivedSegBytes: safeInt,
      cols: posInt,
      rows: posInt,
    },
    optional: { nodeId: sid },
  },
  resume: {
    channels: isCh2Plus,
    required: {
      sid,
      nodeId: sid,
      generation: posInt,
      incarnation: posInt,
      afterSeq: field(isSeqOrNull),
      receivedSegBytes: safeInt,
      epoch: field(isEpochOrNull),
      lastAckedInSeq: safeInt,
    },
    invariant: (record) =>
      record.epoch === null && record.lastAckedInSeq !== 0 ? badFieldFull('lastAckedInSeq') : null,
  },
  'term.in.sync': {
    channels: isCh2Plus,
    required: { sid, generation: posInt, incarnation: posInt, epoch: posInt, lastAckedInSeq: safeInt },
  },
  'term.in.synced': {
    channels: isCh2Plus,
    required: { sid, epoch: posInt, syncedThroughInSeq: safeInt, evicted: bool },
  },
  'term.opened': {
    channels: isCh2Plus,
    required: {
      sid,
      generation: posInt,
      incarnation: posInt,
      status: asciiId(16),
      latestSeq: safeInt,
      gap: bool,
      modePrefix: asciiId(64),
      controllerEpoch: safeInt,
      holderKind: field(isEnum('human', 'automation', 'remote', 'none')),
      size: termSize,
    },
  },
  'term.out': {
    channels: isCh2Plus,
    required: {
      sid,
      incarnation: posInt,
      firstSeq: posInt,
      lastSeq: posInt,
      seg: safeInt,
      segLast: bool,
      dataB64: field(isDataBase64(16384)),
    },
    invariant: (record) =>
      (record.lastSeq as number) < (record.firstSeq as number) ? badFieldFull('lastSeq') : null,
  },
  'term.gap': {
    channels: isCh2Plus,
    required: { fromSeq: posInt, toSeq: posInt },
    invariant: (record) => ((record.toSeq as number) <= (record.fromSeq as number) ? badFieldFull('toSeq') : null),
  },
  'term.in': {
    channels: isCh2Plus,
    required: {
      sid,
      generation: posInt,
      incarnation: posInt,
      epoch: posInt,
      inSeq: posInt,
      ackThrough: safeInt,
      origin: field(isEnum('user', 'terminal-reply')),
      dataB64: field(isDataBase64(4096)),
    },
  },
  'term.in.ack': {
    channels: isCh2Plus,
    required: { inSeq: posInt, result: field(isEnum('applied', 'refused', 'uncertain')), reason: asciiId(24) },
  },
  'term.ctl': {
    channels: isCh2Plus,
    required: { sid, generation: posInt, incarnation: posInt, action: field(isEnum('acquire', 'release')) },
    optional: { epoch: posInt },
    invariant: (record) => {
      const present = 'epoch' in record;
      if (record.action === 'release' && !present) {
        return { ok: false, code: 'trunk_schema_missing_field', field: 'epoch' };
      }
      if (record.action === 'acquire' && present) {
        return { ok: false, code: 'trunk_schema_unknown_field', field: 'epoch' };
      }
      return null;
    },
  },
  'term.ctl.state': {
    channels: isCh2Plus,
    required: { sid, state: field(isEnum('granted', 'refused-recent-human', 'refused-held', 'refused-step-up-required', 'taken-back', 'idle-released', 'lost-link', 'released')) },
    optional: { epoch: posInt, generation: posInt, incarnation: posInt },
    invariant: (record) => requirePresence(record, record.state === 'granted', ['epoch', 'generation', 'incarnation']),
  },
  'term.resize': { channels: isCh2Plus, required: { sid, cols: posInt, rows: posInt } },
  'term.stop': { channels: isCh2Plus, required: { sid, generation: posInt, incarnation: posInt } },
  'term.exit': {
    channels: isCh2Plus,
    required: { sid },
    optional: { code: safeInt, signal: asciiId(8) },
    invariant: (record) => ('code' in record || 'signal' in record ? null : { ok: false, code: 'trunk_schema_missing_field', field: 'code' }),
  },
  'term.close': { channels: isCh2Plus, required: { sid } },
  credit: {
    channels: isCh1Plus,
    required: {
      receivedThroughSeq: safeInt,
      receivedThroughBytes: safeInt,
      sendLimitSeq: safeInt,
      sendLimitBytes: safeInt,
    },
  },
  err: {
    channels: (ch) => ch >= 0,
    required: { code: errCode, retryable: bool },
    optional: { serverTime: iso },
  },
  'x-sx-watch-v2': {
    channels: isCh2Plus,
    required: {
      sid: field(value => isAscii(36)(value) && !!(value as string).trim()),
      producer: field(value => value === null || (isAscii(16)(value) && !!(value as string).trim())),
      afterCliSeq: safeInt, receivedThroughSeq: safeInt, receivedThroughBytes: safeInt,
      sendLimitSeq: safeInt, sendLimitBytes: safeInt,
    },
    invariant: record => {
      if (record.producer === null && record.afterCliSeq !== 0) return badField('afterCliSeq');
      if (Number(record.receivedThroughSeq) > Number(record.sendLimitSeq)) return badField('sendLimitSeq');
      if (Number(record.receivedThroughBytes) > Number(record.sendLimitBytes)) return badField('sendLimitBytes');
      return null;
    },
  },
  'sx.event': {
    channels: isCh2Plus,
    required: { sid, producer: asciiId(16), cliSeq: safeInt, kind: asciiId(32), payload: () => null },
    invariant: (record) => {
      if (jcsBytes(record.payload) > TRUNK_SX_EVENT_MAX_PAYLOAD_BYTES) {
        return { ok: false, code: 'trunk_schema_bad_size', field: 'payload' };
      }
      const envelope: Record<string, unknown> = { ...record };
      delete envelope.payload;
      const envelopeBytes = jcsBytes(envelope) + '"payload":'.length + 1;
      return envelopeBytes > TRUNK_SX_EVENT_MAX_ENVELOPE_BYTES
        ? { ok: false, code: 'trunk_schema_bad_size', field: 'payload' }
        : null;
    },
  },
  'sx.input': {
    channels: isCh2Plus,
    // §7.1: the cap is record-level — the whole sx.input record fits the
    // 8 192-byte bound enforced by wireGuard; text has no field margin.
    required: { sid, inputId: sxId, text: field(value => isSxLiteral(value) && !!(value as string).trim()) },
  },
  // Structured profile v2: the opaque choice selects one native answer on the workstation.
  'sx.permission': {
    channels: isCh2Plus,
    required: { sid, requestId: sxId, offerRevision: sxId, choiceId: sxId, argsDigest: hex64 },
  },
  'sx.answer': {
    channels: isCh2Plus,
    required: { sid, requestId: sxId, offerRevision: sxId, action: field(isEnum(...SX_FORM_ACTIONS)) },
    optional: { answers: arrayOf(0, 64, sxAnswer) },
    invariant: record => {
      if ((record.action === 'submit') !== ('answers' in record)) return badField('answers');
      const ids = (record.answers as Array<{ fieldId: string }> | undefined)?.map(a => a.fieldId) ?? [];
      return new Set(ids).size === ids.length ? null : badField('answers');
    },
  },
};

/**
 * §3.2 envelope admission: the checks that make wire data trustworthy
 * enough to observe its `s` — plain object, `v: 1`, a known (or x-*)
 * record type, and present safe-integer `ch`/`s`. Domain payload checks
 * run after observation and refuse with the slot already consumed.
 */
export function validateTrunkEnvelope(record: unknown): TrunkRecordValidation {
  if (!isPlainObject(record)) return { ok: false, code: 'trunk_schema_not_object' };
  if (record.v !== 1) return { ok: false, code: 'trunk_schema_bad_version', field: 'v' };
  if (typeof record.t !== 'string' || record.t === '') {
    return { ok: false, code: 'trunk_schema_bad_type', field: 't' };
  }
  if (!Object.hasOwn(RECORD_SCHEMAS, record.t) && !record.t.startsWith('x-')) {
    return { ok: false, code: 'trunk_schema_unknown_type', field: 't' };
  }
  const failure = envelopeRest(record);
  return failure ?? { ok: true };
}

// Validates one trunk record against the closed §7.2 schemas. The envelope
// { v, t, ch, s } is checked first; x-* forward-compat records pass with the
// envelope alone.
export function validateTrunkRecord(record: unknown): TrunkRecordValidation {
  if (!isPlainObject(record)) return { ok: false, code: 'trunk_schema_not_object' };
  if (record.v !== 1) return { ok: false, code: 'trunk_schema_bad_version', field: 'v' };
  if (typeof record.t !== 'string' || record.t === '') {
    return { ok: false, code: 'trunk_schema_bad_type', field: 't' };
  }
  const schema = Object.hasOwn(RECORD_SCHEMAS, record.t) ? RECORD_SCHEMAS[record.t] : undefined;
  if (!schema) {
    if (record.t.startsWith('x-')) {
      const envelopeFailure = envelopeRest(record);
      if (envelopeFailure) return envelopeFailure;
      return wireGuard(record);
    }
    return { ok: false, code: 'trunk_schema_unknown_type', field: 't' };
  }
  const envelopeFailure = envelopeRest(record);
  if (envelopeFailure) return envelopeFailure;
  if (!schema.channels(record.ch as number)) {
    return { ok: false, code: 'trunk_schema_bad_channel', field: 'ch' };
  }
  const body: Record<string, unknown> = { ...record };
  delete body.v;
  delete body.t;
  delete body.ch;
  delete body.s;
  const failure = objectOf(schema.required ?? {}, schema.optional ?? {})(body, '');
  if (failure) return failure;
  if (schema.invariant) {
    const invariantFailure = schema.invariant(record);
    if (invariantFailure) return invariantFailure;
  }
  return wireGuard(record);
}

// §7.1: the per-type encoded byte guard runs in every validate-before-apply
// path (staging, handshake verifier, builders), so a schema-valid record
// can never exceed the wire bound the codec enforces.
function wireGuard(record: Record<string, unknown>): TrunkRecordValidation {
  const cap = trunkRecordMaxEncodedBytes(record.t as string);
  return jcsBytes(record) > cap ? { ok: false, code: 'trunk_schema_bad_size', field: 't' } : { ok: true };
}

// ch/s envelope rest: ch is a nonnegative safe integer channel and s a
// nonnegative safe-integer link sequence, each scoped per hop (§7.1).
function envelopeRest(record: Record<string, unknown>): TrunkRecordValidation | null {
  if (!('ch' in record)) return { ok: false, code: 'trunk_schema_missing_field', field: 'ch' };
  if (!('s' in record)) return { ok: false, code: 'trunk_schema_missing_field', field: 's' };
  if (!isSafeInt(record.ch)) return { ok: false, code: 'trunk_schema_bad_channel', field: 'ch' };
  if (!isSafeInt(record.s)) return { ok: false, code: 'trunk_schema_bad_sequence', field: 's' };
  return null;
}
