import { hash } from '@stablelib/sha256';

export const scalarString = (value: string, fail: () => never): string => {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) fail();
    } else if (code >= 0xdc00 && code <= 0xdfff) fail();
  }
  return JSON.stringify(value);
};
/** RFC 8785: UTF-16 key order, ECMAScript numbers, no Unicode normalization. */
export function canonicalJson(value: unknown, fail: () => never, validNumber = Number.isFinite): string {
  const ancestors = new Set<object>();
  function encode(input: unknown, depth: number): string {
    if (depth > 64) return fail();
    if (input === null) return 'null';
    if (typeof input === 'string') return scalarString(input, fail);
    if (typeof input === 'boolean') return input ? 'true' : 'false';
    if (typeof input === 'number') return validNumber(input) ? JSON.stringify(input) : fail();
    if (typeof input !== 'object' || ancestors.has(input)) return fail();
    ancestors.add(input);
    let encoded: string;
    if (Array.isArray(input)) {
      if (Reflect.ownKeys(input).length !== input.length + 1) return fail();
      encoded = '[' + Array.from({ length: input.length }, (_, index) => {
        const descriptor = Object.getOwnPropertyDescriptor(input, String(index));
        if (!descriptor?.enumerable || !('value' in descriptor)) return fail();
        return encode(descriptor.value, depth + 1);
      }).join(',') + ']';
    } else {
      if (Object.getPrototypeOf(input) !== Object.prototype && Object.getPrototypeOf(input) !== null) return fail();
      if (Object.getOwnPropertySymbols(input).length) return fail();
      encoded = '{' + Object.getOwnPropertyNames(input).sort().map(key => {
        const descriptor = Object.getOwnPropertyDescriptor(input, key)!;
        if (!descriptor.enumerable || !('value' in descriptor)) return fail();
        return scalarString(key, fail) + ':' + encode(descriptor.value, depth + 1);
      }).join(',') + '}';
    }
    ancestors.delete(input);
    return encoded;
  }
  return encode(value, 0);
}
export function sha256(bytes: Uint8Array): string {
  return Array.from(hash(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
}
