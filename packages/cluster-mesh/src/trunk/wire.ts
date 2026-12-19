// Trunk protocol v1 wire framing (SPEC_EVOL_REMOTE_FASTLANE.md §7.1):
// one record per binary WebSocket message — a 4-byte big-endian length
// prefix followed by the JCS (RFC 8785) bytes of one JSON object.
// TRUNK_RECORD_MAX_BYTES counts encoded JCS bytes before the prefix.
// Per-type caps keep every day-1 record except term.out within 8192
// encoded bytes; term.out and the step-2 sx.event may grow to the full
// 32768-byte trunk bound. Oversize, truncated, non-canonical and
// non-object frames are refused before application.
import { jcsCanonicalize } from '../sessions/relay-wire.js';

export const TRUNK_FRAME_PREFIX_BYTES = 4;
export const TRUNK_RECORD_MAX_BYTES = 32768;
export const TRUNK_DAY1_RECORD_MAX_BYTES = 8192;
export const TRUNK_CATALOGUE_RECORD_MAX_BYTES = TRUNK_DAY1_RECORD_MAX_BYTES;
export const TRUNK_TERM_OUT_MAX_RAW_BYTES = 16384;
export const TRUNK_TERM_OUT_MAX_DATA_B64_CHARS = 21848;
export const TRUNK_TERM_IN_MAX_RAW_BYTES = 4096;
export const TRUNK_SX_DECISIONS = Object.freeze(['allow-once', 'allow-always', 'deny'] as const);

export type TrunkWireErrorCode =
  | 'trunk_frame_truncated'
  | 'trunk_frame_oversize'
  | 'trunk_frame_malformed'
  | 'trunk_frame_not_canonical'
  | 'trunk_frame_trailing_bytes'
  | 'trunk_payload_not_object'
  | 'trunk_record_oversize'
  | 'trunk_payload_oversize'
  | 'trunk_payload_invalid';

