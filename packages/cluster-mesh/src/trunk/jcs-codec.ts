// WET-2.2 trunk protocol v1 — RFC 8785 (JCS) canonical JSON plus the two wire
// framings of SPEC_EVOL_REMOTE_FASTLANE.md §7.1: 4-byte big-endian length
// prefix + canonical JSON bytes on the trunk hop, one canonical JSON text
// record per WebSocket message on the browser hop.
//
// Size guards are enforced on the encoded bytes, before any semantic schema
// check (§7.7 Suite 1), and the trunk prefix is excluded from every counter.
import { createHash } from 'node:crypto';

export const TRUNK_PROTOCOL_VERSION = 1 as const;
export const TRUNK_RECORD_MAX_BYTES = 32_768 as const;
export const TRUNK_CATALOGUE_RECORD_MAX_BYTES = 8_192 as const;
export const TRUNK_SNAPSHOT_MAX_BYTES = 262_144 as const;
export const TRUNK_TERMINAL_CHUNK_MAX_BYTES = 16_384 as const;
export const TRUNK_TERMINAL_INPUT_MAX_BYTES = 4_096 as const;
export const TRUNK_SX_PAYLOAD_MAX_BYTES = 24_576 as const;
export const TRUNK_SX_ENVELOPE_MAX_BYTES = 512;
export const TRUNK_BINARY_FRAME_PREFIX_BYTES = 4;

/** `term.out` is the only record admitted above the 8 192-byte day-1 guard (§7.1). */
export const TRUNK_DAY1_EXEMPT_RECORD_TYPES: readonly string[] = ['term.out', 'sx.event'];
export const TRUNK_CATALOGUE_RECORD_TYPES: readonly string[] = ['cat.snapshot.part', 'cat.snapshot.end', 'cat.delta'];
/** Step 2 structured channel; the payload cap is measured on its JCS bytes. */
export const TRUNK_SX_RECORD_TYPES: readonly string[] = ['sx.event'];
/** Removed by §7.2: a logical snapshot is a sequence, never one monolithic record. */
export const TRUNK_REFUSED_RECORD_TYPES: readonly string[] = ['cat.snapshot'];

const CATALOGUE_SEQ_KEYS = ['catSeq', 'nodeId', 'snapId', 'part'] as const;

export type JcsJson = null | boolean | number | string | readonly JcsJson[] | { readonly [key: string]: JcsJson };

export class TrunkCodecError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'TrunkCodecError';
    this.code = code;
  }
}

/**
 * RFC 8785 §3.2.2.3: sort object members by the UTF-16 code units of their
 * names; JCS runs on UTF-16 code unit order, which the default sort provides.
 */
function canonicalize(value: unknown, depth: number): string {
  if (depth > 64) throw new TrunkCodecError('jcs-too-deep', 'canonical JSON nesting exceeds 64 levels');
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number': {
      if (!Number.isFinite(value)) throw new TrunkCodecError('jcs-non-finite', 'NaN and Infinity are not JSON numbers');
      return JSON.stringify(value);
    }
    case 'string':
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) {
        return `[${value.map((entry) => canonicalize(entry, depth + 1)).join(',')}]`;
      }
      const record = value as Record<string, unknown>;
      const members = Object.keys(record)
        .filter((key) => record[key] !== undefined)
        .sort();
      const body = members.map((key) => `${JSON.stringify(key)}:${canonicalize(record[key], depth + 1)}`);
      return `{${body.join(',')}}`;
    }
    default:
      throw new TrunkCodecError('jcs-unsupported', `unsupported JSON value type ${typeof value}`);
  }
}

/** Canonical JSON text (UTF-16 member order, no insignificant whitespace). */
export function canonicalJcs(value: unknown): string {
  return canonicalize(value, 0);
}

export function canonicalJcsBytes(value: unknown): Uint8Array {
  return new TextEncoder().encode(canonicalJcs(value));
}

/** Encoded byte length of a value's canonical JSON form, without materialising it. */
export function jcsByteLength(value: unknown): number {
  return canonicalJcsBytes(value).byteLength;
}

