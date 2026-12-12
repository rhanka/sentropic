import { describe, expect, it } from 'vitest';
import { BASE45_ALPHABET, Base45Error, decodeBase45, encodeBase45 } from '../src/base45.js';

const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

/** Deterministic byte fixture: no Math.random, no fixture file, no secret. */
function bytesOf(length: number, seed = 1): Uint8Array {
  const out = new Uint8Array(length);
  let state = seed >>> 0;
  for (let i = 0; i < length; i++) {
    state = (state * 1664525 + 1013904223) >>> 0;
    out[i] = state >>> 24;
  }
  return out;
}

/**
 * Independent reference encoder (division loop over a base-45 integer), written
 * without the implementation's pair arithmetic, so a symmetric bug cannot pass.
 */
function referenceEncode(bytes: Uint8Array): string {
  const digits = (value: number, width: number): string => {
    let rest = value;
    let text = '';
    while (rest > 0 || text.length < width) {
      text += BASE45_ALPHABET[rest % 45];
      rest = Math.floor(rest / 45);
    }
    return text;
  };
  let encoded = '';
  for (let i = 0; i < bytes.length; i += 2) {
    const pair = bytes.subarray(i, i + 2);
    const value = pair.length === 2 ? pair[0] * 256 + pair[1] : pair[0];
    encoded += digits(value, pair.length === 2 ? 3 : 2);
  }
  return encoded;
}

describe('Base45 alphabet (RFC 9285)', () => {
  it('is the 45 character QR alphanumeric set', () => {
    expect(BASE45_ALPHABET).toBe('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:');
    expect(BASE45_ALPHABET).toHaveLength(45);
  });
});

describe('encodeBase45', () => {
  it('encodes two bytes into three characters and one byte into two', () => {
    expect(encodeBase45(new Uint8Array([]))).toBe('');
    expect(encodeBase45(new Uint8Array([0]))).toBe('00');
    expect(encodeBase45(new Uint8Array([0xff, 0xff]))).toBe('FGW');
    expect(encodeBase45(new Uint8Array([0xff]))).toBe('U5');
  });

  it('matches hand-derived RFC 9285 vectors', () => {
    expect(encodeBase45(utf8('AB'))).toBe('BB8');
    expect(encodeBase45(utf8('He'))).toBe('%69');
  });

  it('matches an independent reference encoder for every length to 200', () => {
    for (let length = 0; length <= 200; length++) {
      const data = bytesOf(length, length + 1);
      expect(encodeBase45(data)).toBe(referenceEncode(data));
    }
  });

  it('emits only alphabet characters', () => {
    const encoded = encodeBase45(bytesOf(4096, 7));
    for (const char of encoded) expect(BASE45_ALPHABET).toContain(char);
  });
});

describe('decodeBase45', () => {
  it('round-trips deterministic binary fixtures', () => {
    for (const length of [0, 1, 2, 3, 255, 256, 1024, 4096]) {
      const data = bytesOf(length, length + 11);
      expect(decodeBase45(encodeBase45(data))).toEqual(data);
    }
  });

  it('round-trips every single byte value', () => {
    const all = new Uint8Array(256);
    for (let value = 0; value < 256; value++) all[value] = value;
    expect(decodeBase45(encodeBase45(all))).toEqual(all);
  });

  it('rejects a dangling single character', () => {
    expect(() => decodeBase45('A')).toThrow(Base45Error);
  });

  it('rejects characters outside the alphabet', () => {
    for (const text of ['abc', 'BB8!', 'BB\u00e98']) {
      expect(() => decodeBase45(text)).toThrow(Base45Error);
    }
  });

  it('rejects a pair group above 0xffff', () => {
    expect(() => decodeBase45('ZZZ')).toThrow(Base45Error);
  });

  it('rejects a trailing group above 0xff', () => {
    expect(() => decodeBase45('AB')).toThrow(Base45Error);
    expect(decodeBase45('BB8')).toEqual(utf8('AB'));
  });
});