export class TrunkWireError extends Error {
  readonly code: TrunkWireErrorCode;
  readonly limit: number;
  constructor(code: TrunkWireErrorCode, reason: string, limit = 0) {
    super(`${code}: ${reason}`);
    this.name = 'TrunkWireError';
    this.code = code;
    this.limit = limit;
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function trunkRecordMaxEncodedBytes(type: string): number {
  // §7.1: term.out carries up to 16384 raw bytes (21848 base64 characters
  // plus an envelope of at most 512 bytes) and §7.6 caps sx.event at 24576
  // serialized payload bytes plus a 512-byte envelope; every other day-1
  // record fits in 8192 encoded bytes. Unknown and x-* types default to the
  // day-1 bound.
  return type === 'term.out' || type === 'sx.event' ? TRUNK_RECORD_MAX_BYTES : TRUNK_DAY1_RECORD_MAX_BYTES;
}

const B64_BODY = /^[A-Za-z0-9+/]*$/;

// Raw byte count of a standard padded base64 payload; refuses invalid
// alphabet, misaligned length, wrong padding and '=' inside the body.
function base64RawByteLength(value: string): number {
  if (typeof value !== 'string' || value.length % 4 !== 0) {
    throw new TrunkWireError('trunk_payload_invalid', 'dataB64 must be padded base64 aligned to 4 characters');
  }
  let pads = 0;
  if (value.endsWith('==')) pads = 2;
  else if (value.endsWith('=')) pads = 1;
  const body = pads === 0 ? value : value.slice(0, -pads);
  if (pads === 3 || !B64_BODY.test(body) || body.includes('=')) {
    throw new TrunkWireError('trunk_payload_invalid', 'dataB64 is not valid padded base64');
  }
  return (value.length / 4) * 3 - pads;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// An ambiguous answer must never cross even a framing-only adapter.
function checkPermissionDecision(record: Record<string, unknown>): void {
  if (record.t === 'sx.permission' && !TRUNK_SX_DECISIONS.some(choice => choice === record.decision)) {
    throw new TrunkWireError('trunk_payload_invalid', 'invalid sx.permission decision');
  }
}

// Canonical JCS bytes of one record, enforcing the frame and per-type
// encoded caps and the raw dataB64 payload caps of term.out and term.in.
export function trunkRecordJcsBytes(record: unknown): Uint8Array {
  if (!isPlainObject(record)) {
    throw new TrunkWireError('trunk_payload_not_object', 'a trunk frame carries exactly one JSON object');
  }
  const bytes = encoder.encode(jcsCanonicalize(record));
  const type = typeof record.t === 'string' ? record.t : '';
  const cap = trunkRecordMaxEncodedBytes(type);
  if (bytes.length < 1) {
    throw new TrunkWireError('trunk_frame_malformed', 'a trunk frame carries at least one encoded byte');
  }
  if (bytes.length > cap) {
    throw new TrunkWireError('trunk_record_oversize', `record of type ${type || '<missing>'} encodes to ${bytes.length} bytes`, cap);
  }
  if (type === 'term.out' || type === 'term.in') {
    const rawLimit = type === 'term.out' ? TRUNK_TERM_OUT_MAX_RAW_BYTES : TRUNK_TERM_IN_MAX_RAW_BYTES;
    const rawBytes = base64RawByteLength(record.dataB64 as string);
    if (rawBytes > rawLimit) {
      throw new TrunkWireError('trunk_payload_oversize', `${type} dataB64 decodes to ${rawBytes} raw bytes`, rawLimit);
    }
  }
  return bytes;
}

export function encodeTrunkFrame(record: unknown): Uint8Array {
  const bytes = trunkRecordJcsBytes(record);
  if (isPlainObject(record)) checkPermissionDecision(record);
  const frame = new Uint8Array(TRUNK_FRAME_PREFIX_BYTES + bytes.length);
  new DataView(frame.buffer).setUint32(0, bytes.length);
  frame.set(bytes, TRUNK_FRAME_PREFIX_BYTES);
  return frame;
}

export function decodeTrunkFrame(buffer: Uint8Array): Record<string, unknown> {
  if (!(buffer instanceof Uint8Array) || buffer.length < TRUNK_FRAME_PREFIX_BYTES) {
    throw new TrunkWireError('trunk_frame_truncated', 'trunk frame shorter than the 4-byte length prefix');
  }
  const length = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength).getUint32(0);
  if (length < 1) {
    throw new TrunkWireError('trunk_frame_malformed', 'trunk frame declares an empty payload');
  }
  if (length > TRUNK_RECORD_MAX_BYTES) {
    throw new TrunkWireError('trunk_frame_oversize', `trunk frame declares ${length} bytes`, TRUNK_RECORD_MAX_BYTES);
  }
  if (buffer.length < TRUNK_FRAME_PREFIX_BYTES + length) {
    throw new TrunkWireError('trunk_frame_truncated', `trunk frame declares ${length} bytes but carries ${buffer.length - TRUNK_FRAME_PREFIX_BYTES}`);
  }
  if (buffer.length > TRUNK_FRAME_PREFIX_BYTES + length) {
    throw new TrunkWireError('trunk_frame_trailing_bytes', 'a trunk WebSocket message carries exactly one framed record');
  }
  const payload = buffer.subarray(TRUNK_FRAME_PREFIX_BYTES, TRUNK_FRAME_PREFIX_BYTES + length);
  let record: unknown;
  try {
    record = JSON.parse(decoder.decode(payload));
  } catch {
    throw new TrunkWireError('trunk_frame_malformed', 'trunk frame payload is not valid JSON');
  }
  if (!isPlainObject(record)) {
    throw new TrunkWireError('trunk_payload_not_object', 'a trunk frame carries exactly one JSON object');
  }
  // The wire carries JCS bytes: unsorted keys, insignificant whitespace and
  // duplicate keys all differ from the canonical re-encoding and are refused.
  const canonical = encoder.encode(jcsCanonicalize(record));
  if (canonical.length !== length || !canonical.every((byte, index) => byte === payload[index])) {
    throw new TrunkWireError('trunk_frame_not_canonical', 'trunk frame payload is not JCS-canonical');
  }
  // Re-apply the per-type encoded and raw payload caps on decode.
  checkPermissionDecision(record);
  const type = typeof record.t === 'string' ? record.t : '';
  if (length > trunkRecordMaxEncodedBytes(type)) {
    throw new TrunkWireError('trunk_record_oversize', `record of type ${type || '<missing>'} exceeds its encoded cap`, trunkRecordMaxEncodedBytes(type));
  }
  if (type === 'term.out' || type === 'term.in') {
    const rawLimit = type === 'term.out' ? TRUNK_TERM_OUT_MAX_RAW_BYTES : TRUNK_TERM_IN_MAX_RAW_BYTES;
    const rawBytes = base64RawByteLength(record.dataB64 as string);
    if (rawBytes > rawLimit) {
      throw new TrunkWireError('trunk_payload_oversize', `${type} dataB64 decodes to ${rawBytes} raw bytes`, rawLimit);
    }
  }
  return record;
}
