import { describe, expect, it } from 'vitest';
import { RELAY_RECORD_MAX_BYTES, encodeRelayRecord, jcsCanonicalize } from '../../src/sessions/relay-wire.js';
import {
  TRUNK_CATALOGUE_RECORD_MAX_BYTES,
  TRUNK_DAY1_RECORD_MAX_BYTES,
  TRUNK_FRAME_PREFIX_BYTES,
  TRUNK_RECORD_MAX_BYTES,
  TRUNK_TERM_IN_MAX_RAW_BYTES,
  TRUNK_TERM_OUT_MAX_DATA_B64_CHARS,
  TRUNK_TERM_OUT_MAX_RAW_BYTES,
  TrunkWireError,
  decodeTrunkFrame,
  encodeTrunkFrame,
  trunkRecordJcsBytes,
  trunkRecordMaxEncodedBytes,
} from '../../src/trunk/wire.js';
import {
  TRUNK_LABEL_MAX_JCS_BYTES,
  TRUNK_LABEL_MAX_UTF8_BYTES,
  TRUNK_LABEL_TRUNCATION_PREFIX_BYTES,
  sanitizeTrunkLabel,
  trunkLabelJcsBytes,
  trunkLabelUtf8Bytes,
} from '../../src/trunk/labels.js';
import { buildTrunkCatalogueSnapshot } from '../../src/trunk/catalogue.js';
import { validateTrunkRecord } from '../../src/trunk/records.js';

const decoder = new TextDecoder();

