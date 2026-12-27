// SPDX-License-Identifier: Apache-2.0

import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { latestLog, type List, type Read } from './files.js';
import { apply, array, decode, digest, hex, journal, obj, projection, sequence } from './journal.js';
import type { Owner } from './process.js';

const FORMAT = 'mistral.vibe.unified-session-store/v1';
const LIMIT = 8 * 1024 * 1024;
type Ports = { read: Read; list: List };
type File = NonNullable<Awaited<ReturnType<Read>>>;
type Watermark = { journalKey: string; length: number; hash: string; base: number; sequence: number };

function body(bytes: Buffer, hash?: unknown) {
  const content = bytes.subarray(0, -1);
  if (bytes.at(-1) !== 10 || (hash !== undefined && (!hex(hash) || digest(content) !== hash))) {
    throw new Error('Invalid Vibe publication');
  }
  return decode(content);
}

function padded(value: number) {
  return String(value).padStart(16, '0');
}

function generation(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{16}$/.test(value)) throw new Error('Invalid Vibe generation');
  return value;
}

export async function current(owner: Owner, read: Read, signal: AbortSignal) {
  const file = await read(join(owner.directory, 'CURRENT'), 4096, signal, owner);
  if (!file) return null;
  const pointer = obj(body(file.bytes));
  if (pointer.store_format !== FORMAT || pointer.session_id !== owner.nativeId) throw new Error('Unbound Vibe store');
  const minor = sequence(pointer.store_format_minor ?? 1, 1);
  if (pointer.layout === 'log' ? minor !== 12 : minor > 11 || pointer.layout !== undefined) return null;
  return { file, pointer };
}

export async function load(owner: Owner, ports: Ports, signal: AbortSignal, prior?: Watermark) {
  const initial = await current(owner, ports.read, signal);
  if (!initial) throw new Error('Vibe store unavailable');
  const { pointer, file } = initial;
  const directory = owner.directory;
  let budget = LIMIT;
  async function required(path: string): Promise<File> {
    signal.throwIfAborted();
    const value = await ports.read(path, budget, signal, owner);
    if (!value || value.bytes.length > budget) throw new Error('Vibe publication unavailable');
    budget -= value.bytes.length;
    return value;
  }
  let base: number;
  let journalFile: File;
  let parsed: ReturnType<typeof journal>;
  let publication: Record<string, unknown>;
  let documentDirectory: string;
  let log: Awaited<ReturnType<typeof latestLog>> | undefined;
  if (pointer.layout === 'log') {
    log = await latestLog(directory, ports.list, signal);
    journalFile = await required(log.path);
    parsed = journal(journalFile.bytes, sequence(Number(log.name.slice(0, 16)), 1), false);
    const header = parsed.records[0];
    const checkpoint = parsed.records.slice().reverse().find(row => row.type === 'checkpoint');
    if (header?.type !== 'log_header' || header.payload.session_id !== owner.nativeId ||
      header.payload.log_id !== log.name.slice(17, 49) || !checkpoint) throw new Error('Unbound Vibe log');
    publication = checkpoint.payload;
    base = checkpoint.sequence;
    documentDirectory = join(directory, 'documents');
  } else {
    const id = generation(pointer.generation);
    base = sequence(pointer.snapshot_sequence);
    documentDirectory = join(directory, 'generations', id);
    if (!hex(pointer.manifest_sha256)) throw new Error('Invalid Vibe pointer');
    publication = obj(body((await required(join(documentDirectory, 'manifest.json'))).bytes, pointer.manifest_sha256));
    if (publication.session_id !== owner.nativeId || publication.generation !== id ||
      publication.manifest_version !== 1 || publication.snapshot_sequence !== base) throw new Error('Unbound Vibe generation');
    const segment = obj(publication.recovery_journal_segment);
    const path = `journal/${padded(base + 1)}.jsonl`;
    if (segment.path !== path || segment.first_sequence !== base + 1) throw new Error('Invalid Vibe journal path');
    journalFile = await required(join(directory, path));
    parsed = journal(journalFile.bytes, base + 1);
  }
  const descriptor = obj(publication.projection_state);
  const name = descriptor.path;
  if (typeof name !== 'string' || !/^[a-zA-Z0-9_-]+\.json$/.test(name) || !hex(descriptor.sha256)) {
    throw new Error('Invalid Vibe projection path');
  }
  const doc = obj(body((await required(join(documentDirectory, name))).bytes, descriptor.sha256));
  if (doc.session_id !== owner.nativeId || doc.snapshot_sequence !== base || doc.projection_state_version !== 1) {
    throw new Error('Unbound Vibe projection document');
  }
  const value = projection(doc.snapshot, [], owner.nativeId);
  const chunks = descriptor.chunks == null ? [] : array(descriptor.chunks);
  if (chunks.length > 256) throw new Error('Vibe capture limit');
  for (const hash of chunks) {
    if (!hex(hash)) throw new Error('Invalid Vibe chunk');
    const prefix = join(directory, 'chunks', hash);
    const compressed = await ports.read(prefix + '.json.gz', budget, signal, owner);
    const bytes = compressed ? gunzipSync(compressed.bytes, { maxOutputLength: Math.max(1, budget) })
      : (await required(prefix + '.json')).bytes;
    if (compressed) budget -= bytes.length;
    if (budget < 0) throw new Error('Vibe capture limit');
    for (const entry of array(body(bytes, hash))) value.entries.push(entry);
  }
  for (const entry of array(obj(value.state.history).entries)) value.entries.push(entry);
  const records = parsed.records.filter(record => record.sequence > base);
  const outcomes = new Map(Object.entries(obj(obj(doc.session_api).turn_outcomes)));
  for (const { payload } of records) {
    for (const [turn, outcome] of Object.entries(obj(obj(payload.session_api).turn_outcomes))) outcomes.set(turn, outcome);
  }
  const result = apply(value, records, owner.nativeId);
  const final = await current(owner, ports.read, signal);
  if (!final || final.file.key !== file.key || !final.file.bytes.equals(file.bytes) ||
    (log && (await latestLog(directory, ports.list, signal)).name !== log.name)) throw new Error('Vibe publication changed');
  const watermark = { base, sequence: parsed.records.at(-1)?.sequence ?? base,
    journalKey: journalFile.key, length: parsed.offset, hash: digest(journalFile.bytes.subarray(0, parsed.offset)) };
  const continuous = !prior || (prior.journalKey === watermark.journalKey
    ? parsed.offset >= prior.length && digest(journalFile.bytes.subarray(0, prior.length)) === prior.hash
    : base >= prior.sequence && base > prior.base);
  return { ...result, outcomes, watermark, continuous };
}
