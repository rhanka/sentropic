import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalBytes, encodeRecord, FrameDecoder, LinkSequence, recordLength } from '../src/server/jcs-wire.ts';

const text = (value: unknown) => new TextDecoder().decode(canonicalBytes(value));

test('should serialize RFC 8785 JCS in code-point key order with ECMAScript numbers', () => {
  assert.equal(
    text({ f: { g: 0.1 }, e: -1e-6, d: 1e21, c: 'é', b: [true, false, null], a: 1 }),
    '{"a":1,"b":[true,false,null],"c":"é","d":1e+21,"e":-0.000001,"f":{"g":0.1}}',
  );
  assert.equal(text({ n: '😀', m: '�' }), '{"m":"�","n":"😀"}');
  assert.equal(text({ s: '"\\\n\t' }), '{"s":"\\"\\\\\\n\\t"}');
  assert.equal(text({ abs: -0, u: 'é' }), '{"abs":0,"u":"é"}');
});

test('should refuse values JCS cannot represent', () => {
  for (const value of [Number.NaN, Infinity, undefined, [() => 1], new Date(0)]) {
    assert.throws(() => canonicalBytes(value), /canonical JSON/u, String(value));
  }
});

test('should prefix each record with a four-byte big-endian length under the catalogue cap', () => {
  const record = { ch: 1, s: 1, t: 'watch.start', v: 1 };
  const frame = encodeRecord(record);
  assert.equal(frame.readUInt32BE(0), frame.length - 4);
  assert.equal(frame.subarray(4).toString('utf8'), '{"ch":1,"s":1,"t":"watch.start","v":1}');
  assert.equal(recordLength(record), frame.length - 4);
  assert.ok(encodeRecord({ t: 'x', v: 1, pad: 'y'.repeat(8_160) }).length <= 8_192);
  assert.throws(() => encodeRecord({ t: 'x', v: 1, pad: 'y'.repeat(8_192) }), /catalogue record|byte budget/u);
  assert.throws(() => encodeRecord({ t: 'x', v: 1, pad: 'y'.repeat(32_755) }, 32_768), /byte budget/u);
});

test('should decode length-prefixed records split across chunks and reject bad framing', () => {
  const decoder = new FrameDecoder();
  const frame = encodeRecord({ t: 'hello', v: 1, ch: 0, s: 1 });
  assert.deepEqual(decoder.push(frame.subarray(0, 3)), []);
  assert.deepEqual(decoder.push(frame.subarray(3, 7)), []);
  assert.deepEqual(decoder.push(frame.subarray(7)), [{ ch: 0, s: 1, t: 'hello', v: 1 }]);
  assert.throws(() => new FrameDecoder().push(Buffer.from([0xff, 0xff, 0xff, 0xff])), /byte budget/u);
  assert.throws(() => new FrameDecoder().push(Buffer.from([0, 0, 0, 3, 0x7b, 0x7b, 0x7b])), /JSON/u);
});

test('should enforce a monotonic per-hop sequence and strict version and channel envelope', () => {
  const link = new LinkSequence();
  const record = { ch: 2, s: 1, t: 'term.open', v: 1 };
  assert.equal(link.accept(record), true);
  assert.equal(link.accept({ ...record }), false);
  assert.equal(link.accept({ ...record, s: 3 }), false);
  assert.equal(link.accept({ ...record, s: 2 }), true);
  assert.equal(link.reserve(), 3);
  assert.equal(link.accept({ ...record, s: 3, v: 2 }), false);
  assert.equal(link.accept({ ...record, s: 4, ch: -1 }), false);
  assert.equal(link.accept({ ...record, s: 4, t: '' }), false);
  assert.equal(link.accept(null), false);
  assert.equal(link.last, 3);
});
