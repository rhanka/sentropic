import { anchor, fail, fields, list, once, stableId, string, uuidPattern } from './validation.js';
import type { ReferenceLanguage, ReferenceText } from './reference-types.js';

const controlsAndSpace = /[\s\u0000-\u001f\u007f\\]/u;

export function translated(value: unknown, path: string, languages: number, max: number, line = true): ReferenceText {
  if (!Array.isArray(value)) return string(value, path, max, line);
  if (!languages || value.length !== languages) fail(path);
  return Array.from(value, (item, index) => string(item, path + '[' + index + ']', max, line));
}

export function validateLanguages(value: unknown): ReferenceLanguage[] {
  const languages = list(value, 'languages', 1, 2);
  const seen = new Set<string>();
  for (const [index, language] of languages.entries()) {
    const path = 'languages[' + index + ']';
    if (language !== 'fr' && language !== 'en') fail(path);
    once(seen, language, path);
  }
  return languages as ReferenceLanguage[];
}

export function position(value: unknown, path: string, length: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value >= length) fail(path);
  return value;
}

export function positions(value: unknown, path: string, length: number, max: number): number[] {
  const seen = new Set<string>();
  return Array.from(list(value, path, 1, max), (item, index) => {
    const at = path + '[' + index + ']';
    const indexValue = position(item, at, length);
    once(seen, String(indexValue), at);
    return indexValue;
  });
}

function url(value: unknown, path: string, max: number): URL {
  const address = string(value, path, max, true);
  if (controlsAndSpace.test(address) || !/^https?:\/\/[^/?#]+/i.test(address) ||
      address.slice(address.indexOf('://') + 3).split(/[/?#]/, 1)[0].includes('@')) fail(path);
  let parsed: URL;
  try { parsed = new URL(address); }
  catch { return fail(path); }
  if (parsed.username || parsed.password) fail(path);
  return parsed;
}

export function sourceLink(value: unknown, path: string): void {
  url(value, path, 2048);
}

export function documentAddress(value: unknown, path: string): URL {
  const address = url(value, path, 2048);
  if (typeof value !== 'string' || !/^https:\/\/[^/?#]+\/p\/[0-9a-f-]+$/.test(value) ||
      address.protocol !== 'https:' || !uuidPattern.test(address.pathname.slice(3))) fail(path);
  return address;
}

export function validateDocuments(value: unknown, languages: number | undefined, withEntries = false): void {
  const documents = list(value, 'documents', 1, 12);
  if (languages === undefined) {
    languages = 0;
    for (const [index, item] of documents.entries()) {
      const at = 'documents[' + index + ']';
      const document = fields(item, at, ['id', 'name', 'title', 'address', 'file', 'entries']);
      if (Array.isArray(document.name)) {
        languages = list(document.name, at + '.name', 1, 2).length;
        break;
      }
      if (Array.isArray(document.title)) {
        languages = list(document.title, at + '.title', 1, 2).length;
        break;
      }
    }
  }
  const ids = new Set<string>();
  const names = new Map<number, Set<string>>();
  const addresses = new Set<string>();
  const files = new Set<string>();
  const concepts = new Set<string>();
  let host: string | undefined;
  for (const [index, item] of documents.entries()) {
    const at = 'documents[' + index + ']';
    const keys = ['id', 'name', 'title', 'address', 'file'];
    const doc = fields(item, at, withEntries ? [...keys, 'entries'] : keys);
    once(ids, anchor(doc.id, at + '.id').toLowerCase(), at + '.id');
    const name = translated(doc.name, at + '.name', languages, 24);
    translated(doc.title, at + '.title', languages, 200);
    if (withEntries) {
      for (let i = 0; i < (languages || 1); i++) {
        if (!names.has(i)) names.set(i, new Set());
        once(names.get(i)!, (typeof name === 'string' ? name : name[i]).toLowerCase(), at + '.name');
      }
    }
    if ('address' in doc) {
      const address = documentAddress(doc.address, at + '.address');
      if (withEntries && host !== undefined && host !== address.host) fail(at + '.address');
      host = address.host;
      once(addresses, address.href, at + '.address');
    }
    if ('file' in doc) {
      const file = string(doc.file, at + '.file', 120, true);
      if (!/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]*\.html$/u.test(file)) fail(at + '.file');
      once(files, file.toLowerCase(), at + '.file');
    }
    if ('entries' in doc) {
      if (typeof doc.entries !== 'object' || doc.entries === null || Array.isArray(doc.entries)) fail(at + '.entries');
      const keys = Object.keys(doc.entries);
      if (keys.length > 10_000) fail(at + '.entries', 'too-many');
      for (const [concept, target] of Object.entries(fields(doc.entries, at + '.entries', keys))) {
        const path = at + '.entries.' + concept;
        once(concepts, stableId(concept, path).toLowerCase(), path);
        anchor(target, path);
      }
    }
  }
}
