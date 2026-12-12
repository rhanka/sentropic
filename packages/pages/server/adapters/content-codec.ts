/**
 * M4 — incremental content decoding (design r2 §4.6, 192 MiB rule).
 *
 * The MCP ingestion path receives content in tokenizer-sized chunks that split
 * wherever the parser decides, so the decoders here must be correct at every
 * boundary while never accumulating the payload:
 *
 * - base64 keeps only the incomplete final quantum (at most three characters)
 *   between chunks, decodes each full quantum group as it arrives, and rejects
 *   characters or padding that are not valid at that position instead of
 *   silently truncating the way a lenient whole-string decode would;
 * - UTF-8 keeps at most one dangling high surrogate, so a code point split
 *   across parser chunks is encoded once, whole, and an unpaired surrogate is
 *   an error rather than a replacement character.
 *
 * Both decoders hand the caller bounded output per `write`; nothing here holds
 * a document.
 */

/** The incomplete-quantum decoder surface: `pendingLength` is its whole state. */
export type Base64Decoder = {
  write(chunk: string): Uint8Array;
  end(): Uint8Array;
  readonly pendingLength: number;
};

/** The dangling-surrogate encoder surface: `pendingLength` is its whole state. */
export type Utf8Encoder = {
  write(chunk: string): Uint8Array;
  end(): Uint8Array;
  readonly pendingLength: number;
};

const BASE64_GROUP = /^[A-Za-z0-9+/]{4}$/;
const BASE64_TAIL = /^[A-Za-z0-9+/]{2}={2}$|^[A-Za-z0-9+/]{3}=$/;
const SURROGATE_HIGH = /^[\ud800-\udbff]$/;
const SURROGATE_LOW = /^[\udc00-\udfff]$/;

const invalid = (detail: string): never => {
  throw new Error(`content is not valid base64: ${detail}`);
};

/**
 * Incremental base64 (standard alphabet, padding required on a partial
 * quantum). Output is bounded by the input chunk: one full group decodes to
 * exactly three bytes.
 */
export function createBase64Decoder(): Base64Decoder {
  let pending = '';
  let finished = false;
  return {
    get pendingLength() { return pending.length; },
    write(chunk: string): Uint8Array {
      if (finished) throw new Error('content is not valid base64: decoder already finished');
      const text = pending + chunk;
      const usable = text.length - (text.length % 4);
      pending = text.slice(usable);
      if (usable === 0) return new Uint8Array(0);
      const groups = text.slice(0, usable);
      // Padding is legal only on the very last quantum, so it can never appear
      // in a group that streams through the middle of a document.
      if (groups.includes('=')) invalid('padding inside a base64 body');
      for (let offset = 0; offset < groups.length; offset += 4) {
        if (!BASE64_GROUP.test(groups.slice(offset, offset + 4))) {
          invalid(`unexpected characters at ${offset}`);
        }
      }
      return new Uint8Array(Buffer.from(groups, 'base64'));
    },
    end(): Uint8Array {
      if (finished) throw new Error('content is not valid base64: decoder already finished');
      finished = true;
      if (pending.length === 0) return new Uint8Array(0);
      if (pending.includes('=')) {
        if (!BASE64_TAIL.test(pending)) invalid('malformed trailing padding');
      } else if (pending.length === 1) {
        invalid('truncated final quantum');
      }
      const tail = pending.padEnd(Math.ceil(pending.length / 4) * 4, '=');
      pending = '';
      return new Uint8Array(Buffer.from(tail, 'base64'));
    },
  };
}

/**
 * Incremental UTF-8 encoder over JS string chunks. A high surrogate at the end
 * of a chunk is held until its low half arrives; anything else is encoded
 * immediately, so the encoder never holds more than one code unit.
 */
export function createUtf8Encoder(): Utf8Encoder {
  const encoder = new TextEncoder();
  let held = '';
  let finished = false;
  return {
    get pendingLength() { return held.length; },
    write(chunk: string): Uint8Array {
      if (finished) throw new Error('UTF-8 encoder already finished');
      const text = held + chunk;
      if (text.length === 0) { held = ''; return new Uint8Array(0); }
      const last = text.slice(-1);
      if (SURROGATE_HIGH.test(last)) {
        held = last;
        return encoder.encode(text.slice(0, -1));
      }
      if (SURROGATE_LOW.test(text[0] ?? '') && held === '') {
        throw new Error('content is not valid UTF-8: unpaired low surrogate');
      }
      held = '';
      return encoder.encode(text);
    },
    end(): Uint8Array {
      if (finished) throw new Error('UTF-8 encoder already finished');
      finished = true;
      if (held !== '') {
        held = '';
        throw new Error('content is not valid UTF-8: unpaired high surrogate');
      }
      return new Uint8Array(0);
    },
  };
}