// Deterministic standard base64 (with padding) of exactly `rawBytes` raw bytes.
const base64Of = (rawBytes: number): string => {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const bytes = new Uint8Array(rawBytes);
  for (let i = 0; i < rawBytes; i += 1) bytes[i] = i & 0xff;
  let out = '';
  for (let i = 0; i < rawBytes; i += 3) {
    const b0 = bytes[i]!;
    const b1 = i + 1 < rawBytes ? bytes[i + 1]! : 0;
    const b2 = i + 2 < rawBytes ? bytes[i + 2]! : 0;
    out += alphabet[b0 >> 2] + alphabet[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += i + 1 < rawBytes ? alphabet[((b1 & 0x0f) << 2) | (b2 >> 6)] : '=';
    out += i + 2 < rawBytes ? alphabet[b2 & 0x3f] : '=';
  }
  return out;
};

const wireCodeOf = (action: () => unknown): string => {
  try {
    action();
  } catch (error) {
    if (error instanceof TrunkWireError) return error.code;
    throw error;
  }
  throw new Error('expected a TrunkWireError refusal');
};

const termOut = (rawBytes: number) => ({
  v: 1, t: 'term.out', ch: 2, s: 1, sid: 's1', incarnation: 1,
  firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64: base64Of(rawBytes),
});

const frameOf = (payload: string): Uint8Array => {
  const bytes = new TextEncoder().encode(payload);
  const frame = new Uint8Array(4 + bytes.length);
  new DataView(frame.buffer).setUint32(0, bytes.length);
  frame.set(bytes, 4);
  return frame;
};

describe('RM-C codec: trunk binary framing, JCS escapes and label truncation', () => {
  it('frames one canonical JCS record behind a 4-byte big-endian length prefix', () => {
    const record = { v: 1, t: 'x-echo', ch: 0, s: 1, text: '"\\' };
    const frame = encodeTrunkFrame(record);
    expect(TRUNK_FRAME_PREFIX_BYTES).toBe(4);
    expect(Array.from(frame.subarray(0, 4))).toEqual([0, 0, 0, 47]);
    expect(decoder.decode(frame.subarray(4)))
      .toBe('{"ch":0,"s":1,"t":"x-echo","text":"\\"\\\\","v":1}');
    expect(frame.length).toBe(4 + 47);
    expect(decodeTrunkFrame(frame)).toEqual(record);
  });

  it('refuses non-canonical, non-object, malformed and trailing-byte frames', () => {
    expect(wireCodeOf(() => decodeTrunkFrame(frameOf('{"v":1,"s":1}')))).toBe('trunk_frame_not_canonical');
    expect(wireCodeOf(() => decodeTrunkFrame(frameOf('{"s": 1}')))).toBe('trunk_frame_not_canonical');
    expect(wireCodeOf(() => decodeTrunkFrame(frameOf('{"s":1,"s":1}')))).toBe('trunk_frame_not_canonical');
    expect(wireCodeOf(() => decodeTrunkFrame(frameOf('[1,2]')))).toBe('trunk_payload_not_object');
    expect(wireCodeOf(() => decodeTrunkFrame(frameOf('"x"')))).toBe('trunk_payload_not_object');
    expect(wireCodeOf(() => decodeTrunkFrame(frameOf('42')))).toBe('trunk_payload_not_object');
    expect(wireCodeOf(() => decodeTrunkFrame(frameOf('{"s":}')))).toBe('trunk_frame_malformed');
    const single = frameOf('{"s":1}');
    const padded = new Uint8Array(single.length + 1);
    padded.set(single);
    expect(wireCodeOf(() => decodeTrunkFrame(padded))).toBe('trunk_frame_trailing_bytes');
    expect(wireCodeOf(() => encodeTrunkFrame([1, 2]))).toBe('trunk_payload_not_object');
    expect(wireCodeOf(() => encodeTrunkFrame('record'))).toBe('trunk_payload_not_object');
    expect(wireCodeOf(() => encodeTrunkFrame(null))).toBe('trunk_payload_not_object');
  });

  it('refuses truncated binary frames and never yields a partial record', () => {
    const frame = encodeTrunkFrame({ v: 1, t: 'hello', ch: 0, s: 1 });
    expect(wireCodeOf(() => decodeTrunkFrame(frame.subarray(0, frame.length - 10)))).toBe('trunk_frame_truncated');
    expect(wireCodeOf(() => decodeTrunkFrame(frame.subarray(0, 3)))).toBe('trunk_frame_truncated');
    expect(wireCodeOf(() => decodeTrunkFrame(frameOf('{"s"')))).toBe('trunk_frame_malformed');
    expect(wireCodeOf(() => decodeTrunkFrame(frameOf('')))).toBe('trunk_frame_malformed');
  });

  it('enforces TRUNK_RECORD_MAX_BYTES = 32768 at the frame boundary, above the relay limit', () => {
    expect(TRUNK_RECORD_MAX_BYTES).toBe(32768);
    expect(TRUNK_RECORD_MAX_BYTES).toBeGreaterThan(RELAY_RECORD_MAX_BYTES);
    const maxTermOut = termOut(TRUNK_TERM_OUT_MAX_RAW_BYTES);
    expect(TRUNK_TERM_OUT_MAX_RAW_BYTES).toBe(16384);
    expect(TRUNK_TERM_OUT_MAX_DATA_B64_CHARS).toBe(21848);
    const maxDataB64 = base64Of(TRUNK_TERM_OUT_MAX_RAW_BYTES);
    expect(maxDataB64.length).toBe(TRUNK_TERM_OUT_MAX_DATA_B64_CHARS);
    const maxBytes = trunkRecordJcsBytes(maxTermOut);
    expect(maxBytes.length - maxDataB64.length).toBeLessThanOrEqual(512);
    expect(maxBytes.length).toBeLessThanOrEqual(TRUNK_RECORD_MAX_BYTES);
    expect(() => encodeRelayRecord(maxTermOut)).toThrow(RangeError);
    expect(decodeTrunkFrame(encodeTrunkFrame(maxTermOut))).toEqual(maxTermOut);

    const sxBase = trunkRecordJcsBytes({
      v: 1, t: 'sx.event', ch: 0, s: 1, sid: 's1', producer: 'p', cliSeq: 1, kind: 'k', payload: '',
    }).length;
    const payloadOf = (chars: number) => ({
      v: 1, t: 'sx.event', ch: 0, s: 1, sid: 's1', producer: 'p', cliSeq: 1, kind: 'k',
      payload: 'a'.repeat(chars),
    });
    expect(trunkRecordJcsBytes(payloadOf(0)).length).toBe(sxBase);
    const exact = encodeTrunkFrame(payloadOf(TRUNK_RECORD_MAX_BYTES - sxBase));
    expect(exact.length).toBe(4 + TRUNK_RECORD_MAX_BYTES);
    expect(decodeTrunkFrame(exact)).toEqual(payloadOf(TRUNK_RECORD_MAX_BYTES - sxBase));
    expect(wireCodeOf(() => encodeTrunkFrame(payloadOf(TRUNK_RECORD_MAX_BYTES - sxBase + 1))))
      .toBe('trunk_record_oversize');
    expect(wireCodeOf(() => decodeTrunkFrame(frameOf(`{"pad":"${'a'.repeat(TRUNK_RECORD_MAX_BYTES)}"}`))))
      .toBe('trunk_frame_oversize');
  });

  it('enforces the per-type caps: day-1 and catalogue records at 8192, term.out and sx.event above', () => {
    expect(TRUNK_DAY1_RECORD_MAX_BYTES).toBe(8192);
    expect(TRUNK_CATALOGUE_RECORD_MAX_BYTES).toBe(8192);
    expect(trunkRecordMaxEncodedBytes('cat.delta')).toBe(8192);
    expect(trunkRecordMaxEncodedBytes('cat.snapshot.part')).toBe(8192);
    expect(trunkRecordMaxEncodedBytes('hello')).toBe(8192);
    expect(trunkRecordMaxEncodedBytes('x-custom')).toBe(8192);
    expect(trunkRecordMaxEncodedBytes('term.out')).toBe(TRUNK_RECORD_MAX_BYTES);
    expect(trunkRecordMaxEncodedBytes('sx.event')).toBe(TRUNK_RECORD_MAX_BYTES);

    const catDeltaWithFill = (fillChars: number) => ({
      v: 1, t: 'cat.delta', ch: 1, s: 1, catSeq: 1, nodeId: 'node-1',
      upserts: [], removes: [], fill: 'a'.repeat(fillChars),
    });
    const catBase = trunkRecordJcsBytes(catDeltaWithFill(0)).length;
    expect(catBase).toBeLessThan(8192);
    expect(trunkRecordJcsBytes(catDeltaWithFill(8192 - catBase)).length).toBe(8192);
    expect(decodeTrunkFrame(encodeTrunkFrame(catDeltaWithFill(8192 - catBase))))
      .toEqual(catDeltaWithFill(8192 - catBase));
    expect(wireCodeOf(() => encodeTrunkFrame(catDeltaWithFill(8193 - catBase))))
      .toBe('trunk_record_oversize');
    const oversizeCat = jcsCanonicalize(catDeltaWithFill(8193 - catBase));
    expect(oversizeCat.length).toBe(8193);
    expect(wireCodeOf(() => decodeTrunkFrame(frameOf(oversizeCat)))).toBe('trunk_record_oversize');

    const helloWithText = (text: string) => ({ v: 1, t: 'hello', ch: 0, s: 1, text });
    const helloBase = trunkRecordJcsBytes(helloWithText('')).length;
    const budget = 8192 - helloBase;
    const quotes = Math.floor(budget / 2);
    const escapeDense = '"'.repeat(quotes) + 'a'.repeat(budget - 2 * quotes);
    expect(trunkRecordJcsBytes(helloWithText(escapeDense)).length).toBe(8192);
    expect(wireCodeOf(() => encodeTrunkFrame(helloWithText(`${escapeDense}a`))))
      .toBe('trunk_record_oversize');
  });

  it('bounds term.out and term.in raw dataB64 payloads and refuses invalid base64', () => {
    expect(TRUNK_TERM_IN_MAX_RAW_BYTES).toBe(4096);
    expect(() => encodeTrunkFrame(termOut(TRUNK_TERM_OUT_MAX_RAW_BYTES))).not.toThrow();
    expect(wireCodeOf(() => encodeTrunkFrame(termOut(TRUNK_TERM_OUT_MAX_RAW_BYTES + 1))))
      .toBe('trunk_payload_oversize');
    const termIn = (rawBytes: number) => ({
      v: 1, t: 'term.in', ch: 2, s: 2, sid: 's1', generation: 1, incarnation: 1,
      epoch: 1, inSeq: 1, ackThrough: 0, origin: 'user', dataB64: base64Of(rawBytes),
    });
    expect(() => encodeTrunkFrame(termIn(TRUNK_TERM_IN_MAX_RAW_BYTES))).not.toThrow();
    expect(wireCodeOf(() => encodeTrunkFrame(termIn(TRUNK_TERM_IN_MAX_RAW_BYTES + 1))))
      .toBe('trunk_payload_oversize');
    expect(wireCodeOf(() => encodeTrunkFrame({ ...termOut(8), dataB64: 'A' }))).toBe('trunk_payload_invalid');
    expect(wireCodeOf(() => encodeTrunkFrame({ ...termOut(8), dataB64: 'A===' }))).toBe('trunk_payload_invalid');
    expect(wireCodeOf(() => decodeTrunkFrame(frameOf('{"dataB64":"AB=CD","t":"term.out","v":1}'))))
      .toBe('trunk_payload_invalid');
  });

  it('truncates name and workspaceLabel deterministically within 64 UTF-8 and 64 JCS-escaped bytes', () => {
    expect(TRUNK_LABEL_MAX_UTF8_BYTES).toBe(64);
    expect(TRUNK_LABEL_MAX_JCS_BYTES).toBe(64);
    expect(TRUNK_LABEL_TRUNCATION_PREFIX_BYTES).toBe(61);
    expect(trunkLabelUtf8Bytes('a')).toBe(1);
    expect(trunkLabelUtf8Bytes('\u2026')).toBe(3);
    expect(trunkLabelUtf8Bytes('\ud83d\ude00')).toBe(4);
    expect(trunkLabelJcsBytes('"')).toBe(2);
    expect(trunkLabelJcsBytes('a')).toBe(1);
    expect(trunkLabelJcsBytes('\\')).toBe(2);
    expect(trunkLabelJcsBytes('\u2026')).toBe(3);

    const ellipsis = '\u2026';
    expect(sanitizeTrunkLabel('a'.repeat(64))).toBe('a'.repeat(64));
    expect(sanitizeTrunkLabel('a'.repeat(65))).toBe('a'.repeat(61) + ellipsis);
    expect(sanitizeTrunkLabel('a'.repeat(61) + '"'.repeat(2))).toBe('a'.repeat(61) + ellipsis);
    expect(sanitizeTrunkLabel('"'.repeat(32))).toBe('"'.repeat(32));
    expect(sanitizeTrunkLabel('"'.repeat(33))).toBe('"'.repeat(30) + ellipsis);
    expect(sanitizeTrunkLabel('a'.repeat(61) + '"')).toBe('a'.repeat(61) + '"');
    expect(sanitizeTrunkLabel('a'.repeat(62) + '"')).toBe('a'.repeat(62) + '"');
    expect(sanitizeTrunkLabel('a'.repeat(63) + '"')).toBe('a'.repeat(61) + ellipsis);
    expect(sanitizeTrunkLabel('\u20ac'.repeat(22))).toBe('\u20ac'.repeat(20) + ellipsis);
    expect(sanitizeTrunkLabel('\ud83d\ude00'.repeat(16))).toBe('\ud83d\ude00'.repeat(16));
    expect(sanitizeTrunkLabel('\ud83d\ude00'.repeat(17))).toBe('\ud83d\ude00'.repeat(15) + ellipsis);
    expect(sanitizeTrunkLabel('"'.repeat(22) + 'a'.repeat(22)))
      .toBe('"'.repeat(22) + 'a'.repeat(17) + ellipsis);
    expect(sanitizeTrunkLabel('a\u0000b\u007f' + 'c'.repeat(70)))
      .toBe('ab' + 'c'.repeat(59) + ellipsis);
    expect(sanitizeTrunkLabel('a\u0000\u001fb')).toBe('ab');
    expect(sanitizeTrunkLabel('')).toBe('');
    expect(sanitizeTrunkLabel('\u007f')).toBe('');

    const corpus = [
      'a'.repeat(64), 'a'.repeat(65), '"'.repeat(32), '"'.repeat(33), '\u20ac'.repeat(22),
      '\ud83d\ude00'.repeat(17), '"' + 'a'.repeat(63), '\\' + 'a'.repeat(63), 'a\u0000b\u007fc',
      'workspace ' + '\u00e9'.repeat(30), '\u4f60\u597d'.repeat(33),
    ];
    for (const value of corpus) {
      const sanitized = sanitizeTrunkLabel(value);
      expect(trunkLabelUtf8Bytes(sanitized)).toBeLessThanOrEqual(TRUNK_LABEL_MAX_UTF8_BYTES);
      expect(trunkLabelJcsBytes(sanitized)).toBeLessThanOrEqual(TRUNK_LABEL_MAX_JCS_BYTES);
      expect(sanitized).not.toMatch(/[\u0000-\u001f\u007f]/u);
      expect(sanitizeTrunkLabel(sanitized)).toBe(sanitized);
      expect(sanitizeTrunkLabel(value)).toBe(sanitized);
    }
  });

  it('verifies a legal max-shape catalogue part against schema and byte checks, and refuses the legacy monolith', () => {
    const maxRow = (i: number) => ({
      sid: `sess-${String(i).padStart(31, '0')}`,
      name: 'n'.repeat(64),
      workspaceLabel: 'w'.repeat(64),
      cliHost: 'c'.repeat(16),
      workStatus: 'w'.repeat(16),
      terminalHost: 't'.repeat(8),
      startedAt: '2025-06-01T12:00:00.000Z',
      instanceId: `inst-${String(i).padStart(31, '0')}`,
      instanceStatus: 'live' as const,
    });
    const built = buildTrunkCatalogueSnapshot({
      nodeId: 'node-1', snapId: 'snap-max', catSeq: 1, s: 0,
      rows: Array.from({ length: 16 }, (_, i) => maxRow(i)),
    });
    if (!built.ok) throw new Error('expected max-shape snapshot to build');
    const part = built.records[0]!;
    expect(validateTrunkRecord(part)).toEqual({ ok: true });
    const bytes = trunkRecordJcsBytes(part);
    expect(bytes.length).toBeLessThanOrEqual(8192);
    expect(bytes.length).toBeLessThanOrEqual(16 * 480 + 256);
    expect(decodeTrunkFrame(encodeTrunkFrame(part))).toEqual(part);

    const legacy = { v: 1, t: 'cat.snapshot', ch: 1, s: 0, nodeId: 'node-1', rows: [] };
    const decoded = decodeTrunkFrame(encodeTrunkFrame(legacy));
    expect(validateTrunkRecord(decoded)).toEqual({
      ok: false, code: 'trunk_schema_unknown_type', field: 't',
    });
  });
});
