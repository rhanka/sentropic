import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createBase64Decoder, createUtf8Encoder } from '../server/adapters/content-codec.ts';

// M4 — incremental content decoding (design r2 §4.6, 192 MiB rule).
// The MCP ingestion path hands content over in parser-sized chunks that fall
// wherever the tokenizer happens to split, so both decoders must be correct at
// every boundary: a base64 quantum or a UTF-8 code point split across two
// chunks must produce the same bytes as one pass, and neither may accumulate
// the payload it is decoding.

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

/** Feeds `text` in fixed-size slices, mimicking tokenizer chunking. */
type Codec = { write(chunk: string): Uint8Array; end(): Uint8Array };

function inSlices(codec: Codec, text: string, slice: number): Uint8Array {
  const parts: Uint8Array[] = [];
  for (let offset = 0; offset < text.length; offset += slice) {
    parts.push(codec.write(text.slice(offset, offset + slice)));
  }
  parts.push(codec.end());
  return concat(parts);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.byteLength; }
  return out;
}

const BINARY = Array.from({ length: 768 }, (_, index) => (index * 37 + 11) % 256);
const BASE64 = Buffer.from(Uint8Array.from(BINARY)).toString('base64');

test('preserves bytes across every base64 chunk boundary', () => {
  for (let slice = 1; slice <= 9; slice += 1) {
    const decoded = inSlices(createBase64Decoder(), BASE64, slice);
    assert.equal(sha(decoded), sha(Uint8Array.from(BINARY)), `base64 sliced by ${slice}`);
  }
  // One whole-pass decode is the oracle, not this implementation.
  assert.deepEqual(inSlices(createBase64Decoder(), BASE64, 4), new Uint8Array(Buffer.from(BASE64, 'base64')));
});

test('retains only the incomplete base64 quantum between chunks', () => {
  const decoder = createBase64Decoder();
  for (let slice = 1; slice <= 3; slice += 1) {
    const one = createBase64Decoder();
    for (const character of BASE64) one.write(character);
    assert.ok(one.pendingLength <= 3, `pending ${one.pendingLength} exceeded one quantum`);
  }
  // A full quantum in hand leaves nothing pending once it is written.
  decoder.write('AAAA');
  assert.equal(decoder.pendingLength, 0);
  decoder.write('AAA');
  assert.equal(decoder.pendingLength, 3);
});

test('rejects content that is not base64 instead of silently truncating', () => {
  const invalid = createBase64Decoder();
  assert.throws(() => invalid.write('AAAA*AAA'), /base64/i);
  const padded = createBase64Decoder();
  assert.throws(() => { padded.write('AA==AAAA'); }, /base64|padding/i);
  const truncated = createBase64Decoder();
  truncated.write('A');
  assert.throws(() => truncated.end(), /base64|padding/i);
});

test('preserves UTF-8 code points split across chunks', () => {
  const text = 'aé€😀z';
  const expected = new TextEncoder().encode(text);
  for (let slice = 1; slice <= 5; slice += 1) {
    assert.deepEqual(inSlices(createUtf8Encoder(), text, slice), expected, `utf8 sliced by ${slice}`);
  }
});

test('retains only a dangling surrogate between chunks', () => {
  const encoder = createUtf8Encoder();
  encoder.write('a😀');
  assert.equal(encoder.pendingLength, 0);
  // A high surrogate without its pair is held, never encoded alone.
  encoder.write('\ud83d');
  assert.equal(encoder.pendingLength, 1);
  assert.deepEqual(encoder.write('\ude00'), new TextEncoder().encode('😀'));
  assert.equal(encoder.pendingLength, 0);
});

test('refuses to finish with an unpaired surrogate', () => {
  const encoder = createUtf8Encoder();
  encoder.write('\ud83d');
  assert.throws(() => encoder.end(), /surrogate/i);
});

test('never accumulates the decoded payload in the decoder', () => {
  // 3 MiB of base64 written in 64 KiB slices: the decoder's own state stays at
  // one quantum while the caller receives bounded output per write.
  const payload = new Uint8Array(3 * 1024 * 1024).fill(0x5a);
  const encoded = Buffer.from(payload).toString('base64');
  const decoder = createBase64Decoder();
  const collected: Uint8Array[] = [];
  let largest = 0;
  const slice = 64 * 1024;
  for (let offset = 0; offset < encoded.length; offset += slice) {
    const out = decoder.write(encoded.slice(offset, offset + slice));
    collected.push(out);
    largest = Math.max(largest, out.byteLength);
    assert.ok(decoder.pendingLength <= 3, `pending ${decoder.pendingLength}`);
  }
  collected.push(decoder.end());
  // One write never yields more than its own slice decodes to.
  assert.ok(largest <= (slice / 4) * 3 + 3, `one write produced ${largest} bytes from ${slice} characters`);
  assert.equal(sha(concat(collected)), sha(payload));
});

test('accepts a padded final quantum that lands whole in one write', () => {
  // A tokenizer may hand over the final padded quantum complete. That is legal
  // base64 and must decode, so the decoder cannot call it mid-body padding
  // before `end()` has seen the end of the document.
  const payload = Uint8Array.from([1, 2, 3, 4, 5]);
  const encoded = Buffer.from(payload).toString('base64');
  assert.ok(encoded.endsWith('='), `fixture is not padded: ${encoded}`);
  for (const split of [4, 5, 6, 7, 8]) {
    const decoder = createBase64Decoder();
    const parts: Uint8Array[] = [];
    for (let offset = 0; offset < encoded.length; offset += split) {
      parts.push(decoder.write(encoded.slice(offset, offset + split)));
    }
    parts.push(decoder.end());
    assert.equal(sha(concat(parts)), sha(payload), `split ${split}`);
  }
});
