import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { graphCanonicalBytes, graphSha256, verifyGraphBytes, GRAPH_BLOCK_BYTES } from '../../src/graph/contract.js';
import { alpha, alphaDigest, safe, unsafe } from './vectors.js';

const bytes = (text: string) => new TextEncoder().encode(text);
const receipt = (input: Uint8Array) => ({
  byteLength: input.byteLength, sha256: createHash('sha256').update(input).digest('hex'),
});

it.each([alpha, safe, '{"10":1,"2":2,"a":"é","z":"é"}', '[true,false,null,-9007199254740991]'])(
  'should reproduce the pinned bytes independently of insertion order %#', text => {
    const value = JSON.parse(text);
    const reordered = Array.isArray(value) ? value : Object.fromEntries(Object.entries(value).reverse());
    const expected = bytes(text);
    expect(graphCanonicalBytes(reordered)).toEqual(expected);
    expect(graphSha256(expected)).toBe(receipt(expected).sha256);
    expect(verifyGraphBytes(expected, receipt(expected))).toEqual(value);
    expect(graphCanonicalBytes(verifyGraphBytes(expected, receipt(expected)))).toEqual(expected);
  });
it('should bind the raw subarray without including siblings', () => {
  const part = Buffer.from('x' + alpha + 'y').subarray(1, -1);
  expect(graphSha256(part)).toBe(alphaDigest);
  expect(verifyGraphBytes(part, receipt(part))).toEqual(JSON.parse(alpha));
});
it.each(unsafe)('should refuse noncanonical payload %# even with a matching hash', text => {
  const input = bytes(text);
  expect(() => verifyGraphBytes(input, receipt(input))).toThrow('integrity_failure');
});
it('should reject malformed UTF-8, depth overflow and unrepresentable values', () => {
  const invalid = Uint8Array.of(34, 0xff, 34);
  expect(() => verifyGraphBytes(invalid, receipt(invalid))).toThrow('integrity_failure');
  const cycle: unknown[] = [];
  cycle.push(cycle);
  for (const value of [NaN, Infinity, 1.5, 2 ** 53, -Infinity, '\ud800', { ['\udfff']: 1 },
    cycle, [, 1], JSON.parse('['.repeat(65) + '0' + ']'.repeat(65))]) {
    expect(() => graphCanonicalBytes(value)).toThrow('integrity_failure');
  }
});
it('should check bounds, lengths and trusted hashes before parsing', () => {
  const exact = bytes('"' + 'x'.repeat(GRAPH_BLOCK_BYTES.max - 2) + '"');
  expect(verifyGraphBytes(exact, receipt(exact))).toHaveLength(exact.length - 2);
  const oversized = bytes('"' + 'x'.repeat(GRAPH_BLOCK_BYTES.max - 1) + '"');
  const block = bytes(alpha);
  const expected = receipt(block);
  const other = block.slice();
  other[2] ^= 1;
  const parse = vi.spyOn(JSON, 'parse');
  try {
    for (const [input, binding] of [[oversized, receipt(oversized)], [block, { ...expected, byteLength: 1 }],
      [other, expected], [block, receipt(other)], [block, { ...expected, sha256: alphaDigest.toUpperCase() }]] as const) {
      expect(() => verifyGraphBytes(input, binding)).toThrow('integrity_failure');
    }
    expect(parse).not.toHaveBeenCalled();
  } finally { parse.mockRestore(); }
});
