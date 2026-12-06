import { describe, expect, it } from 'vitest';
import {
  canonicalJcs, canonicalJcsBytes, decodeBrowserJsonFrame, decodeTrunkBinaryFrame, encodeBrowserJsonFrame,
  encodeTrunkBinaryFrame, jcsByteLength, sha256Hex, TRUNK_CATALOGUE_RECORD_MAX_BYTES, TRUNK_RECORD_MAX_BYTES,
  TRUNK_SX_PAYLOAD_MAX_BYTES, TrunkCodecError, truncateSxPayload, type TrunkWireRecord,
} from '../../src/trunk/jcs-codec.js';

const row = (sid: string) => ({ sid, name: 'work', instanceId: null, cliHost: 'bash', workStatus: 'idle' });

const catPart = (padding: number): TrunkWireRecord => ({
  v: 1, t: 'cat.snapshot.part', ch: 1, s: 1, catSeq: 1, nodeId: 'node-A', snapId: 'snap-1', part: 0,
  rows: [row(`sid-${'p'.repeat(padding)}`)],
});

/** Exact encoded size of a catalogue part carrying one row with `padding` `p` characters in its `sid`. */
const partBytes = (padding: number): number => jcsByteLength(catPart(padding));

/** Padding for which the part encodes to exactly `targetBytes` (one byte per padding character here). */
const fitPadding = (targetBytes: number): number => {
  const padding = targetBytes - partBytes(0);
  if (partBytes(padding) !== targetBytes) throw new Error(`no catalogue part encodes to ${targetBytes} bytes`);
  return padding;
};

const termOut = (dataB64: string): TrunkWireRecord => ({
  v: 1, t: 'term.out', ch: 2, s: 1,
  sid: 'sid-1', incarnation: 'inc-1', firstSeq: 1, lastSeq: 1, seg: 0, segLast: true, dataB64,
});

