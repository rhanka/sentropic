// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from 'node:crypto';
import { extractText } from '../../wire-text.js';
import type { Binding, Item, Page, Source } from '../contract.js';
import { completedRecords, digest, MAX_RECORD_BYTES, type RecordFields } from './record-input.js';

export type ProjectRecords = (records: RecordFields[], binding: Binding) => {
  items: Item[];
  partial?: boolean;
};

const PAGE_SIZE = 64;
const PAGE_BYTES = 480 * 1024;
const CURSORS = 256;
type Cursor = { live: string; bytes: number; fileHash: string; itemHash: string; count: number; before?: number };

export function recordSource(
  binding: Binding, ownerSignal: AbortSignal, project: ProjectRecords,
  read: (signal: AbortSignal) => Promise<Buffer>,
): Source {
  const life = new AbortController();
  const { signal } = life;
  const cursors = new Map<string, Cursor>();
  const generation = randomUUID();
  const gap: Item = { kind: 'gap', turn: generation, key: generation };
  function close() {
    life.abort();
    cursors.clear();
    ownerSignal.removeEventListener('abort', close);
  }
  if (ownerSignal.aborted) close();
  else ownerSignal.addEventListener('abort', close, { once: true });

  const fail = (cursor = ''): Page => {
    close();
    return { cursor, items: [gap], partial: true };
  };

  function token(mark: Cursor): string {
    const key = digest(JSON.stringify([generation, mark]));
    cursors.delete(key);
    cursors.set(key, mark);
    if (cursors.size > CURSORS) cursors.delete(cursors.keys().next().value!);
    return key;
  }

  function checkPrefix(bytes: Buffer, cursor: Cursor) {
    if (bytes.length < cursor.bytes || digest(bytes.subarray(0, cursor.bytes)) !== cursor.fileHash) {
      throw new Error('Transcript diverged');
    }
  }

  async function load() {
    signal.throwIfAborted();
    const data = await read(signal);
    signal.throwIfAborted();
    if (data.length > MAX_RECORD_BYTES) throw new Error('Transcript exceeds read limit');
    const bytes = data.subarray(0, data.lastIndexOf(10) + 1);
    return { bytes, unfinished: bytes.length !== data.length };
  }

  function watermark(bytes: Buffer, items: Item[]): Cursor {
    return { live: '', bytes: bytes.length, fileHash: digest(bytes), itemHash: digest(JSON.stringify(items)), count: items.length };
  }

  return {
    caps: () => ({
      history: !signal.aborted, follow: !signal.aborted, pieces: false, waits: false,
      context: false, reply: false, typed: false,
    }),
    async summary() {
      try {
        const { bytes } = await load();
        const { items } = project(completedRecords(bytes), binding);
        const last = items.reverse().find(item => item.kind === 'user' || item.kind === 'text');
        const line = last && 'text' in last ? extractText(last.text, 256).text : undefined;
        return { state: 'unknown', ...(line ? { line } : {}) };
      } catch {
        fail();
        return { state: 'unknown' };
      }
    },
    async snapshot(before) {
      try {
        const prior = before === undefined ? undefined : cursors.get(before);
        if (before !== undefined && prior?.before === undefined) return fail();
        const file = await load();
        if (prior) checkPrefix(file.bytes, prior);
        const bytes = prior ? file.bytes.subarray(0, prior.bytes) : file.bytes;
        const { items, partial } = project(completedRecords(bytes), binding);
        const end = prior?.before ?? items.length;
        let start = end;
        let size = 0;
        while (start > 0 && end - start < PAGE_SIZE) {
          const next = items[start - 1];
          const width = next.kind === 'result' && items[start - 2]?.kind === 'call' ? 2 : 1;
          const bytes = Buffer.byteLength(JSON.stringify(items.slice(start - width, start)));
          if (end - start + width > PAGE_SIZE || size + bytes > PAGE_BYTES) break;
          size += bytes;
          start -= width;
        }
        if (end > 0 && start === end) return fail();
        const mark = watermark(bytes, items);
        const cursor = prior?.live ?? token(mark);
        const older = start > 0 ? token({ ...mark, live: cursor, before: start }) : undefined;
        return { items: items.slice(start, end), cursor, before: older, partial: !!partial || (!prior && file.unfinished) };
      } catch {
        return fail();
      }
    },
    async poll(cursor) {
      try {
        const prior = cursors.get(cursor);
        if (!prior || prior.before !== undefined) return fail(cursor);
        const { bytes, unfinished } = await load();
        checkPrefix(bytes, prior);
        const { items, partial } = project(completedRecords(bytes), binding);
        const added = items.slice(prior.count);
        if (items.length < prior.count || added.length > PAGE_SIZE ||
            Buffer.byteLength(JSON.stringify(added)) > PAGE_BYTES ||
            digest(JSON.stringify(items.slice(0, prior.count))) !== prior.itemHash) return fail(cursor);
        return {
          items: added,
          cursor: token(watermark(bytes, items)),
          partial: !!partial || unfinished,
        };
      } catch {
        return fail(cursor);
      }
    },
    async close() {
      close();
    },
  };
}
