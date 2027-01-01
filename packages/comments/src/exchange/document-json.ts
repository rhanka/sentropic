import { bytes, escapeJson, fail, fields } from './validation.js';

export function readBlock(block: string, size: number): unknown {
  if (bytes(block) > size) fail('$', 'too-large');
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (const char of block) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '{' || char === '[') {
      if (++depth > 6) fail('$', 'not-allowed');
    } else if (char === '}' || char === ']') depth--;
  }
  try { return JSON.parse(block) as unknown; }
  catch { return fail('$', 'not-allowed'); }
}

export function writeBlock(value: unknown, size: number): string {
  const block = escapeJson(JSON.stringify(value));
  if (bytes(block) > size) fail('$', 'too-large');
  return block;
}

export function blockFields(value: unknown, format: string, keys: string[]) {
  const root = fields(value, '', ['format', ...keys]);
  if (root.format !== format) fail('format', 'unknown-version');
  return root;
}
