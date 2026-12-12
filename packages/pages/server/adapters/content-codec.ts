/**
 * M4 — incremental content decoding (design r2 §4.6, 192 MiB rule).
 *
 * The MCP ingestion path receives content in tokenizer-sized chunks that split
 * wherever the parser decides, so the decoders here must be correct at every
 * boundary while never accumulating the payload:
 *
 * - base64 keeps only the incomplete final quantum (at most three characters)
 *   between chunks — plus one whole quantum when a padded quantum arrives
 *   before the end is known, since padding is legal only at the very end —
 *   decodes each full quantum group as it arrives, and rejects characters or
 *   padding that are not valid at that position instead of silently truncating
 *   the way a lenient whole-string decode would;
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
/**
 * An unpadded final quantum. Padding stays optional, as it always was for the
 * content contract (`Buffer.from(value, 'base64')` accepted both forms), but
 * the characters are validated whether or not the padding is there.
 */
const BASE64_UNPADDED_TAIL = /^[A-Za-z0-9+/]{2,3}$/;
const SURROGATE_HIGH = /^[\ud800-\udbff]$/;

const invalid = (detail: string): never => {
  throw new Error(`content is not valid base64: ${detail}`);
};

/**
 * Incremental base64 (standard alphabet). Padding is optional on a partial
 * final quantum, matching the content contract this decoder replaced, and the
 * characters of that quantum are validated either way. Output is bounded by
 * the input chunk: one full group decodes to exactly three bytes.
 */
export function createBase64Decoder(): Base64Decoder {
  let pending = '';
  let finished = false;
  return {
    get pendingLength() { return pending.length; },
    write(chunk: string): Uint8Array {
      if (finished) throw new Error('content is not valid base64: decoder already finished');
      const text = pending + chunk;
      let usable = text.length - (text.length % 4);
      // A tokenizer may hand over the final padded quantum complete. Padding is
      // legal only at the very end, and nothing has seen the end yet, so that
      // quantum is held for `end()` rather than read as mid-body padding.
      if (usable >= 4 && text.slice(usable - 4, usable).includes('=')) usable -= 4;
      pending = text.slice(usable);
      if (usable === 0) return new Uint8Array(0);
      const groups = text.slice(0, usable);
      // Past the held quantum, any padding is inside the body.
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
      // The last quantum is always the final one, even when it is complete.
      const full = pending.length % 4 === 0 ? pending.length - 4 : pending.length - (pending.length % 4);
      const body = pending.slice(0, full);
      const tail = pending.slice(full);
      pending = '';
      if (body.includes('=')) invalid('padding inside a base64 body');
      for (let offset = 0; offset < body.length; offset += 4) {
        if (!BASE64_GROUP.test(body.slice(offset, offset + 4))) {
          invalid(`unexpected characters at ${offset}`);
        }
      }
      const head = body.length === 0 ? new Uint8Array(0) : new Uint8Array(Buffer.from(body, 'base64'));
      if (tail.length === 0) return head;
      // The tail is a quantum like any other: every character of it is
      // validated, padded or not. `Buffer.from` would silently stop at the
      // first stray character, which is how an unpadded bad tail used to pass.
      if (tail.includes('=')) {
        if (!BASE64_TAIL.test(tail)) invalid('malformed trailing padding');
      } else if (tail.length === 1) {
        invalid('truncated final quantum');
      } else if (!BASE64_UNPADDED_TAIL.test(tail)) {
        invalid('unexpected characters in the final quantum');
      }
      const rest = new Uint8Array(Buffer.from(tail.padEnd(Math.ceil(tail.length / 4) * 4, '='), 'base64'));
      const out = new Uint8Array(head.byteLength + rest.byteLength);
      out.set(head, 0);
      out.set(rest, head.byteLength);
      return out;
    },
  };
}

/**
 * Incremental UTF-8 encoder over JS string chunks. A high surrogate at the end
 * of a chunk is held until its low half arrives; everything else is encoded
 * immediately, so the encoder never holds more than one code unit. Pairing is
 * checked across the whole chunk, carried state included: `TextEncoder` would
 * otherwise replace an internal unpaired surrogate with U+FFFD and publish
 * bytes the caller never wrote.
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
      // A trailing high surrogate has no pair yet: hold it, but check the rest.
      if (SURROGATE_HIGH.test(last)) {
        held = last;
        const rest = text.slice(0, -1);
        assertPaired(rest);
        return encoder.encode(rest);
      }
      held = '';
      assertPaired(text);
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

/**
 * Rejects a lone surrogate anywhere in `text`: a high surrogate not followed by
 * a low one, or a low surrogate not preceded by a high one.
 */
function assertPaired(text: string): void {
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new Error('content is not valid UTF-8: unpaired high surrogate');
      }
      index += 1;
      continue;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new Error('content is not valid UTF-8: unpaired low surrogate');
    }
  }
}
