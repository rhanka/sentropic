/**
 * RFC 8785 canonical JSON and the trunk binary frame: a 4-byte big-endian
 * length followed by the canonical record. A value the codec cannot
 * canonicalize is a refusal, never a silent repair, because both peers must
 * derive the same bytes from the same record.
 */

/** Trunk record envelope ceiling. */
export const TRUNK_RECORD_MAX_BYTES = 32_768;

/** Catalogue records are bounded tighter than terminal segments. */
export const CATALOGUE_RECORD_MAX_BYTES = 8_192;

const LENGTH_BYTES = 4;
const utf8 = new TextEncoder();

function refuse(reason: string): never {
  throw new TypeError('canonical JSON: ' + reason);
}

/** ECMAScript shortest round-trip form is the number format RFC 8785 requires. */
function numberText(value: number): string {
  if (!Number.isFinite(value)) refuse('a number must be finite');
  return String(value);
}

function encode(value: unknown, out: string[]): void {
  if (value === null) {
    out.push('null');
    return;
  }
  switch (typeof value) {
    case 'boolean':
      out.push(value ? 'true' : 'false');
      return;
    case 'string':
      out.push(JSON.stringify(value));
      return;
    case 'number':
      out.push(numberText(value));
      return;
    case 'object':
      break;
    default:
      refuse(typeof value + ' has no canonical form');
  }
  if (Array.isArray(value)) {
    out.push('[');
    for (const [index, item] of value.entries()) {
      if (index > 0) out.push(',');
      encode(item, out);
    }
    out.push(']');
    return;
  }
  if (value instanceof Date) refuse('a Date has no canonical form');
  const source = value as Record<string, unknown>;
  // RFC 8785 sorts by UTF-16 code units, which is the default string order.
  const keys = Object.keys(source).filter((key) => source[key] !== undefined).sort();
  out.push('{');
  keys.forEach((key, index) => {
    if (index > 0) out.push(',');
    encode(key, out);
    out.push(':');
    encode(source[key], out);
  });
  out.push('}');
}

export function canonicalBytes(value: unknown): Uint8Array {
  const out: string[] = [];
  encode(value, out);
  return utf8.encode(out.join(''));
}

export function encodeRecord(record: unknown, max = CATALOGUE_RECORD_MAX_BYTES): Buffer {
  const body = canonicalBytes(record);
  if (body.length < 1 || body.length > max) throw new RangeError('trunk record is outside its byte budget');
  const frame = Buffer.allocUnsafe(LENGTH_BYTES + body.length);
  frame.writeUInt32BE(body.length, 0);
  frame.set(body, LENGTH_BYTES);
  return frame;
}

/** The exact wire length of one record body, as the catalogue cap counts it. */
export function recordLength(record: unknown): number {
  return canonicalBytes(record).length;
}

/**
 * Splits a byte stream into whole records. A declared length above the ceiling
 * is a framing error, because the stream cannot be resynchronized after it.
 */
export class FrameDecoder {
  #pending = Buffer.alloc(0);

  push(
    chunk: Uint8Array, max = TRUNK_RECORD_MAX_BYTES,
    accept?: (record: Record<string, unknown>, bytes: Buffer) => boolean,
  ): Record<string, unknown>[] {
    this.#pending = this.#pending.length ? Buffer.concat([this.#pending, chunk]) : Buffer.from(chunk);
    const records: Record<string, unknown>[] = [];
    while (this.#pending.length >= LENGTH_BYTES) {
      const length = this.#pending.readUInt32BE(0);
      if (length < 1 || length > max) throw new RangeError('trunk record is outside its byte budget');
      if (this.#pending.length < LENGTH_BYTES + length) break;
      const body = this.#pending.subarray(LENGTH_BYTES, LENGTH_BYTES + length);
      this.#pending = this.#pending.subarray(LENGTH_BYTES + length);
      let record: unknown;
      try {
        record = JSON.parse(body.toString('utf8'));
      } catch {
        throw new SyntaxError('trunk record is not JSON');
      }
      if (record === null || typeof record !== 'object' || Array.isArray(record)) {
        throw new SyntaxError('trunk record is not an object');
      }
      const frame = record as Record<string, unknown>;
      if (accept && !accept(frame, body)) throw new SyntaxError('invalid trunk record');
      records.push(frame);
    }
    return records;
  }
}

/**
 * Monotonic per-hop sequence. Every record on the link consumes exactly one
 * number regardless of channel, so a reordered or replayed record fails.
 */
export class LinkSequence {
  #last = 0;

  get last(): number {
    return this.#last;
  }

  /** Reserves the next number for an outbound record. */
  reserve(): number {
    return ++this.#last;
  }

  /** Accepts an inbound record only when it is the next number on this hop. */
  accept(record: unknown): boolean {
    if (record === null || typeof record !== 'object') return false;
    const { v, t, ch, s } = record as Record<string, unknown>;
    if (v !== 1 || typeof t !== 'string' || t === '') return false;
    if (!Number.isSafeInteger(ch) || (ch as number) < 0) return false;
    if (!Number.isSafeInteger(s) || (s as number) !== this.#last + 1) return false;
    this.#last = s as number;
    return true;
  }
}