describe('Suite 1 — encoded-record guard, framing and refused legacy records', () => {
  it('serialises canonical JSON with sorted members and no insignificant whitespace', () => {
    expect(canonicalJcs({ b: [1, true, null], a: { d: 'x', c: '\u00e9' } })).toBe('{"a":{"c":"é","d":"x"},"b":[1,true,null]}');
    expect(canonicalJcs({ '\u20ac': 1, '\u{1f600}': 2, '\u00e9': 3 })).toBe('{"é":3,"€":1,"😀":2}');
    expect(() => canonicalJcs({ n: Number.NaN })).toThrow(TrunkCodecError);
    expect(canonicalJcsBytes({ a: 1 })).toEqual(new TextEncoder().encode('{"a":1}'));
  });

  it('accepts exactly 8 192 encoded bytes and refuses 8 193 before any schema check', () => {
    const exact = catPart(fitPadding(TRUNK_CATALOGUE_RECORD_MAX_BYTES));
    expect(partBytes(fitPadding(TRUNK_CATALOGUE_RECORD_MAX_BYTES))).toBe(TRUNK_CATALOGUE_RECORD_MAX_BYTES);
    const frame = encodeTrunkBinaryFrame(exact);
    expect(frame.byteLength).toBe(TRUNK_CATALOGUE_RECORD_MAX_BYTES + 4);
    expect(decodeTrunkBinaryFrame(frame)).toEqual(exact);

    const over = catPart(fitPadding(TRUNK_CATALOGUE_RECORD_MAX_BYTES + 1));
    expect(partBytes(fitPadding(TRUNK_CATALOGUE_RECORD_MAX_BYTES + 1))).toBe(TRUNK_CATALOGUE_RECORD_MAX_BYTES + 1);
    expect(() => encodeTrunkBinaryFrame(over)).toThrow(/record-oversize/);
  });

  it('passes a 32 768-byte term.out and refuses 32 769, prefix excluded from the count', () => {
    const headroom = TRUNK_RECORD_MAX_BYTES - jcsByteLength(termOut(''));
    const exact = termOut('A'.repeat(headroom));
    expect(jcsByteLength(exact)).toBe(TRUNK_RECORD_MAX_BYTES);
    const frame = encodeTrunkBinaryFrame(exact);
    expect(frame.byteLength).toBe(TRUNK_RECORD_MAX_BYTES + 4);
    expect(decodeTrunkBinaryFrame(frame)).toEqual(exact);
    expect(() => encodeTrunkBinaryFrame(termOut('A'.repeat(headroom + 1)))).toThrow(/record-oversize/);
  });

  it('lets only term.out above 8 192 bytes and refuses other records at the same size', () => {
    const big = termOut('A'.repeat(TRUNK_CATALOGUE_RECORD_MAX_BYTES));
    expect(jcsByteLength(big)).toBeGreaterThan(TRUNK_CATALOGUE_RECORD_MAX_BYTES);
    expect(() => encodeTrunkBinaryFrame(big)).not.toThrow();
    expect(() => encodeTrunkBinaryFrame({ ...big, t: 'term.gap' })).toThrow(/record-oversize/);
  });

  it('passes an sx.event at the 24 576-byte payload cap and refuses one byte above', () => {
    const payload = 'x'.repeat(TRUNK_SX_PAYLOAD_MAX_BYTES);
    const atCap = { v: 1, t: 'sx.event', ch: 2, s: 1, sid: 's', producer: 'h2a', cliSeq: 1, payload } as unknown as TrunkWireRecord;
    // payload + envelope stays under TRUNK_RECORD_MAX_BYTES for every legal record (§7.6).
    expect(jcsByteLength(atCap) - TRUNK_SX_PAYLOAD_MAX_BYTES).toBeLessThanOrEqual(512);
    expect(() => encodeTrunkBinaryFrame(atCap)).not.toThrow();
    expect(() => encodeTrunkBinaryFrame({ ...atCap, payload: `${payload}y` })).toThrow(/sx-payload-oversize/);
    expect(truncateSxPayload(`${payload}y`)).toEqual({ payload, truncated: true });
  });

  it('refuses the legacy monolithic cat.snapshot record and non-v1 envelopes', () => {
    const snapshot = { v: 1, t: 'cat.snapshot', ch: 1, s: 1, rows: [] } as unknown as TrunkWireRecord;
    expect(() => encodeTrunkBinaryFrame(snapshot)).toThrow(/legacy-record-refused/);
    expect(() => encodeBrowserJsonFrame(snapshot)).toThrow(/legacy-record-refused/);
    expect(() => encodeTrunkBinaryFrame({ ...snapshot, t: 'hello', v: 2 } as unknown as TrunkWireRecord)).toThrow(/unsupported-version/);
    expect(() => encodeTrunkBinaryFrame({ v: 1, t: 'hello', ch: 0, s: 1.5 } as unknown as TrunkWireRecord)).toThrow(/invalid-link-sequence/);
  });

  it('round-trips the browser hop as canonical text and rejects malformed or mismatched frames', () => {
    const record = { v: 1, t: 'hello', ch: 0, s: 1, protocolVersions: [1] } as unknown as TrunkWireRecord;
    const text = encodeBrowserJsonFrame(record);
    expect(text).toBe('{"ch":0,"protocolVersions":[1],"s":1,"t":"hello","v":1}');
    expect(decodeBrowserJsonFrame(text)).toEqual(record);
    expect(sha256Hex(new TextEncoder().encode(text))).toHaveLength(64);
    expect(() => decodeBrowserJsonFrame('[1]')).toThrow(/record-not-json/);
    expect(() => decodeTrunkBinaryFrame(new Uint8Array([0, 0, 0]))).toThrow(/frame-truncated/);

    const frame = encodeTrunkBinaryFrame(record);
    const torn = frame.subarray(0, frame.byteLength - 1);
    expect(() => decodeTrunkBinaryFrame(torn)).toThrow(/frame-length-mismatch/);
  });
});