/** Structural equality of two values' canonical forms. */
export function jcsEqual(left: unknown, right: unknown): boolean {
  try {
    return canonicalJcs(left) === canonicalJcs(right);
  } catch {
    return false;
  }
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export interface TrunkWireRecord {
  readonly v: typeof TRUNK_PROTOCOL_VERSION;
  readonly t: string;
  readonly ch: number;
  readonly s: number;
  readonly [field: string]: unknown;
}

function readRecordBytes(raw: Uint8Array, label: string): Record<string, unknown> {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    throw new TrunkCodecError('record-not-utf8', `${label} bytes are not valid UTF-8`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new TrunkCodecError('record-not-json', `${label} bytes are not a JSON object`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TrunkCodecError('record-not-json', `${label} bytes must hold one JSON object`);
  }
  return parsed as Record<string, unknown>;
}

/** Envelope check shared by both hops: `{ v: 1, t, ch, s }` (§7.1). */
export function assertTrunkRecordEnvelope(record: unknown): asserts record is TrunkWireRecord {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    throw new TrunkCodecError('record-not-object', 'a trunk record is one JSON object');
  }
  const candidate = record as Record<string, unknown>;
  if (candidate.v !== TRUNK_PROTOCOL_VERSION) {
    throw new TrunkCodecError('unsupported-version', `record v must be ${TRUNK_PROTOCOL_VERSION}`);
  }
  if (typeof candidate.t !== 'string' || candidate.t.length === 0) {
    throw new TrunkCodecError('missing-record-type', 'record t must be a non-empty string');
  }
  if (!Number.isInteger(candidate.ch) || (candidate.ch as number) < 0) {
    throw new TrunkCodecError('invalid-channel', 'record ch must be a non-negative integer');
  }
  if (!Number.isSafeInteger(candidate.s) || (candidate.s as number) < 0) {
    throw new TrunkCodecError('invalid-link-sequence', 'record s must be a non-negative safe integer');
  }
  if (TRUNK_REFUSED_RECORD_TYPES.includes(candidate.t)) {
    throw new TrunkCodecError('legacy-record-refused', `record type ${candidate.t} is not a trunk protocol v1 record`);
  }
}

/** Step 2 adapter rule (§7.6): a larger payload is truncated to the bound, with an explicit marker. */
export function truncateSxPayload(payload: unknown): { readonly payload: string; readonly truncated: boolean } {
  const text = typeof payload === 'string' ? payload : canonicalJcs(payload ?? null);
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= TRUNK_SX_PAYLOAD_MAX_BYTES) return { payload: text, truncated: false };
  return { payload: truncateUtf8WholeScalar(text, TRUNK_SX_PAYLOAD_MAX_BYTES), truncated: true };
}

/**
 * Empty `sx.event` envelope as a JCS string of at least 512 bytes, used to
 * prove the stated `payload + 512` envelope bound. Keys are pinned by the
 * record table; values are only lifecycle scalars and identifiers.
 */
export function sxEventEnvelopeFixture(payload: string): TrunkWireRecord {
  return {
    v: TRUNK_PROTOCOL_VERSION,
    t: 'sx.event',
    ch: 2,
    s: 1,
    sid: 'sid-00000000000000000000000000001',
    producer: 'h2a',
    cliSeq: Number.MAX_SAFE_INTEGER,
    truncated: false,
    payload,
  };
}

/**
 * Record-size guard on encoded bytes, applied before semantic schema checks.
 * Order: form (UTF-8 JSON object), then record type, then byte caps.
 */
export function assertTrunkRecordSize(record: unknown, encodedBytes: number): void {
  if (!Number.isSafeInteger(encodedBytes) || encodedBytes < 0) {
    throw new TrunkCodecError('invalid-record-size', 'encoded byte count must be a non-negative safe integer');
  }
  const isObject = record !== null && typeof record === 'object' && !Array.isArray(record);
  const type = isObject ? (record as Record<string, unknown>).t : undefined;
  if (typeof type === 'string' && TRUNK_REFUSED_RECORD_TYPES.includes(type)) {
    throw new TrunkCodecError('legacy-record-refused', `record type ${type} is not a trunk protocol v1 record`);
  }
  if (encodedBytes > TRUNK_RECORD_MAX_BYTES) {
    throw new TrunkCodecError(
      'record-oversize',
      `encoded record is ${encodedBytes} bytes, above TRUNK_RECORD_MAX_BYTES ${TRUNK_RECORD_MAX_BYTES}`,
    );
  }
  const exempt = typeof type === 'string' && TRUNK_DAY1_EXEMPT_RECORD_TYPES.includes(type);
  if (!exempt && encodedBytes > TRUNK_CATALOGUE_RECORD_MAX_BYTES) {
    throw new TrunkCodecError(
      'record-oversize',
      `encoded ${String(type ?? 'untyped')} record is ${encodedBytes} bytes, above the 8 192-byte day-1 record guard`,
    );
  }
  if (typeof type === 'string' && TRUNK_SX_RECORD_TYPES.includes(type)) {
    const payload = (record as Record<string, unknown>).payload;
    // `payload` is the JCS-serialized payload, so the record's own string form is measured
    // rather than a re-escaped copy of it; the bound is on the serialized bytes (§7.6).
    const payloadBytes = typeof payload === 'string' ? payload : jcsByteLength(payload === undefined ? null : payload);
    if (payloadBytes.length > TRUNK_SX_PAYLOAD_MAX_BYTES) {
      throw new TrunkCodecError(
        'sx-payload-oversize',
        `sx.event payload is ${payloadBytes.length} JCS bytes, above TRUNK_SX_PAYLOAD_MAX_BYTES ${TRUNK_SX_PAYLOAD_MAX_BYTES}`,
      );
    }
  }
}

