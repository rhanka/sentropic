import { SECRET_MASK } from '../../shared/secret-text.js';
import { holdsPrivateKey, maskValues, secretField } from '../../shared/secret-values.js';
import { MAX_LINE_BYTES } from './transcript-file.js';

export const HIDDEN = '[hidden]';
export const TOO_LARGE = '[hidden: message too large]';
const LIMIT = '[hidden: screening limit]';

// Bound overlapping JWT starts and dense runs of unfinished assignments
// before entering the expressions. Apply this to leaves, not serialized JSON.
function bounded(text: string): boolean {
  let work = 0;
  for (let i = text.indexOf('eyJ'); i >= 0; i = text.indexOf('eyJ', i + 3)) {
    work += text.length - i;
    if (work > 1_000_000) return false;
  }
  if (text.length > 64 * 1024) {
    let openers = 0;
    for (const _ of text.matchAll(/[:=]["'\x60]/g)) {
      if (++openers > 16384) return false;
    }
  }
  return true;
}

// The synchronous entry point is also used for small labels and approvals.
// Transcript readers yield at each checkpoint without exposing partial data.
export function* screenParts(raw: string, prefix?: (text: string) => string, blocks?: readonly string[]): Generator<void, string> {
  const large = raw.length > 8192;
  const deadline = performance.now() + (large ? 250 + raw.length / 3000 : 25);
  let visits = 0;
  let units = 0;
  const cache = new Map<string, string>();

  function* visit(value: unknown, depth: number): Generator<void, unknown> {
    if (depth > 128) throw new RangeError();
    if (++visits % 512 === 0 || units >= 65536) {
      units = 0;
      yield;
      if (performance.now() >= deadline) throw new RangeError();
    }
    if (typeof value === 'string') {
      const hit = cache.get(value);
      if (hit !== undefined) return hit;
      units += value.length;
      if (holdsPrivateKey(value)) throw new Error('withheld');
      const start = value.trimStart();
      if (start.startsWith('{') || start.startsWith('[') || start.startsWith('"')) {
        let decoded: unknown;
        try { decoded = JSON.parse(value); } catch { /* Prose or incomplete JSON. */ }
        if (decoded !== undefined) {
          // Re-encode even unchanged objects. Duplicate keys can conceal an overwritten secret.
          const item = yield* visit(decoded, depth + 1);
          return value.slice(0, value.length - start.length) + JSON.stringify(item) + value.slice(value.trimEnd().length);
        }
      }
      if (!bounded(value)) throw new Error('withheld');
      const safe = maskValues(value, true, depth === 0 ? blocks : undefined);
      if (value.length <= 128 && cache.size < 1024) cache.set(value, safe);
      return safe;
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) value[i] = yield* visit(value[i], depth + 1);
      return value;
    }
    if (!value || typeof value !== 'object') return value;
    const clean: Record<string, unknown> = Object.create(null);
    const named = 'name' in value && typeof value.name === 'string' && secretField.test(value.name.trim());
    for (const key of Object.keys(value)) {
      const name = (yield* visit(key, depth + 1)) as string;
      const item = yield* visit((value as Record<string, unknown>)[key], depth + 1);
      clean[name] = (named && key === 'value') || secretField.test(key.trim()) ? SECRET_MASK : item;
    }
    return clean;
  }

  try {
    if (Buffer.byteLength(raw) > MAX_LINE_BYTES) return TOO_LARGE;
    if (prefix && (!bounded(raw) || holdsPrivateKey(raw))) return HIDDEN;
    const result = (yield* visit(prefix ? prefix(raw) : raw, 0)) as string;
    if (performance.now() >= deadline) return large ? LIMIT : HIDDEN;
    return Buffer.byteLength(result) <= MAX_LINE_BYTES ? result : TOO_LARGE;
  } catch (error) {
    return error instanceof RangeError ? LIMIT : HIDDEN;
  }
}

export function finishScreen<T>(work: Generator<void, T>): T {
  let step = work.next();
  while (!step.done) step = work.next();
  return step.value;
}

export function screened(text: string, prefix?: (text: string) => string): string {
  return finishScreen(screenParts(text, prefix));
}
