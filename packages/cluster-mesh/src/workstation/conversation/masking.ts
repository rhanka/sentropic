import { SECRET_MASK } from '../../shared/secret-text.js';
import { holdsPrivateKey, maskValues, secretField } from '../../shared/secret-values.js';

export const HIDDEN = '[hidden]';
const MAX_UNITS = 512 * 1024;
const BUDGET_MS = 25;

// A run of overlapping token starts can otherwise make the JWT expression
// retry a long suffix at each start. Bound work before entering the regexes.
function bounded(text: string): boolean {
  if (text.length > MAX_UNITS) return false;
  let work = 0;
  for (let i = text.indexOf('eyJ'); i >= 0; i = text.indexOf('eyJ', i + 3)) {
    work += text.length - i;
    if (work > 1_000_000) return false;
  }
  return true;
}

// Work on decoded keys and string leaves, including JSON returned as text.
// A private key or failure anywhere rejects the entire display unit.
function scan(raw: string, deadline: number): string {
  let left = 4096;
  function visit(value: unknown, depth: number): unknown {
    if (--left < 0 || depth > 32 || (left % 64 === 0 && performance.now() >= deadline)) throw new Error('screen limit');
    if (typeof value === 'string') {
      if (!bounded(value) || holdsPrivateKey(value)) throw new Error('withheld');
      const start = value.trimStart();
      if (start.startsWith('{') || start.startsWith('[') || start.startsWith('"')) {
        let decoded: unknown;
        try { decoded = JSON.parse(value); } catch { /* Prose or incomplete JSON. */ }
        if (decoded !== undefined) {
          // Never reuse the original spelling: duplicate keys can hold a
          // secret JSON.parse never visits. Preserve surrounding whitespace.
          return value.slice(0, value.length - start.length) + JSON.stringify(visit(decoded, depth + 1)) +
            value.slice(value.trimEnd().length);
        }
      }
      return maskValues(value);
    }
    if (Array.isArray(value)) return value.map(item => visit(item, depth + 1));
    if (!value || typeof value !== 'object') return value;
    const clean: Record<string, unknown> = Object.create(null);
    for (const [key, child] of Object.entries(value)) {
      const name = visit(key, depth + 1) as string;
      const item = visit(child, depth + 1);
      clean[name] = secretField.test(key.trim()) ? SECRET_MASK : item;
    }
    return clean;
  }
  return visit(raw, 0) as string;
}

/** Screen a whole display unit. Never send an unchecked suffix or an exception. */
export function screened(text: string, prefix?: (text: string) => string): string {
  try {
    const deadline = performance.now() + BUDGET_MS;
    if (prefix && (!bounded(text) || holdsPrivateKey(text))) return HIDDEN;
    const result = scan(prefix ? prefix(text) : text, deadline);
    return performance.now() < deadline ? result : HIDDEN;
  } catch { return HIDDEN; }
}