export function encodeTrunkBinaryFrame(record: TrunkWireRecord): Uint8Array {
  const body = canonicalJcsBytes(record);
  assertTrunkRecordSize(record, body.byteLength);
  assertTrunkRecordEnvelope(record);
  const frame = new Uint8Array(TRUNK_BINARY_FRAME_PREFIX_BYTES + body.byteLength);
  const view = new DataView(frame.buffer, frame.byteOffset, TRUNK_BINARY_FRAME_PREFIX_BYTES);
  view.setUint32(0, body.byteLength, false);
  frame.set(body, TRUNK_BINARY_FRAME_PREFIX_BYTES);
  return frame;
}

export function decodeTrunkBinaryFrame(frame: Uint8Array): TrunkWireRecord {
  if (!(frame instanceof Uint8Array) || frame.byteLength < TRUNK_BINARY_FRAME_PREFIX_BYTES) {
    throw new TrunkCodecError('frame-truncated', 'a trunk binary frame starts with a 4-byte big-endian length');
  }
  const declared = new DataView(frame.buffer, frame.byteOffset, TRUNK_BINARY_FRAME_PREFIX_BYTES).getUint32(0, false);
  const body = frame.subarray(TRUNK_BINARY_FRAME_PREFIX_BYTES);
  if (declared !== body.byteLength) {
    throw new TrunkCodecError('frame-length-mismatch', `prefix declares ${declared} bytes but the frame carries ${body.byteLength}`);
  }
  if (declared > TRUNK_RECORD_MAX_BYTES) {
    throw new TrunkCodecError('record-oversize', `declared record is ${declared} bytes, above TRUNK_RECORD_MAX_BYTES`);
  }
  const record = readRecordBytes(body, 'trunk frame');
  assertTrunkRecordSize(record, declared);
  assertTrunkRecordEnvelope(record);
  return record as TrunkWireRecord;
}

export type BrowserWireRecord = TrunkWireRecord;

/** Browser hop: one canonical JSON text record per message; the browser omits trunk-only types (§7.1). */
export function encodeBrowserJsonFrame(record: BrowserWireRecord): string {
  const text = canonicalJcs(record);
  assertTrunkRecordSize(record, new TextEncoder().encode(text).byteLength);
  assertTrunkRecordEnvelope(record);
  return text;
}

export function decodeBrowserJsonFrame(text: string): BrowserWireRecord {
  if (typeof text !== 'string') throw new TrunkCodecError('record-not-json', 'browser hop accepts text messages only');
  const encoded = new TextEncoder().encode(text);
  if (encoded.byteLength > TRUNK_RECORD_MAX_BYTES) {
    throw new TrunkCodecError('record-oversize', `browser record is ${encoded.byteLength} bytes, above TRUNK_RECORD_MAX_BYTES`);
  }
  const record = readRecordBytes(encoded, 'browser record');
  assertTrunkRecordSize(record, encoded.byteLength);
  assertTrunkRecordEnvelope(record);
  return record as BrowserWireRecord;
}

/** Longest whole-scalar UTF-8 prefix within `maxBytes`, used by catalogue labels and `sx` payloads. */
export function truncateUtf8WholeScalar(text: string, maxBytes: number): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let end = maxBytes;
  while (end > 0) {
    try {
      return decoder.decode(bytes.subarray(0, end));
    } catch {
      end -= 1;
    }
  }
  return '';
}

/** Catalogue ordering helper: ascending ASCII byte order of `sid`. */
export function compareAsciiBytes(left: string, right: string): number {
  const a = new TextEncoder().encode(left);
  const b = new TextEncoder().encode(right);
  const shared = Math.min(a.byteLength, b.byteLength);
  for (let i = 0; i < shared; i += 1) {
    if (a[i] !== b[i]) return (a[i] as number) < (b[i] as number) ? -1 : 1;
  }
  return a.byteLength - b.byteLength;
}

export function isCatalogueRecord(record: unknown): boolean {
  const type = record !== null && typeof record === 'object' ? (record as Record<string, unknown>).t : undefined;
  return typeof type === 'string' && TRUNK_CATALOGUE_RECORD_TYPES.includes(type);
}

export function catalogueRecordKeys(record: Record<string, unknown>): readonly string[] {
  return CATALOGUE_SEQ_KEYS.filter((key) => record[key] !== undefined);
}
