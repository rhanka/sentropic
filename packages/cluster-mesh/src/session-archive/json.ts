// Strict JSON parsing for the adoption manifest: duplicate object keys are
// refused (DESIGN-r4-clean section 4.2), which JSON.parse cannot detect.
// Also provides deterministic canonical serialization for archive identity.
import { SessionArchiveManifestError } from './errors.js';

export const parseStrictJson = (text: string): unknown => {
  let pos = 0;
  function fail(message: string): never {
    throw new SessionArchiveManifestError(`${message} at offset ${pos}`);
  }
  const skipWs = (): void => {
    while (pos < text.length && ' \t\n\r'.includes(text[pos]!)) pos += 1;
  };
  const parseString = (): string => {
    pos += 1; // opening quote
    let out = '';
    for (;;) {
      const ch = text[pos];
      if (ch === undefined) fail('unterminated string');
      if (ch === '"') { pos += 1; return out; }
      if (ch === '\\') {
        const esc = text[pos + 1];
        const simple: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
        if (esc !== undefined && esc in simple) { out += simple[esc]; pos += 2; continue; }
        if (esc === 'u') {
          const hex = text.slice(pos + 2, pos + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('invalid unicode escape');
          out += String.fromCharCode(Number.parseInt(hex, 16));
          pos += 6;
          continue;
        }
        fail('invalid escape');
      }
      if (ch < ' ') fail('unescaped control character in string');
      out += ch;
      pos += 1;
    }
  };
  const parseNumber = (): number => {
    const match = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(pos));
    if (!match) fail('invalid number');
    pos += match[0].length;
    const value = Number(match[0]);
    if (!Number.isFinite(value)) fail('number out of range');
    return value;
  };
  const parseValue = (depth: number): unknown => {
    if (depth > 64) fail('nesting too deep');
    skipWs();
    const ch = text[pos];
    if (ch === '{') {
      pos += 1;
      // A null prototype keeps the parsed shape a plain dictionary of own
      // data properties: `__proto__` becomes an own key that closed-schema
      // validation can refuse instead of silently replacing the prototype
      // (N5).
      const out = Object.create(null) as Record<string, unknown>;
      const keys = new Set<string>();
      skipWs();
      if (text[pos] === '}') { pos += 1; return out; }
      for (;;) {
        skipWs();
        if (text[pos] !== '"') fail('expected object key');
        const key = parseString();
        if (keys.has(key)) fail(`duplicate key "${key}"`);
        keys.add(key);
        skipWs();
        if (text[pos] !== ':') fail('expected ":" after object key');
        pos += 1;
        out[key] = parseValue(depth + 1);
        skipWs();
        if (text[pos] === ',') { pos += 1; continue; }
        if (text[pos] === '}') { pos += 1; return out; }
        fail('expected "," or "}" in object');
      }
    }
    if (ch === '[') {
      pos += 1;
      const out: unknown[] = [];
      skipWs();
      if (text[pos] === ']') { pos += 1; return out; }
      for (;;) {
        out.push(parseValue(depth + 1));
        skipWs();
        if (text[pos] === ',') { pos += 1; continue; }
        if (text[pos] === ']') { pos += 1; return out; }
        fail('expected "," or "]" in array');
      }
    }
    if (ch === '"') return parseString();
    if (ch === '-' || (ch !== undefined && ch >= '0' && ch <= '9')) return parseNumber();
    for (const [literal, value] of [['true', true], ['false', false], ['null', null]] as const) {
      if (text.startsWith(literal, pos)) { pos += literal.length; return value; }
    }
    return fail('unexpected token');
  };
  const value = parseValue(0);
  skipWs();
  if (pos !== text.length) fail('trailing characters after JSON value');
  return value;
};

/** Own-property test: inherited lookups can never satisfy a required key (N5). */
export const hasOwn = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);

/** Deterministic serialization: sorted object keys, arrays in order. */
export const canonicalStringify = (value: unknown): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalStringify(item)}`).join(',')}}`;
};
