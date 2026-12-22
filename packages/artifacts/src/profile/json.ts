import { createHash } from 'node:crypto';
import type { JsonValue } from '../contracts.js';
import { ArtifactProfileInputError } from './contracts.js';
import { SERVER_MAX_TOTAL_BYTES } from '../server/publication-limits.js';

/** Reject before UTF-8 conversion can replace an unpaired code unit. */
export function assertWellFormed(value: string): void {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) throw new ArtifactProfileInputError();
    } else if (code >= 0xdc00 && code <= 0xdfff) throw new ArtifactProfileInputError();
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

/**
 * Bytes this module made: the only typed arrays accepted in arguments. A caller sends `text` or a
 * list of integers; its own typed array stays refused, like any other value that is not plain JSON.
 */
const packageBytes = new WeakSet<object>();
export function isPackageBytes(value: unknown): value is Uint8Array {
  return typeof value === 'object' && value !== null && packageBytes.has(value);
}
function own(bytes: Uint8Array): Uint8Array {
  packageBytes.add(bytes);
  return bytes;
}
export function utf8Bytes(text: string): Uint8Array {
  return own(new TextEncoder().encode(text));
}
/** Decoded size of a file entry that the publication schema accepted. */
export function contentSize(file: Record<string, unknown>): number {
  return Object.hasOwn(file, 'text') ? Buffer.byteLength(file.text as string, 'utf8') : (file.bytes as Uint8Array).byteLength;
}
/**
 * Undefined unless every entry is an integer from 0 to 255: the ordinary copy then refuses it as before.
 * A list longer than any release is refused before the memory for it is reserved.
 */
function packBytes(list: readonly unknown[]): Uint8Array | undefined {
  if (list.length > SERVER_MAX_TOTAL_BYTES) throw new ArtifactProfileInputError();
  const bytes = new Uint8Array(list.length);
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    if (typeof entry !== 'number' || (entry & 0xff) !== entry) return undefined;
    bytes[i] = entry;
  }
  return own(bytes);
}

/**
 * Where a copy stands on the way to `files[].bytes` of a publication; bytes exist nowhere else in arguments.
 * `digest` is not a place of the caller: it accepts the bytes of the package at any depth, only to hash them.
 */
export type ContentPlace = 'arguments' | 'files' | 'file' | 'bytes' | 'digest';
function placeOf(parent: ContentPlace | undefined, key: string): ContentPlace | undefined {
  if (parent === 'digest') return parent;
  if (parent === 'arguments' && key === 'files') return 'files';
  return parent === 'file' && key === 'bytes' ? 'bytes' : undefined;
}

/**
 * An owned JSON snapshot, refusing non-JSON, accessors and cyclic inputs. At `files[].bytes` the
 * snapshot holds a `Uint8Array` of its own: a later write to the input never reaches the copy.
 */
export function copyJson(value: unknown, place?: ContentPlace, ancestors = new Set<object>()): JsonValue {
  if (typeof value === 'string') { assertWellFormed(value); return value; }
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'object' || value === null || ancestors.has(value)) throw new ArtifactProfileInputError();
  if (place === 'bytes') {
    const bytes = isPackageBytes(value) ? own(new Uint8Array(value)) : Array.isArray(value) ? packBytes(value) : undefined;
    if (bytes) return bytes as unknown as JsonValue;
  }
  if (place === 'digest' && isPackageBytes(value)) return value as unknown as JsonValue;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const entryPlace = place === 'files' ? 'file' : place === 'digest' ? place : undefined;
      return Array.from(value, (entry) => copyJson(entry, entryPlace, ancestors));
    }
    if (!isRecord(value) || Object.getOwnPropertySymbols(value).length) throw new ArtifactProfileInputError();
    const out: Record<string, JsonValue> = {};
    for (const key of Object.keys(value)) {
      assertWellFormed(key);
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!;
      if (!('value' in descriptor)) throw new ArtifactProfileInputError();
      Object.defineProperty(out, key, { value: copyJson(descriptor.value, placeOf(place, key), ancestors), enumerable: true,
        writable: true, configurable: true });
    }
    return out;
  } finally { ancestors.delete(value); }
}

/** Bytes are left as they are: `Object.freeze` refuses a typed array that holds elements. */
export function freezeDeep<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !ArrayBuffer.isView(value)) {
    for (const child of Object.values(value)) freezeDeep(child);
    Object.freeze(value);
  }
  return value;
}

const PIECE = 64 * 1024;
/** Decimal digits of each byte, so that the loop below allocates nothing for each byte. */
const DIGITS = Array.from({ length: 256 }, (_, byte) => Uint8Array.from(String(byte), (digit) => digit.charCodeAt(0)));

/**
 * Command/profile codec: objects sort recursively, arrays retain order, and bytes are written as the
 * list of integers they stand for. The hash is fed in pieces, so no string holds the whole value.
 * `value` must be a copy this package owns.
 */
export function ownedDigest(value: unknown): string {
  const hash = createHash('sha256');
  let text = '';
  const flush = (): void => { hash.update(text, 'utf8'); text = ''; };
  const write = (part: string): void => { text += part; if (text.length >= PIECE) flush(); };
  const writeBytes = (bytes: Uint8Array): void => {
    flush();
    const piece = Buffer.allocUnsafe(PIECE);
    let used = 0;
    for (let i = 0; i < bytes.length; i++) {
      if (used > PIECE - 4) { hash.update(piece.subarray(0, used)); used = 0; }
      if (i > 0) piece[used++] = 0x2c;
      const digits = DIGITS[bytes[i]];
      for (let d = 0; d < digits.length; d++) piece[used++] = digits[d];
    }
    hash.update(piece.subarray(0, used));
  };
  const visit = (entry: JsonValue): void => {
    if (isPackageBytes(entry)) { write('['); writeBytes(entry); write(']'); return; }
    if (Array.isArray(entry)) {
      write('[');
      entry.forEach((child, i) => { if (i > 0) write(','); visit(child); });
      write(']');
    } else if (entry !== null && typeof entry === 'object') {
      write('{');
      Object.keys(entry).sort().forEach((key, i) => { write(`${i > 0 ? ',' : ''}${JSON.stringify(key)}:`); visit(entry[key]!); });
      write('}');
    } else write(JSON.stringify(entry));
  };
  visit(value as JsonValue);
  flush();
  return hash.digest('hex');
}
/** Digest of any plain JSON value, or of a command: its bytes count as the list of integers they stand for. */
export function orderedDigest(value: unknown): string {
  return ownedDigest(copyJson(value, 'digest'));
}
