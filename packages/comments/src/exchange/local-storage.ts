import { canonicalJson } from '../canonical-json.js';
import { mergeExchange } from './merge.js';
import type { LocalCommentsOptions } from './local-types.js';
import { validateExchange } from './schema.js';
import { EXCHANGE_FORMAT, type ExchangeDocument, type ExchangeFile } from './types.js';
import { anchor, fields, list, uuidPattern, bytes, fail } from './validation.js';
import { writeExchange } from './yaml-writer.js';

const prefix = 'sentropic.comments.v1:';
export const nameKey = 'sentropic.comments.v1.name';
export const storageKey = (id: string): string => prefix + id;
export interface Entry { file: ExchangeFile; key: string; uncopied: string[]; others: string[] }

export const empty = (document: ExchangeDocument): ExchangeFile => ({ format: EXCHANGE_FORMAT, output: 'full', document });

export function uuid(random: NonNullable<LocalCommentsOptions['random']>): string {
  const data = new Uint8Array(16);
  random(data);
  data[6] = (data[6] & 15) | 64;
  data[8] = (data[8] & 63) | 128;
  const hex = [...data].map(value => value.toString(16).padStart(2, '0')).join('');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

function decode(raw: string, id: string): Entry {
  if (bytes(raw) > 8 * 1024 * 1024) fail('$', 'too-large');
  const value = fields(JSON.parse(raw), '', ['file', 'key', 'uncopied', 'others']);
  const file = value.file;
  validateExchange(file);
  writeExchange(file);
  if (file.document.id !== id || file.output !== 'full' || typeof value.key !== 'string' || !uuidPattern.test(value.key))
    fail('key');
  const others = Array.from(list(value.others, 'others', 0, 20_000), (item, index) => anchor(item, 'others[' + index + ']'));
  const uncopied = Array.from(list(value.uncopied, 'uncopied', 0, 7000), item => {
    if (typeof item !== 'string' || !uuidPattern.test(item)) fail('uncopied');
    return item;
  });
  return { file, key: value.key, uncopied, others };
}

export function entryStore(options: LocalCommentsOptions) {
  const storage = options.storage;
  const random = options.random ?? (data => { globalThis.crypto.getRandomValues(data); });
  const entries = new Map<string, Entry>();
  const damaged = new Map<string, string>();
  const blocked = new Set<string>();
  const present = new Set<string>();
  let persisted = false;

  function newEntry(document: ExchangeDocument): Entry {
    return { file: empty(document), key: uuid(random), uncopied: [], others: [] };
  }

  function readDamage(key: string): number {
    for (let index = 1; ; index++) {
      const copy = key + ':damaged-' + index;
      const raw = storage?.getItem(copy) ?? null;
      if (raw === null) return index;
      damaged.set(copy, raw);
    }
  }

  function read(id: string): Entry | undefined {
    const key = storageKey(id);
    let raw: string | null;
    let damageIndex: number;
    try {
      raw = storage?.getItem(key) ?? null;
      damageIndex = readDamage(key);
    }
    catch { persisted = false; return; }
    if (raw === null) {
      if (present.delete(key)) entries.delete(id);
      blocked.delete(key);
      return;
    }
    const wasPresent = present.has(key);
    present.add(key);
    try {
      const entry = decode(raw, id);
      blocked.delete(key);
      if (wasPresent && entries.get(id)?.key !== entry.key) entries.delete(id);
      return entry;
    }
    catch {
      try {
        const copy = key + ':damaged-' + damageIndex;
        if (damaged.get(key + ':damaged-' + (damageIndex - 1)) !== raw) {
          storage!.setItem(copy, raw);
          damaged.set(copy, raw);
        }
        damaged.delete(key);
        blocked.delete(key);
      } catch {
        damaged.set(key, raw);
        blocked.add(key);
      }
      persisted = false;
      return;
    }
  }

  function sync(document: ExchangeDocument, currentDocument = true): Entry {
    const incoming = read(document.id);
    const local = entries.get(document.id);
    if (!local) {
      const entry = incoming ?? newEntry(document);
      entries.set(document.id, entry);
      return entry;
    }
    if (!incoming) return local;
    const merged = mergeExchange(local.file, incoming.file);
    const entry = {
      key: incoming.key,
      file: currentDocument ? { ...merged, document } : merged,
      uncopied: canonicalJson(local.file) === canonicalJson(incoming.file)
        ? incoming.uncopied : [...new Set([...local.uncopied, ...incoming.uncopied])],
      others: [...new Set([...local.others, ...incoming.others])],
    };
    entries.set(document.id, entry);
    return entry;
  }

  function save(entry: Entry, onlyIfChanged = false): void {
    const id = entry.file.document.id;
    const key = storageKey(id);
    writeExchange(entry.file);
    entries.set(id, structuredClone(entry));
    try {
      if (!storage || blocked.has(key)) { persisted = false; return; }
      const value = canonicalJson(entry);
      if (!onlyIfChanged || storage.getItem(key) !== value) storage.setItem(key, value);
      present.add(key);
      persisted = true;
    } catch { persisted = false; }
  }

  function erase(document: ExchangeDocument, external: boolean): void {
    entries.set(document.id, newEntry(document));
    const key = storageKey(document.id);
    blocked.delete(key);
    try {
      if (storage && !external) storage.removeItem(key);
      present.delete(key);
      persisted = storage !== null;
    } catch { persisted = false; }
  }

  return {
    entries, damaged, sync, save, erase, read, random,
    persisted: () => persisted,
  };
}
