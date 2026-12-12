import { Base45Error } from './errors.js';

export { Base45Error };

/** The 45 QR-alphanumeric characters of RFC 9285, safest mode for arbitrary bytes in a QR symbol. */
export const BASE45_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';

const ALPHABET_VALUE: Int16Array = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let index = 0; index < BASE45_ALPHABET.length; index++) {
    table[BASE45_ALPHABET.charCodeAt(index)] = index;
  }
  return table;
})();

function digit(value: number): string {
  return BASE45_ALPHABET[value] as string;
}

function valueAt(text: string, position: number): number {
  const code = text.charCodeAt(position);
  const value = code < 128 ? (ALPHABET_VALUE[code] as number) : -1;
  if (value < 0) {
    throw new Base45Error('bad-alphabet', `character at position ${position} is outside Base45`);
  }
  return value;
}

/** Encode bytes as Base45: 2 bytes -> 3 characters, a trailing byte -> 2 characters. */
export function encodeBase45(bytes: Uint8Array): string {
  const chars: string[] = [];
  let offset = 0;
  for (; offset + 1 < bytes.length; offset += 2) {
    let value = (bytes[offset] as number) * 256 + (bytes[offset + 1] as number);
    chars.push(digit(value % 45));
    value = (value - (value % 45)) / 45;
    chars.push(digit(value % 45));
    chars.push(digit((value - (value % 45)) / 45));
  }
  if (offset < bytes.length) {
    let value = bytes[offset] as number;
    chars.push(digit(value % 45));
    chars.push(digit((value - (value % 45)) / 45));
  }
  return chars.join('');
}

/** Decode Base45 text back to the exact bytes; anything malformed is rejected, never guessed. */
export function decodeBase45(text: string): Uint8Array {
  const bytes: number[] = [];
  let offset = 0;
  for (; offset + 2 < text.length; offset += 3) {
    const value =
      valueAt(text, offset) + valueAt(text, offset + 1) * 45 + valueAt(text, offset + 2) * 2025;
    if (value > 0xffff) {
      throw new Base45Error('bad-group', `group at position ${offset} overflows 2 bytes`);
    }
    bytes.push(value >>> 8, value & 0xff);
  }
  const remainder = text.length - offset;
  if (remainder === 1) {
    throw new Base45Error('bad-group', `dangling single character at position ${offset}`);
  }
  if (remainder === 2) {
    const value = valueAt(text, offset) + valueAt(text, offset + 1) * 45;
    if (value > 0xff) {
      throw new Base45Error('bad-group', `group at position ${offset} overflows 1 byte`);
    }
    bytes.push(value);
  }
  return Uint8Array.from(bytes);
}
